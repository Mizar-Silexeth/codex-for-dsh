use crate::crypto::{base64url_decode, random_token};
use crate::error::{HostError, HostResult};
use crate::framing::{read_frame, write_frame, PROTOCOL_VERSION};
use crate::json::{self, JsonValue};
use crate::peer::{
    current_parent_pid, current_pid, current_uid, executable_path, is_allowed_browser,
};
use crate::protocol::{
    exact_keys, object, required, required_string, Notification, Request, Response,
};
use std::fs;
use std::io::{self, Write};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

#[derive(Debug, Clone)]
pub struct ClientConfig {
    pub runtime_dir: PathBuf,
    pub extension_id: String,
    pub browser: String,
    pub browser_boot_id: String,
    pub extension_instance_id: String,
    pub client_version: String,
    pub verify_parent: bool,
}

impl ClientConfig {
    pub fn new(runtime_dir: impl Into<PathBuf>, extension_id: impl Into<String>) -> Self {
        Self {
            runtime_dir: runtime_dir.into(),
            extension_id: extension_id.into(),
            browser: "chrome".into(),
            browser_boot_id: format!("boot-{}", random_token(12).unwrap_or_default()),
            extension_instance_id: format!("instance-{}", random_token(12).unwrap_or_default()),
            client_version: env!("CARGO_PKG_VERSION").into(),
            verify_parent: true,
        }
    }
}

#[derive(Debug, Clone)]
pub struct CapabilityFile {
    pub socket_path: PathBuf,
    pub daemon_instance_id: String,
    pub daemon_pid: u32,
    pub parent_pid: u32,
    pub chromium_capability_token: String,
}

pub fn read_capability_file(runtime_dir: &Path) -> HostResult<CapabilityFile> {
    let path = runtime_dir.join("daemon.json");
    let metadata = fs::symlink_metadata(&path).map_err(|_| {
        HostError::retryable("HOST_UNAVAILABLE", "Native host capability file not found")
    })?;
    if !metadata.file_type().is_file()
        || metadata.nlink() != 1
        || metadata.uid() != current_uid()
        || metadata.permissions().mode() & 0o777 != 0o600
    {
        return Err(HostError::auth(
            "Capability file must be a private regular file",
        ));
    }
    let bytes = fs::read(&path).map_err(|error| {
        HostError::retryable(
            "HOST_UNAVAILABLE",
            format!("Failed to read capability file: {error}"),
        )
    })?;
    let value = json::parse(&bytes)?;
    let root = object(&value, "daemon.json")?;
    exact_keys(
        root,
        &[
            "version",
            "protocolVersion",
            "socketPath",
            "daemonInstanceId",
            "daemonPid",
            "parentPid",
            "bootstrapSecret",
            "chromiumCapabilityToken",
            "createdAt",
            "limits",
        ],
        &[],
        "daemon.json",
    )?;
    if required(root, "version")?.as_u64() != Some(1)
        || required(root, "protocolVersion")?.as_str() != Some(PROTOCOL_VERSION)
    {
        return Err(HostError::new(
            "PROTOCOL_VERSION_MISMATCH",
            "Unsupported native host capability file",
        ));
    }
    let socket = required_string(root, "socketPath", 4096)?;
    let socket_path = PathBuf::from(socket);
    let socket_path = if socket_path.is_absolute() {
        socket_path
    } else {
        runtime_dir.join(socket_path)
    };
    Ok(CapabilityFile {
        socket_path,
        daemon_instance_id: required_string(root, "daemonInstanceId", 128)?,
        daemon_pid: u32::try_from(required(root, "daemonPid")?.as_u64().unwrap_or(0))
            .map_err(|_| HostError::invalid("daemonPid is out of range"))?,
        parent_pid: u32::try_from(required(root, "parentPid")?.as_u64().unwrap_or(0))
            .map_err(|_| HostError::invalid("parentPid is out of range"))?,
        chromium_capability_token: required_string(root, "chromiumCapabilityToken", 256)?,
    })
}

#[derive(Debug)]
pub struct NativeClient {
    reader: UnixStream,
    writer: Arc<Mutex<UnixStream>>,
    capability: CapabilityFile,
    config: ClientConfig,
}

impl NativeClient {
    /// Connect only the local transport. Authentication happens after the
    /// extension sends its first `system.hello`, whose id/nonce are preserved.
    pub fn connect(config: &ClientConfig) -> HostResult<Self> {
        if config.verify_parent {
            verify_browser_parent()?;
        }
        let capability = read_capability_file(&config.runtime_dir)?;
        let reader = UnixStream::connect(&capability.socket_path).map_err(|_| {
            HostError::retryable("HOST_UNAVAILABLE", "Native host socket is unavailable")
        })?;
        reader
            .set_read_timeout(Some(Duration::from_secs(10)))
            .map_err(|error| {
                HostError::internal(format!("Failed to configure client socket: {error}"))
            })?;
        let writer = Arc::new(Mutex::new(reader.try_clone().map_err(|error| {
            HostError::new(
                "CONNECTION_LOST",
                format!("Failed to clone client socket: {error}"),
            )
        })?));
        writer
            .lock()
            .unwrap()
            .set_write_timeout(Some(Duration::from_secs(5)))
            .map_err(|error| {
                HostError::internal(format!("Failed to configure client socket: {error}"))
            })?;
        Ok(Self {
            reader,
            writer,
            capability,
            config: config.clone(),
        })
    }

    pub fn connection_hint(&self) -> (&str, &str) {
        (
            &self.capability.daemon_instance_id,
            &self.capability.chromium_capability_token,
        )
    }

    /// Bridge Chromium native messaging stdio to the daemon socket. The first
    /// hello is augmented with the owner-only capability and kernel-derived PID
    /// fields; the extension never sees the capability token.
    pub fn run(mut self) -> HostResult<()> {
        let stdin = io::stdin();
        let mut stdin = stdin.lock();
        let first = read_frame(&mut stdin)?
            .ok_or_else(|| HostError::new("CONNECTION_LOST", "Browser closed before hello"))?;
        crate::debug::log(format!(
            "client received first browser frame method={} id={}",
            first
                .get("method")
                .and_then(JsonValue::as_str)
                .unwrap_or("<none>"),
            first
                .get("id")
                .and_then(JsonValue::as_str)
                .unwrap_or("<none>")
        ));
        drop(stdin);
        let mut hello = match Request::parse(&first) {
            Ok(request) => request,
            Err(error) => {
                crate::debug::log(format!("client first-frame parse failed: {error}"));
                return Err(error);
            }
        };
        if hello.method != "system.hello" || hello.connection_id != "pending" {
            return Err(HostError::invalid(
                "First browser frame must be system.hello",
            ));
        }
        let data = object(&hello.data, "system.hello.data")?.to_vec();
        if required_string(&data, "role", 32)? != "chromium" {
            return Err(HostError::auth(
                "Native messaging client only accepts the chromium role",
            ));
        }
        let nonce = required_string(&data, "clientNonce", 128)?;
        if base64url_decode(&nonce).map(|bytes| bytes.len()) != Ok(32) {
            return Err(HostError::auth("clientNonce must encode 32 random bytes"));
        }
        let mut augmented = data;
        set_or_validate(
            &mut augmented,
            "capabilityToken",
            JsonValue::from(self.capability.chromium_capability_token.clone()),
        )?;
        set_or_validate(
            &mut augmented,
            "parentPid",
            JsonValue::from(current_parent_pid() as u64),
        )?;
        set_or_validate(&mut augmented, "pid", JsonValue::from(current_pid() as u64))?;
        set_or_validate(
            &mut augmented,
            "extensionId",
            JsonValue::from(self.config.extension_id.clone()),
        )?;
        hello.data = JsonValue::Object(augmented);
        if let Err(error) = write_frame(
            &mut *self.writer.lock().unwrap(),
            &hello.to_value("pending"),
        ) {
            crate::debug::log(format!("client failed to write augmented hello: {error}"));
            return Err(error);
        }
        crate::debug::log("client wrote augmented hello to daemon");
        let response_value = match read_frame(&mut self.reader) {
            Ok(Some(value)) => value,
            Ok(None) => {
                crate::debug::log("daemon closed during client hello");
                return Err(HostError::new(
                    "CONNECTION_LOST",
                    "Native host closed during handshake",
                ));
            }
            Err(error) => {
                crate::debug::log(format!("client hello read failed: {error}"));
                return Err(error);
            }
        };
        let response = Response::parse(&response_value)?;
        if let Some(error) = response.error {
            return Err(protocol_error_to_host(error));
        }
        let data = response
            .result
            .ok_or_else(|| HostError::invalid("Missing hello result"))?;
        let data = object(&data, "welcome")?;
        exact_keys(
            data,
            &[
                "connectionId",
                "daemonInstanceId",
                "serverNonce",
                "policyVersion",
                "limits",
            ],
            &[],
            "welcome",
        )?;
        let connection_id = required_string(data, "connectionId", 128)?;
        let daemon_instance_id = required_string(data, "daemonInstanceId", 128)?;
        if daemon_instance_id != self.capability.daemon_instance_id {
            return Err(HostError::auth(
                "Native host instance changed during handshake",
            ));
        }
        let server_nonce = required_string(data, "serverNonce", 128)?;
        if base64url_decode(&server_nonce).map(|bytes| bytes.len()) != Ok(32) {
            return Err(HostError::invalid(
                "serverNonce must encode 32 random bytes",
            ));
        }
        if required(data, "policyVersion")?.as_u64().unwrap_or(0) < 1 {
            return Err(HostError::invalid("Welcome policyVersion must be positive"));
        }
        object(required(data, "limits")?, "limits")?;
        self.reader
            .set_read_timeout(Some(Duration::from_secs(1)))
            .map_err(|error| {
                HostError::internal(format!("Failed to configure client socket: {error}"))
            })?;
        let stdout = io::stdout();
        let mut stdout = stdout.lock();
        if let Err(error) = write_frame(&mut stdout, &response_value) {
            crate::debug::log(format!(
                "client failed to write hello response to stdout: {error}"
            ));
            return Err(error);
        }
        stdout.flush().map_err(|error| {
            HostError::new(
                "CONNECTION_LOST",
                format!("Failed to flush stdout: {error}"),
            )
        })?;
        drop(stdout);
        let writer = self.writer.clone();
        let thread_connection = connection_id.clone();
        let daemon_to_browser = thread::spawn(move || -> HostResult<()> {
            let mut reader = self.reader;
            let mut stdout = io::stdout().lock();
            loop {
                let value = match read_frame(&mut reader) {
                    Ok(Some(value)) => value,
                    Ok(None) => {
                        crate::debug::log("daemon closed connection while client was reading");
                        return Ok(());
                    }
                    Err(error) if error.code == "TIMEOUT" => continue,
                    Err(error) => {
                        crate::debug::log(format!("client daemon read failed: {error}"));
                        return Err(error);
                    }
                };
                if value.get("method").and_then(JsonValue::as_str) == Some("system.ping") {
                    let pong = Notification {
                        method: "system.pong".into(),
                        connection_id: thread_connection.clone(),
                        data: JsonValue::Object(Vec::new()),
                    };
                    write_frame(
                        &mut *writer.lock().unwrap(),
                        &pong.to_value(&thread_connection),
                    )?;
                    continue;
                }
                crate::debug::log(format!(
                    "client writing daemon frame to stdout method={} id={}",
                    value
                        .get("method")
                        .and_then(JsonValue::as_str)
                        .unwrap_or("<response>"),
                    value
                        .get("id")
                        .and_then(JsonValue::as_str)
                        .unwrap_or("<none>")
                ));
                if let Err(error) = write_frame(&mut stdout, &value) {
                    crate::debug::log(format!("client stdout write failed: {error}"));
                    return Err(error);
                }
                if let Err(error) = stdout.flush() {
                    crate::debug::log(format!("client stdout flush failed: {error}"));
                    return Err(HostError::new(
                        "CONNECTION_LOST",
                        format!("Failed to flush stdout: {error}"),
                    ));
                }
            }
        });
        let (stdin_sender, stdin_receiver) = std::sync::mpsc::channel();
        let stdin_writer = self.writer.clone();
        let stdin_connection = connection_id.clone();
        thread::spawn(move || {
            let result = (|| -> HostResult<()> {
                let stdin = io::stdin();
                let mut stdin = stdin.lock();
                loop {
                    let value = match read_frame(&mut stdin) {
                        Ok(Some(value)) => value,
                        Ok(None) => {
                            crate::debug::log("browser closed stdin");
                            return Ok(());
                        }
                        Err(error) if error.code == "TIMEOUT" => continue,
                        Err(error) => {
                            crate::debug::log(format!("client stdin read failed: {error}"));
                            return Err(error);
                        }
                    };
                    crate::debug::log(format!(
                        "client received browser frame method={} id={}",
                        value
                            .get("method")
                            .and_then(JsonValue::as_str)
                            .unwrap_or("<response>"),
                        value
                            .get("id")
                            .and_then(JsonValue::as_str)
                            .unwrap_or("<none>")
                    ));
                    if let Err(error) = validate_browser_frame(&value, &stdin_connection) {
                        crate::debug::log(format!(
                            "client browser-frame validation failed: {error}"
                        ));
                        return Err(error);
                    }
                    crate::debug::log("client browser-frame validation ok");
                    if let Err(error) = write_frame(&mut *stdin_writer.lock().unwrap(), &value) {
                        crate::debug::log(format!("client write to daemon failed: {error}"));
                        return Err(error);
                    }
                    crate::debug::log("client wrote browser frame to daemon");
                }
            })();
            let _ = stdin_sender.send(result);
        });
        let stdin_result = loop {
            match stdin_receiver.recv_timeout(Duration::from_secs(1)) {
                Ok(result) => break result,
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                    if daemon_to_browser.is_finished() {
                        crate::debug::log(
                            "daemon-to-browser thread finished; closing native client",
                        );
                        break Ok(());
                    }
                }
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break Ok(()),
            }
        };
        let _ = self
            .writer
            .lock()
            .unwrap()
            .shutdown(std::net::Shutdown::Write);
        let daemon_result = daemon_to_browser.join().unwrap_or(Ok(()));
        let result = stdin_result.and(daemon_result);
        crate::debug::log(match &result {
            Ok(()) => "native client exiting cleanly".to_owned(),
            Err(error) => format!(
                "native client exiting with {}: {}",
                error.code, error.message
            ),
        });
        result
    }
}

fn set_or_validate(
    entries: &mut Vec<(String, JsonValue)>,
    key: &str,
    value: JsonValue,
) -> HostResult<()> {
    if let Some((_, existing)) = entries.iter_mut().find(|(candidate, _)| candidate == key) {
        if existing != &value {
            return Err(HostError::new(
                "PEER_UNAUTHORIZED",
                format!("Browser supplied an invalid {key}"),
            ));
        }
    } else {
        entries.push((key.to_owned(), value));
    }
    Ok(())
}

fn validate_browser_frame(value: &JsonValue, connection_id: &str) -> HostResult<()> {
    if value.get("method").is_some() {
        if value.get("id").is_some() {
            let request = Request::parse(value)?;
            if request.connection_id != connection_id {
                return Err(HostError::invalid("Browser request connectionId mismatch"));
            }
        } else {
            let notification = Notification::parse(value)?;
            if notification.connection_id != connection_id {
                return Err(HostError::invalid(
                    "Browser notification connectionId mismatch",
                ));
            }
        }
    } else {
        Response::parse(value)?;
    }
    Ok(())
}

fn verify_browser_parent() -> HostResult<()> {
    let parent = current_parent_pid();
    let path = executable_path(parent)?;
    if !is_allowed_browser(&path) {
        return Err(HostError::new(
            "PEER_UNAUTHORIZED",
            "Native messaging client parent is not an allowed browser",
        ));
    }
    Ok(())
}

fn protocol_error_to_host(error: crate::protocol::ProtocolError) -> HostError {
    let code = match error.code.as_str() {
        "AUTH_FAILED" => "AUTH_FAILED",
        "PEER_UNAUTHORIZED" => "PEER_UNAUTHORIZED",
        "PROTOCOL_VERSION_MISMATCH" => "PROTOCOL_VERSION_MISMATCH",
        "HOST_UNAVAILABLE" => "HOST_UNAVAILABLE",
        "CONNECTION_LOST" => "CONNECTION_LOST",
        "INVALID_MESSAGE" => "INVALID_MESSAGE",
        "RATE_LIMITED" => "RATE_LIMITED",
        _ => "INTERNAL",
    };
    let mut mapped = HostError::new(code, error.message);
    mapped.retryable = error.retryable;
    mapped
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capability_file_requires_private_mode() {
        let dir = std::env::temp_dir().join(format!("dsh-cap-{}", random_token(8).unwrap()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("daemon.json");
        fs::write(&path, b"{}").unwrap();
        assert_eq!(read_capability_file(&dir).unwrap_err().code, "AUTH_FAILED");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn injects_capability_without_allowing_override() {
        let mut entries = vec![("role".into(), JsonValue::from("chromium"))];
        set_or_validate(&mut entries, "capabilityToken", JsonValue::from("secret")).unwrap();
        assert_eq!(entries.len(), 2);
        assert!(
            set_or_validate(&mut entries, "capabilityToken", JsonValue::from("other")).is_err()
        );
    }

    #[test]
    fn parent_verification_defaults_on() {
        let config = ClientConfig::new(".", "abcdefghijklmnopabcdefghijklmnop");
        assert!(config.verify_parent);
    }
}
