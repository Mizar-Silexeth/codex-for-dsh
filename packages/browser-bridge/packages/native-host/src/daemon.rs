use crate::assets::{AssetOwner, AssetSpool};
use crate::crypto::{constant_time_eq, random_hex, random_token, sha256};
use crate::error::{HostError, HostResult};
use crate::framing::{
    read_frame, write_frame, HEARTBEAT_INTERVAL_MS, HEARTBEAT_TIMEOUT_MS, PROTOCOL_VERSION,
};
use crate::json::{self, JsonValue};
use crate::peer::{
    audit_token_hex, current_pid, current_uid, executable_path, is_allowed_browser, parent_pid,
    peer_credentials, same_file, PeerCredentials,
};
use crate::protocol::{
    action_hash, exact_keys, explicitly_denied_method, field, is_forward_method, limits_value,
    object, optional_string, required, required_string, Notification, ProtocolError, Request,
    Response, DEFAULT_REQUEST_TIMEOUT_MS,
};
use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{FileTypeExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const MAX_PENDING_REQUESTS: usize = 256;
const MAX_ACTIVE_REQUESTS_PER_CONNECTION: usize = 64;
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone)]
pub struct DaemonConfig {
    pub runtime_dir: PathBuf,
    pub socket_path: Option<PathBuf>,
    pub expected_parent_pid: Option<u32>,
    pub expected_parent_audit_token: Option<[u32; 8]>,
    /// Exact native messaging client admitted for Chromium connections.
    /// Defaults to `dsh-browser-native-client` beside the host executable.
    pub native_client_path: Option<PathBuf>,
    /// Optional SHA-256 pin for the native client executable.
    pub native_client_sha256: Option<[u8; 32]>,
    /// Test/embedding hook. Never enabled by the production CLI.
    pub allow_unverified_test_peers: bool,
}

impl Default for DaemonConfig {
    fn default() -> Self {
        Self {
            runtime_dir: default_runtime_dir(),
            socket_path: None,
            expected_parent_pid: None,
            expected_parent_audit_token: None,
            native_client_path: None,
            native_client_sha256: None,
            allow_unverified_test_peers: false,
        }
    }
}

pub fn default_runtime_dir() -> PathBuf {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".dsh")
        .join("browser-extension")
}

fn default_native_client_path() -> HostResult<PathBuf> {
    let current_exe = std::env::current_exe().map_err(|error| {
        HostError::internal(format!("Failed to resolve current executable: {error}"))
    })?;
    let parent = current_exe.parent().ok_or_else(|| {
        HostError::internal("Current executable has no parent directory".to_owned())
    })?;
    Ok(parent.join("dsh-browser-native-client"))
}

fn validate_native_client_path(path: &Path, expected_sha256: Option<[u8; 32]>) -> HostResult<()> {
    let metadata = fs::metadata(path).map_err(|error| {
        HostError::internal(format!(
            "Failed to inspect native client executable: {error}"
        ))
    })?;
    if !metadata.is_file() {
        return Err(HostError::internal(
            "Native client path is not a regular file".to_owned(),
        ));
    }
    if let Some(expected) = expected_sha256 {
        let bytes = fs::read(path).map_err(|error| {
            HostError::internal(format!("Failed to read native client executable: {error}"))
        })?;
        if !constant_time_eq(&sha256(&bytes), &expected) {
            return Err(HostError::auth(
                "Native client executable does not match the configured SHA-256 pin",
            ));
        }
    }
    Ok(())
}

fn verify_native_client_peer(
    peer_exe: &Path,
    expected_path: &Path,
    expected_sha256: Option<[u8; 32]>,
) -> HostResult<()> {
    if !same_file(peer_exe, expected_path) {
        return Err(HostError::new(
            "PEER_UNAUTHORIZED",
            "Chromium client executable is not the expected native client",
        ));
    }
    if let Some(expected) = expected_sha256 {
        let bytes = fs::read(peer_exe).map_err(|error| {
            HostError::internal(format!("Failed to read native client executable: {error}"))
        })?;
        if !constant_time_eq(&sha256(&bytes), &expected) {
            return Err(HostError::new(
                "PEER_UNAUTHORIZED",
                "Chromium client executable does not match the configured SHA-256 pin",
            ));
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Role {
    Dsh,
    Chromium,
}

impl Role {
    fn as_str(self) -> &'static str {
        match self {
            Role::Dsh => "dsh",
            Role::Chromium => "chromium",
        }
    }
}

#[derive(Debug, Clone)]
struct BrowserHello {
    browser_id: String,
    _family: String,
    browser_boot_id: String,
    extension_instance_id: String,
    _extension_id: String,
}

#[derive(Debug)]
struct ConnectionState {
    id: String,
    role: Role,
    writer: Arc<Mutex<UnixStream>>,
    _peer_pid: u32,
    _audit_token: Option<[u32; 8]>,
    browser: Option<BrowserHello>,
    _last_pong: Arc<AtomicU64>,
    _alive: Arc<AtomicBool>,
    _active_requests: Arc<AtomicUsize>,
}

#[derive(Debug)]
struct PendingRequest {
    source_connection_id: String,
    source_request_id: String,
    source_call_id: Option<String>,
    target_connection_id: String,
    sender: mpsc::Sender<std::result::Result<JsonValue, ProtocolError>>,
}

#[derive(Debug, Default)]
struct RateState {
    window_started: i64,
    count: u64,
}

#[derive(Debug)]
struct DaemonState {
    daemon_instance_id: String,
    policy_version: u64,
    bootstrap_secret: String,
    chromium_capability_token: String,
    parent_pid: u32,
    parent_audit_token: Option<[u32; 8]>,
    native_client_path: PathBuf,
    native_client_sha256: Option<[u8; 32]>,
    allow_unverified_test_peers: bool,
    connections: HashMap<String, ConnectionState>,
    pending: HashMap<(String, String), PendingRequest>,
    consumed_approvals: HashSet<String>,
    consumed_approval_nonces: HashSet<String>,
    approval_journal_path: PathBuf,
    lease_cache: HashMap<(String, String), JsonValue>,
    rates: HashMap<String, RateState>,
}

#[derive(Debug)]
struct SocketGuard {
    path: PathBuf,
    device: u64,
    inode: u64,
}

impl Drop for SocketGuard {
    fn drop(&mut self) {
        if let Ok(metadata) = fs::symlink_metadata(&self.path) {
            if metadata.file_type().is_socket()
                && metadata.dev() == self.device
                && metadata.ino() == self.inode
            {
                let _ = fs::remove_file(&self.path);
            }
        }
    }
}

#[derive(Debug)]
pub struct Daemon {
    listener: UnixListener,
    socket_path: PathBuf,
    capability_path: PathBuf,
    state: Arc<Mutex<DaemonState>>,
    stop: Arc<AtomicBool>,
    _socket_guard: SocketGuard,
    assets: AssetSpool,
}

impl Daemon {
    pub fn bind(config: DaemonConfig) -> HostResult<Self> {
        validate_little_endian()?;
        let native_client_path = match &config.native_client_path {
            Some(path) => path.clone(),
            None => default_native_client_path()?,
        };
        let native_client_path = if config.allow_unverified_test_peers {
            native_client_path
        } else {
            let native_client_path = fs::canonicalize(&native_client_path).map_err(|error| {
                HostError::internal(format!(
                    "Failed to resolve native client executable path: {error}"
                ))
            })?;
            validate_native_client_path(&native_client_path, config.native_client_sha256)?;
            native_client_path
        };
        let runtime_dir = fs::canonicalize(&config.runtime_dir)
            .or_else(|_| {
                fs::create_dir_all(&config.runtime_dir)?;
                fs::canonicalize(&config.runtime_dir)
            })
            .map_err(|error| {
                HostError::internal(format!("Failed to prepare runtime directory: {error}"))
            })?;
        fs::set_permissions(&runtime_dir, fs::Permissions::from_mode(0o700)).map_err(|error| {
            HostError::internal(format!("Failed to protect runtime directory: {error}"))
        })?;
        let socket_path = config
            .socket_path
            .clone()
            .unwrap_or_else(|| runtime_dir.join("host.sock"));
        let socket_path = if socket_path.is_absolute() {
            socket_path
        } else {
            runtime_dir.join(socket_path)
        };
        validate_socket_path(&socket_path)?;
        prepare_socket_path(&socket_path)?;
        let assets = AssetSpool::new(runtime_dir.join("assets"))?;
        let daemon_instance_id = format!("daemon-{}", random_hex(16)?);
        let bootstrap_secret = random_token(32)?;
        let chromium_capability_token = random_token(32)?;
        let parent_pid = config.expected_parent_pid.unwrap_or_else(current_pid);
        let approval_journal_path = runtime_dir.join("approval-journal.json");
        let (consumed_approvals, consumed_approval_nonces) =
            load_approval_journal(&approval_journal_path)?;
        let state = Arc::new(Mutex::new(DaemonState {
            daemon_instance_id: daemon_instance_id.clone(),
            policy_version: 1,
            bootstrap_secret: bootstrap_secret.clone(),
            chromium_capability_token: chromium_capability_token.clone(),
            parent_pid,
            parent_audit_token: config.expected_parent_audit_token,
            native_client_path,
            native_client_sha256: config.native_client_sha256,
            allow_unverified_test_peers: config.allow_unverified_test_peers,
            connections: HashMap::new(),
            pending: HashMap::new(),
            consumed_approvals,
            consumed_approval_nonces,
            approval_journal_path,
            lease_cache: HashMap::new(),
            rates: HashMap::new(),
        }));
        let listener = UnixListener::bind(&socket_path).map_err(|error| {
            HostError::internal(format!("Failed to bind owner-only socket: {error}"))
        })?;
        fs::set_permissions(&socket_path, fs::Permissions::from_mode(0o600))
            .map_err(|error| HostError::internal(format!("Failed to protect socket: {error}")))?;
        listener.set_nonblocking(true).map_err(|error| {
            HostError::internal(format!("Failed to configure listener: {error}"))
        })?;
        let metadata = fs::symlink_metadata(&socket_path)
            .map_err(|error| HostError::internal(format!("Failed to inspect socket: {error}")))?;
        let capability_path = runtime_dir.join("daemon.json");
        let capability = JsonValue::object(vec![
            ("version".into(), JsonValue::from(1u64)),
            ("protocolVersion".into(), JsonValue::from(PROTOCOL_VERSION)),
            (
                "socketPath".into(),
                JsonValue::from(socket_path.to_string_lossy().into_owned()),
            ),
            (
                "daemonInstanceId".into(),
                JsonValue::from(daemon_instance_id),
            ),
            ("daemonPid".into(), JsonValue::from(current_pid() as u64)),
            ("parentPid".into(), JsonValue::from(parent_pid as u64)),
            ("bootstrapSecret".into(), JsonValue::from(bootstrap_secret)),
            (
                "chromiumCapabilityToken".into(),
                JsonValue::from(chromium_capability_token),
            ),
            ("createdAt".into(), JsonValue::from(now_ms())),
            ("limits".into(), limits_value()),
        ]);
        atomic_write_private(&capability_path, &capability)?;
        Ok(Self {
            listener,
            socket_path: socket_path.clone(),
            capability_path,
            state,
            stop: Arc::new(AtomicBool::new(false)),
            _socket_guard: SocketGuard {
                path: socket_path.clone(),
                device: metadata.dev(),
                inode: metadata.ino(),
            },
            assets,
        })
    }

    pub fn socket_path(&self) -> &Path {
        &self.socket_path
    }
    pub fn capability_path(&self) -> &Path {
        &self.capability_path
    }
    pub fn assets(&self) -> &AssetSpool {
        &self.assets
    }

    pub fn shutdown(&self) {
        self.stop.store(true, Ordering::SeqCst);
        let _ = UnixStream::connect(&self.socket_path);
    }

    pub fn run(&self) -> HostResult<()> {
        let mut last_asset_cleanup = Instant::now();
        while !self.stop.load(Ordering::SeqCst) {
            if last_asset_cleanup.elapsed() >= Duration::from_secs(60) {
                self.assets.cleanup_expired()?;
                last_asset_cleanup = Instant::now();
            }
            match self.listener.accept() {
                Ok((stream, _)) => {
                    let state = self.state.clone();
                    let assets = self.assets.clone();
                    thread::spawn(move || {
                        if let Err(error) = handle_connection(stream, state.clone(), assets) {
                            if crate::debug::e2e_enabled() {
                                crate::debug::log(format!(
                                    "connection closed: {}: {}",
                                    error.code, error.message
                                ));
                            } else if !matches!(error.code, "CONNECTION_LOST" | "CANCELLED") {
                                let detail = if state.lock().unwrap().allow_unverified_test_peers {
                                    format!("{}: {}", error.code, error.message)
                                } else {
                                    error.code.to_owned()
                                };
                                eprintln!("native-host connection closed: {detail}");
                            }
                        }
                    });
                }
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(20));
                }
                Err(error) => return Err(HostError::internal(format!("Accept failed: {error}"))),
            }
        }
        Ok(())
    }
}

impl Drop for Daemon {
    fn drop(&mut self) {
        self.shutdown();
        let instance_id = self
            .state
            .lock()
            .ok()
            .map(|state| state.daemon_instance_id.clone());
        if let Ok(bytes) = fs::read(&self.capability_path) {
            if let Ok(value) = json::parse(&bytes) {
                if value.get("daemonInstanceId").and_then(JsonValue::as_str)
                    == instance_id.as_deref()
                {
                    let _ = fs::remove_file(&self.capability_path);
                }
            }
        }
    }
}

fn handle_connection(
    stream: UnixStream,
    state: Arc<Mutex<DaemonState>>,
    assets: AssetSpool,
) -> HostResult<()> {
    let peer = peer_credentials(&stream)?;
    if peer.uid != current_uid() {
        return Err(HostError::new(
            "PEER_UNAUTHORIZED",
            "Peer is not owned by the current user",
        ));
    }
    let mut reader = stream;
    let writer_stream = reader.try_clone().map_err(|error| {
        HostError::new(
            "CONNECTION_LOST",
            format!("Failed to clone socket: {error}"),
        )
    })?;
    reader
        .set_read_timeout(Some(Duration::from_millis(500)))
        .map_err(|error| HostError::internal(format!("Failed to set read timeout: {error}")))?;
    writer_stream
        .set_write_timeout(Some(Duration::from_secs(5)))
        .map_err(|error| HostError::internal(format!("Failed to set write timeout: {error}")))?;
    let writer = Arc::new(Mutex::new(writer_stream));
    let handshake_deadline = Instant::now() + HANDSHAKE_TIMEOUT;
    let (request, hello) = loop {
        if Instant::now() >= handshake_deadline {
            return Err(HostError::new("AUTH_FAILED", "Handshake timed out"));
        }
        let value = match read_frame(&mut reader) {
            Ok(Some(value)) => value,
            Ok(None) => {
                return Err(HostError::new(
                    "CONNECTION_LOST",
                    "Connection closed during handshake",
                ))
            }
            Err(error) if error.code == "TIMEOUT" => continue,
            Err(error) => return Err(error),
        };
        let request = Request::parse(&value)?;
        if request.method != "system.hello" || request.connection_id != "pending" {
            let error = HostError::invalid("First request must be system.hello");
            let _ = write_frame(
                &mut *writer.lock().unwrap(),
                &Response::failure(request.id, error.into()),
            );
            return Err(HostError::auth("Expected system.hello"));
        }
        let hello = match parse_hello(&request, &peer, &state) {
            Ok(hello) => hello,
            Err(error) => {
                let _ = write_frame(
                    &mut *writer.lock().unwrap(),
                    &Response::failure(request.id, error.clone().into()),
                );
                return Err(error);
            }
        };
        break (request, hello);
    };
    let connection_id = format!("conn-{}-{}", hello.role.as_str(), random_hex(12)?);
    let last_pong = Arc::new(AtomicU64::new(now_ms() as u64));
    let alive = Arc::new(AtomicBool::new(true));
    let active_requests = Arc::new(AtomicUsize::new(0));
    {
        let mut guard = state.lock().unwrap();
        guard.connections.insert(
            connection_id.clone(),
            ConnectionState {
                id: connection_id.clone(),
                role: hello.role,
                writer: writer.clone(),
                _peer_pid: peer.pid,
                _audit_token: peer.audit_token,
                browser: hello.browser.clone(),
                _last_pong: last_pong.clone(),
                _alive: alive.clone(),
                _active_requests: active_requests.clone(),
            },
        );
    }
    if hello.role == Role::Dsh {
        refresh_policy(&state)?;
    }
    let welcome = welcome_data(&connection_id, &state)?;
    write_frame(
        &mut *writer.lock().unwrap(),
        &Response::success(request.id, welcome),
    )?;
    if hello.role == Role::Chromium {
        let sync_state = state.clone();
        let sync_connection = connection_id.clone();
        thread::spawn(move || {
            if let Err(error) = refresh_policy_for_target(&sync_state, &sync_connection) {
                eprintln!("native-host policy refresh failed: {error}");
            }
        });
    }
    let heartbeat_state = state.clone();
    let heartbeat_connection = connection_id.clone();
    let heartbeat_writer = writer.clone();
    let heartbeat_alive = alive.clone();
    let heartbeat_last_pong = last_pong.clone();
    thread::spawn(move || {
        let _ = heartbeat_state;
        let mut last_ping = Instant::now() - Duration::from_millis(HEARTBEAT_INTERVAL_MS);
        while heartbeat_alive.load(Ordering::SeqCst) {
            thread::sleep(Duration::from_millis(100));
            let now = Instant::now();
            if now.duration_since(last_ping) >= Duration::from_millis(HEARTBEAT_INTERVAL_MS) {
                let notification = Notification {
                    method: "system.ping".into(),
                    connection_id: heartbeat_connection.clone(),
                    data: JsonValue::Object(Vec::new()),
                };
                if write_frame(
                    &mut *heartbeat_writer.lock().unwrap(),
                    &notification.to_value(&heartbeat_connection),
                )
                .is_err()
                {
                    break;
                }
                last_ping = now;
            }
            let age = now_ms().saturating_sub(heartbeat_last_pong.load(Ordering::SeqCst) as i64);
            if age > HEARTBEAT_TIMEOUT_MS as i64 {
                let _ = heartbeat_writer
                    .lock()
                    .unwrap()
                    .shutdown(std::net::Shutdown::Both);
                break;
            }
        }
    });
    let result = connection_loop(
        &mut reader,
        &writer,
        &connection_id,
        hello.role,
        state.clone(),
        assets,
        &last_pong,
        &active_requests,
    );
    alive.store(false, Ordering::SeqCst);
    cleanup_connection(&state, &connection_id);
    let _ = reader.shutdown(std::net::Shutdown::Both);
    result
}

#[derive(Debug)]
struct Hello {
    role: Role,
    browser: Option<BrowserHello>,
}

fn parse_hello(
    request: &Request,
    peer: &PeerCredentials,
    state: &Arc<Mutex<DaemonState>>,
) -> HostResult<Hello> {
    let data = object(&request.data, "system.hello.data")?;
    exact_keys(
        data,
        &["role", "clientNonce", "protocolVersions", "clientVersion"],
        &[
            "extensionId",
            "browser",
            "browserBootId",
            "extensionInstanceId",
            "capabilityToken",
            "bootstrapSecret",
            "parentPid",
            "pid",
            "auditToken",
        ],
        "system.hello.data",
    )?;
    let role = match required_string(data, "role", 32)?.as_str() {
        "dsh" => Role::Dsh,
        "chromium" => Role::Chromium,
        _ => return Err(HostError::auth("Unsupported client role")),
    };
    let nonce = required_string(data, "clientNonce", 128)?;
    if crate::crypto::base64url_decode(&nonce).map(|bytes| bytes.len()) != Ok(32) {
        return Err(HostError::auth("clientNonce must encode 32 random bytes"));
    }
    let versions = required(data, "protocolVersions")?
        .as_array()
        .ok_or_else(|| HostError::invalid("protocolVersions must be an array"))?;
    if !versions
        .iter()
        .any(|value| value.as_str() == Some(PROTOCOL_VERSION))
    {
        return Err(HostError::new(
            "PROTOCOL_VERSION_MISMATCH",
            "No common protocol version",
        ));
    }
    let _ = required_string(data, "clientVersion", 64)?;
    if let Some(pid) = field(data, "pid") {
        if pid.as_u64() != Some(peer.pid as u64) {
            return Err(HostError::new(
                "PEER_UNAUTHORIZED",
                "Hello PID does not match socket peer",
            ));
        }
    }
    if let Some(token) = optional_string(data, "auditToken", 64)? {
        let expected = audit_token_hex(peer.audit_token)
            .ok_or_else(|| HostError::auth("Audit tokens are unavailable on this platform"))?;
        if !constant_time_eq(expected.as_bytes(), token.to_ascii_lowercase().as_bytes()) {
            return Err(HostError::new(
                "PEER_UNAUTHORIZED",
                "Hello audit token does not match socket peer",
            ));
        }
    }
    let guard = state.lock().unwrap();
    match role {
        Role::Dsh => {
            let secret = required_string(data, "bootstrapSecret", 256)?;
            if !crate::protocol::secret_matches(&guard.bootstrap_secret, &secret) {
                return Err(HostError::auth("Invalid bootstrap secret"));
            }
            if peer.pid != guard.parent_pid {
                return Err(HostError::new(
                    "PEER_UNAUTHORIZED",
                    "DSH peer is not the daemon parent process",
                ));
            }
            if let Some(expected) = guard.parent_audit_token {
                if peer.audit_token != Some(expected) {
                    return Err(HostError::new(
                        "PEER_UNAUTHORIZED",
                        "DSH peer audit token mismatch",
                    ));
                }
            }
            if let Some(parent_pid) = field(data, "parentPid") {
                if parent_pid.as_u64() != Some(guard.parent_pid as u64) {
                    return Err(HostError::new(
                        "PEER_UNAUTHORIZED",
                        "DSH parent PID mismatch",
                    ));
                }
            }
            Ok(Hello {
                role,
                browser: None,
            })
        }
        Role::Chromium => {
            let capability = required_string(data, "capabilityToken", 256)?;
            if !crate::protocol::secret_matches(&guard.chromium_capability_token, &capability) {
                return Err(HostError::auth("Invalid Chromium capability token"));
            }
            let extension_id = required_string(data, "extensionId", 128)?;
            let family = required_string(data, "browser", 32)?;
            if !["chrome", "edge", "brave", "chromium", "vivaldi", "opera"]
                .contains(&family.as_str())
            {
                return Err(HostError::invalid("Unsupported browser family"));
            }
            let browser_boot_id = required_string(data, "browserBootId", 128)?;
            let extension_instance_id = required_string(data, "extensionInstanceId", 128)?;
            if !guard.allow_unverified_test_peers {
                let peer_exe = executable_path(peer.pid)?;
                verify_native_client_peer(
                    &peer_exe,
                    &guard.native_client_path,
                    guard.native_client_sha256,
                )?;
                let parent = field(data, "parentPid")
                    .and_then(JsonValue::as_u64)
                    .ok_or_else(|| HostError::invalid("Chromium hello requires parentPid"))?;
                if parent_pid(peer.pid)? != parent as u32 {
                    return Err(HostError::new(
                        "PEER_UNAUTHORIZED",
                        "Chromium parent PID mismatch",
                    ));
                }
                if !is_allowed_browser(&executable_path(parent as u32)?) {
                    return Err(HostError::new(
                        "PEER_UNAUTHORIZED",
                        "Chromium parent is not an allowed browser process",
                    ));
                }
            }
            let browser_id = format!(
                "browser-{}-{}",
                browser_boot_id.chars().take(12).collect::<String>(),
                extension_instance_id.chars().take(12).collect::<String>()
            );
            Ok(Hello {
                role,
                browser: Some(BrowserHello {
                    browser_id,
                    _family: family,
                    browser_boot_id,
                    extension_instance_id,
                    _extension_id: extension_id,
                }),
            })
        }
    }
}

fn welcome_data(connection_id: &str, state: &Arc<Mutex<DaemonState>>) -> HostResult<JsonValue> {
    let guard = state.lock().unwrap();
    Ok(JsonValue::object(vec![
        ("connectionId".into(), JsonValue::from(connection_id)),
        (
            "daemonInstanceId".into(),
            JsonValue::from(guard.daemon_instance_id.clone()),
        ),
        ("serverNonce".into(), JsonValue::from(random_token(32)?)),
        (
            "policyVersion".into(),
            JsonValue::from(guard.policy_version),
        ),
        ("limits".into(), limits_value()),
    ]))
}

fn current_policy_version(state: &Arc<Mutex<DaemonState>>) -> HostResult<u64> {
    Ok(state.lock().unwrap().policy_version)
}

fn observe_policy_version(state: &Arc<Mutex<DaemonState>>, next_version: u64) -> HostResult<()> {
    if next_version < 1 {
        return Err(HostError::invalid("policyVersion must be positive"));
    }
    let recipients = {
        let mut guard = state.lock().unwrap();
        if next_version < guard.policy_version {
            return Err(HostError::new(
                "POLICY_VERSION_MISMATCH",
                "Browser policy version moved backwards",
            ));
        }
        if next_version == guard.policy_version {
            return Ok(());
        }
        guard.policy_version = next_version;
        guard
            .connections
            .values()
            .filter(|connection| connection.role == Role::Dsh)
            .map(|connection| (connection.id.clone(), connection.writer.clone()))
            .collect::<Vec<_>>()
    };
    let notification = Notification {
        method: "policy.changed".into(),
        connection_id: String::new(),
        data: JsonValue::object([("policyVersion".into(), JsonValue::from(next_version))]),
    };
    for (connection_id, writer) in recipients {
        let _ = write_frame(
            &mut *writer.lock().unwrap(),
            &notification.to_value(&connection_id),
        );
    }
    Ok(())
}

fn refresh_policy_for_target(
    state: &Arc<Mutex<DaemonState>>,
    target_connection_id: &str,
) -> HostResult<u64> {
    let data = query_policy(state, target_connection_id)?;
    let next_version = data
        .get("policyVersion")
        .and_then(JsonValue::as_u64)
        .ok_or_else(|| HostError::invalid("policy.get response is missing policyVersion"))?;
    observe_policy_version(state, next_version)?;
    Ok(next_version)
}

fn refresh_policy(state: &Arc<Mutex<DaemonState>>) -> HostResult<u64> {
    let target = {
        let guard = state.lock().unwrap();
        guard
            .connections
            .values()
            .find(|connection| connection.role == Role::Chromium)
            .map(|connection| connection.id.clone())
    };
    match target {
        Some(target) => refresh_policy_for_target(state, &target),
        None => current_policy_version(state),
    }
}

fn query_policy(
    state: &Arc<Mutex<DaemonState>>,
    target_connection_id: &str,
) -> HostResult<JsonValue> {
    let request_id = format!("policy-sync-{}", random_hex(12)?);
    let (sender, receiver) = mpsc::channel();
    let target_writer = {
        let mut guard = state.lock().unwrap();
        let Some(target) = guard.connections.get(target_connection_id) else {
            return Err(HostError::retryable(
                "HOST_UNAVAILABLE",
                "Browser disconnected during policy refresh",
            ));
        };
        if target.role != Role::Chromium {
            return Err(HostError::new(
                "POLICY_DENIED",
                "Policy refresh target is not Chromium",
            ));
        }
        let target_writer = target.writer.clone();
        guard.pending.insert(
            (target_connection_id.to_owned(), request_id.clone()),
            PendingRequest {
                source_connection_id: String::new(),
                source_request_id: request_id.clone(),
                source_call_id: None,
                target_connection_id: target_connection_id.to_owned(),
                sender,
            },
        );
        target_writer
    };
    let request = Request {
        id: request_id.clone(),
        method: "policy.get".into(),
        connection_id: target_connection_id.to_owned(),
        session_id: None,
        turn_id: None,
        call_id: None,
        // The host enforces the 2s receive timeout locally. Do not send a
        // relative duration to extensions that compare deadlineMs with the
        // wall clock; policy.get does not require this optional field.
        deadline_ms: None,
        data: JsonValue::Object(Vec::new()),
    };
    if let Err(error) = write_frame(
        &mut *target_writer.lock().unwrap(),
        &request.to_value(target_connection_id),
    ) {
        state
            .lock()
            .unwrap()
            .pending
            .remove(&(target_connection_id.to_owned(), request_id));
        return Err(error);
    }
    match receiver.recv_timeout(Duration::from_secs(2)) {
        Ok(Ok(data)) => Ok(data),
        Ok(Err(error)) => Err(host_from_protocol(error)),
        Err(mpsc::RecvTimeoutError::Timeout) => {
            state
                .lock()
                .unwrap()
                .pending
                .remove(&(target_connection_id.to_owned(), request_id));
            Err(HostError::retryable(
                "HOST_UNAVAILABLE",
                "Policy refresh timed out",
            ))
        }
        Err(mpsc::RecvTimeoutError::Disconnected) => {
            state
                .lock()
                .unwrap()
                .pending
                .remove(&(target_connection_id.to_owned(), request_id));
            Err(HostError::new(
                "CONNECTION_LOST",
                "Browser closed during policy refresh",
            ))
        }
    }
}

fn ensure_lease_policy(
    request: &Request,
    source_connection_id: &str,
    state: &Arc<Mutex<DaemonState>>,
) -> HostResult<u64> {
    let data = object(&request.data, "data")?;
    let lease_id = required_string(data, "leaseId", 1024)?;
    let fence = required(data, "fence")?.as_u64().unwrap_or(0);
    let current = current_policy_version(state)?;
    let guard = state.lock().unwrap();
    let lease = guard
        .lease_cache
        .get(&(source_connection_id.to_owned(), lease_id.clone()))
        .ok_or_else(|| HostError::new("LEASE_REQUIRED", "No active host lease for this Session"))?;
    let lease_version = lease
        .get("policyVersion")
        .and_then(JsonValue::as_u64)
        .unwrap_or(0);
    if lease_version != current {
        return Err(HostError::new(
            "POLICY_VERSION_MISMATCH",
            "Lease policyVersion is not current",
        ));
    }
    let lease_fence = lease.get("fence").and_then(JsonValue::as_u64).unwrap_or(0);
    if lease_fence != fence {
        return Err(HostError::new(
            "FENCE_MISMATCH",
            "Lease fence is not current",
        ));
    }
    Ok(current)
}

#[allow(clippy::too_many_arguments)]
fn connection_loop(
    reader: &mut UnixStream,
    writer: &Arc<Mutex<UnixStream>>,
    connection_id: &str,
    role: Role,
    state: Arc<Mutex<DaemonState>>,
    assets: AssetSpool,
    last_pong: &Arc<AtomicU64>,
    active_requests: &Arc<AtomicUsize>,
) -> HostResult<()> {
    loop {
        let value = match read_frame(reader) {
            Ok(Some(value)) => value,
            Ok(None) => {
                crate::debug::log("daemon peer closed connection");
                return Ok(());
            }
            Err(error) if error.code == "TIMEOUT" => continue,
            Err(error) => {
                crate::debug::log(format!("daemon frame read failed: {error}"));
                return Err(error);
            }
        };
        crate::debug::log(format!(
            "daemon received frame method={} id={}",
            value
                .get("method")
                .and_then(JsonValue::as_str)
                .unwrap_or("<response>"),
            value
                .get("id")
                .and_then(JsonValue::as_str)
                .unwrap_or("<none>")
        ));
        if value.get("method").is_some() {
            if value.get("id").is_some() {
                let request = match Request::parse(&value) {
                    Ok(request) => request,
                    Err(error) => {
                        crate::debug::log(format!("daemon request parse failed: {error}"));
                        return Err(error);
                    }
                };
                if request.connection_id != connection_id {
                    let error = HostError::invalid(
                        "Request connectionId does not match authenticated connection",
                    );
                    write_frame(
                        &mut *writer.lock().unwrap(),
                        &Response::failure(request.id, error.into()),
                    )?;
                    continue;
                }
                if !check_rate(&state, connection_id) {
                    let error =
                        HostError::retryable("RATE_LIMITED", "Connection rate limit exceeded");
                    write_frame(
                        &mut *writer.lock().unwrap(),
                        &Response::failure(request.id, error.into()),
                    )?;
                    continue;
                }
                match request.method.as_str() {
                    "system.ping" | "system.pong" => {
                        last_pong.store(now_ms() as u64, Ordering::SeqCst);
                        write_frame(
                            &mut *writer.lock().unwrap(),
                            &Response::success(request.id, JsonValue::Object(Vec::new())),
                        )?;
                    }
                    "system.welcome" => {
                        let response = match welcome_data(connection_id, &state) {
                            Ok(welcome) => Response::success(request.id, welcome),
                            Err(error) => Response::failure(request.id, error.into()),
                        };
                        write_frame(&mut *writer.lock().unwrap(), &response)?;
                    }
                    "system.goodbye" => {
                        write_frame(
                            &mut *writer.lock().unwrap(),
                            &Response::success(request.id, JsonValue::Object(Vec::new())),
                        )?;
                        return Ok(());
                    }
                    "system.cancel" => {
                        let error = cancel_request(&request, connection_id, &state);
                        match error {
                            Ok(()) => write_frame(
                                &mut *writer.lock().unwrap(),
                                &Response::success(
                                    request.id,
                                    JsonValue::object([(
                                        "cancelled".into(),
                                        JsonValue::Bool(true),
                                    )]),
                                ),
                            )?,
                            Err(error) => write_frame(
                                &mut *writer.lock().unwrap(),
                                &Response::failure(request.id, error.into()),
                            )?,
                        }
                    }
                    "assets.begin" | "assets.chunk" | "assets.finish" => {
                        if role != Role::Chromium {
                            let error =
                                HostError::new("POLICY_DENIED", "Only Chromium may stage assets");
                            write_frame(
                                &mut *writer.lock().unwrap(),
                                &Response::failure(request.id, error.into()),
                            )?;
                            continue;
                        }
                        if request.method == "assets.begin" {
                            crate::debug::log(format!(
                                "daemon processing assets.begin id={} bytes={} mime={}",
                                request.id,
                                request
                                    .data
                                    .get("bytes")
                                    .and_then(JsonValue::as_u64)
                                    .unwrap_or(0),
                                request
                                    .data
                                    .get("mime")
                                    .and_then(JsonValue::as_str)
                                    .unwrap_or("<none>")
                            ));
                        }
                        let result =
                            process_chromium_asset_request(&request, connection_id, &assets);
                        match result {
                            Ok(data) => {
                                crate::debug::log(format!(
                                    "daemon {} succeeded id={}",
                                    request.method, request.id
                                ));
                                let response = Response::success(request.id, data);
                                if let Err(error) =
                                    write_frame(&mut *writer.lock().unwrap(), &response)
                                {
                                    crate::debug::log(format!(
                                        "daemon failed to write {} response: {error}",
                                        request.method
                                    ));
                                    return Err(error);
                                }
                            }
                            Err(error) => {
                                crate::debug::log(format!(
                                    "daemon {} failed id={}: {}: {}",
                                    request.method, request.id, error.code, error.message
                                ));
                                let response = Response::failure(request.id, error.into());
                                if let Err(write_error) =
                                    write_frame(&mut *writer.lock().unwrap(), &response)
                                {
                                    crate::debug::log(format!(
                                        "daemon failed to write {} error response: {write_error}",
                                        request.method
                                    ));
                                    return Err(write_error);
                                }
                            }
                        }
                    }
                    "assets.read" | "assets.readChunk" | "assets.delete" => {
                        if role != Role::Dsh {
                            let error =
                                HostError::new("POLICY_DENIED", "Only DSH may read spooled assets");
                            write_frame(
                                &mut *writer.lock().unwrap(),
                                &Response::failure(request.id, error.into()),
                            )?;
                            continue;
                        }
                        let result = handle_asset_request(&request, connection_id, &assets);
                        match result {
                            Ok(data) => write_frame(
                                &mut *writer.lock().unwrap(),
                                &Response::success(request.id, data),
                            )?,
                            Err(error) => write_frame(
                                &mut *writer.lock().unwrap(),
                                &Response::failure(request.id, error.into()),
                            )?,
                        }
                    }
                    _ => {
                        if let Some(code) = explicitly_denied_method(&request.method) {
                            let error = HostError::new(code, "Method is disabled in P1");
                            write_frame(
                                &mut *writer.lock().unwrap(),
                                &Response::failure(request.id, error.into()),
                            )?;
                            continue;
                        }
                        if !is_forward_method(&request.method) {
                            let error =
                                HostError::new("METHOD_NOT_FOUND", "Unknown or disabled method");
                            write_frame(
                                &mut *writer.lock().unwrap(),
                                &Response::failure(request.id, error.into()),
                            )?;
                            continue;
                        }
                        if role != Role::Dsh {
                            let error = HostError::new(
                                "POLICY_DENIED",
                                "Only DSH may invoke browser methods",
                            );
                            write_frame(
                                &mut *writer.lock().unwrap(),
                                &Response::failure(request.id, error.into()),
                            )?;
                            continue;
                        }
                        let active = active_requests.fetch_add(1, Ordering::SeqCst) + 1;
                        if active > MAX_ACTIVE_REQUESTS_PER_CONNECTION {
                            active_requests.fetch_sub(1, Ordering::SeqCst);
                            let error = HostError::retryable(
                                "RATE_LIMITED",
                                "Too many concurrent requests",
                            );
                            write_frame(
                                &mut *writer.lock().unwrap(),
                                &Response::failure(request.id, error.into()),
                            )?;
                            continue;
                        }
                        let worker_state = state.clone();
                        let worker_writer = writer.clone();
                        let worker_connection = connection_id.to_owned();
                        let worker_active = active_requests.clone();
                        thread::spawn(move || {
                            let result =
                                process_forward(&request, &worker_connection, &worker_state);
                            let response = match result {
                                Ok(data) => Response::success(request.id, data),
                                Err(error) => Response::failure(request.id, error),
                            };
                            let _ = write_frame(&mut *worker_writer.lock().unwrap(), &response);
                            worker_active.fetch_sub(1, Ordering::SeqCst);
                        });
                    }
                }
            } else {
                let notification = Notification::parse(&value)?;
                if notification.connection_id != connection_id {
                    return Err(HostError::invalid("Notification connectionId mismatch"));
                }
                match notification.method.as_str() {
                    "system.pong" => last_pong.store(now_ms() as u64, Ordering::SeqCst),
                    "system.ping" => {
                        last_pong.store(now_ms() as u64, Ordering::SeqCst);
                        let pong = Notification {
                            method: "system.pong".into(),
                            connection_id: connection_id.to_owned(),
                            data: JsonValue::Object(Vec::new()),
                        };
                        write_frame(&mut *writer.lock().unwrap(), &pong.to_value(connection_id))?;
                    }
                    "system.goodbye" => return Ok(()),
                    "browsers.changed" | "tabs.changed" | "lease.revoked" | "policy.changed"
                    | "policy.revoked" | "policy.revoke" | "connection.state"
                        if role == Role::Chromium =>
                    {
                        if matches!(
                            notification.method.as_str(),
                            "policy.changed" | "policy.revoked" | "policy.revoke"
                        ) {
                            if let Some(version) = notification
                                .data
                                .get("policyVersion")
                                .and_then(JsonValue::as_u64)
                            {
                                observe_policy_version(&state, version)?;
                            }
                        }
                        if notification.method == "lease.revoked" {
                            if let Some(lease_id) =
                                notification.data.get("leaseId").and_then(JsonValue::as_str)
                            {
                                let mut guard = state.lock().unwrap();
                                let keys: Vec<_> = guard
                                    .lease_cache
                                    .keys()
                                    .filter(|(_, cached_id)| cached_id == lease_id)
                                    .cloned()
                                    .collect();
                                for key in keys {
                                    guard.lease_cache.remove(&key);
                                }
                            }
                        }
                        broadcast_notification(&state, &notification);
                    }
                    _ => {}
                }
            }
        } else if value.get("result").is_some() || value.get("error").is_some() {
            let response = Response::parse(&value)?;
            handle_response(&state, connection_id, response);
        } else {
            return Err(HostError::invalid(
                "Frame is neither request, response, nor notification",
            ));
        }
    }
}

fn process_forward(
    request: &Request,
    source_connection_id: &str,
    state: &Arc<Mutex<DaemonState>>,
) -> std::result::Result<JsonValue, ProtocolError> {
    let result = process_forward_inner(request, source_connection_id, state);
    result.map_err(ProtocolError::from)
}

fn process_forward_inner(
    request: &Request,
    source_connection_id: &str,
    state: &Arc<Mutex<DaemonState>>,
) -> HostResult<JsonValue> {
    object(&request.data, "data")?;
    let (target_id, target_writer) = select_target(request, state)?;
    let needs_policy_refresh = matches!(
        request.method.as_str(),
        "tabs.claim"
            | "tabs.release"
            | "tabs.navigate"
            | "tabs.snapshot"
            | "tabs.act"
            | "tabs.click"
            | "tabs.type"
            | "tabs.scroll"
            | "tabs.screenshot"
            | "policy.grantOnce"
    );
    if needs_policy_refresh {
        refresh_policy_for_target(state, &target_id)?;
    }
    validate_method_data(request, state)?;
    validate_approval(request, state)?;
    if matches!(
        request.method.as_str(),
        "tabs.release"
            | "tabs.navigate"
            | "tabs.snapshot"
            | "tabs.act"
            | "tabs.click"
            | "tabs.type"
            | "tabs.scroll"
            | "tabs.screenshot"
    ) {
        ensure_lease_policy(request, source_connection_id, state)?;
    }
    let policy_at_start = current_policy_version(state)?;
    let timeout = Duration::from_millis(request.deadline_ms.unwrap_or(DEFAULT_REQUEST_TIMEOUT_MS));
    let (sender, receiver) = mpsc::channel();
    {
        let mut guard = state.lock().unwrap();
        if guard.pending.len() >= MAX_PENDING_REQUESTS {
            return Err(HostError::retryable(
                "RATE_LIMITED",
                "Too many pending requests",
            ));
        }
        let key = (target_id.clone(), request.id.clone());
        if guard.pending.contains_key(&key) {
            return Err(HostError::new(
                "DUPLICATE_REQUEST",
                "Duplicate request ID on target connection",
            ));
        }
        guard.pending.insert(
            key,
            PendingRequest {
                source_connection_id: source_connection_id.to_owned(),
                source_request_id: request.id.clone(),
                source_call_id: request.call_id.clone(),
                target_connection_id: target_id.clone(),
                sender,
            },
        );
    }
    let mut forwarded_request = request.clone();
    forwarded_request.data = normalize_outbound(request)?;
    if !matches!(
        request.method.as_str(),
        "tabs.claim" | "tabs.navigate" | "tabs.act"
    ) {
        // These methods do not require deadlineMs in the final contracts.
        // Omitting it avoids the extension's wall-clock/relative mismatch;
        // the host still enforces the original bounded timeout locally.
        forwarded_request.deadline_ms = None;
    }
    let forwarded = forwarded_request.to_value(&target_id);
    if let Err(error) = write_frame(&mut *target_writer.lock().unwrap(), &forwarded) {
        state
            .lock()
            .unwrap()
            .pending
            .remove(&(target_id, request.id.clone()));
        return Err(error);
    }
    match receiver.recv_timeout(timeout) {
        Ok(Ok(data)) => {
            if request.method == "policy.get" {
                let next_version = data
                    .get("policyVersion")
                    .and_then(JsonValue::as_u64)
                    .ok_or_else(|| {
                        HostError::invalid("policy.get response is missing policyVersion")
                    })?;
                observe_policy_version(state, next_version)?;
            }
            if request.method != "policy.get" && current_policy_version(state)? != policy_at_start {
                return Err(HostError::new(
                    "POLICY_VERSION_MISMATCH",
                    "Browser policy changed while the request was in flight",
                ));
            }
            if request.method == "browsers.list" {
                learn_browser_id(state, &target_id, &data);
            }
            normalize_inbound(request, source_connection_id, data, state)
        }
        Ok(Err(error)) => Err(host_from_protocol(error)),
        Err(mpsc::RecvTimeoutError::Timeout) => {
            state
                .lock()
                .unwrap()
                .pending
                .remove(&(target_id, request.id.clone()));
            Err(HostError::new("TIMEOUT", "Browser request timed out"))
        }
        Err(mpsc::RecvTimeoutError::Disconnected) => {
            state
                .lock()
                .unwrap()
                .pending
                .remove(&(target_id, request.id.clone()));
            Err(HostError::new(
                "CONNECTION_LOST",
                "Browser connection closed before response",
            ))
        }
    }
}

fn host_from_protocol(error: ProtocolError) -> HostError {
    let code = match error.code.as_str() {
        "FRAME_TOO_LARGE" => "FRAME_TOO_LARGE",
        "INPUT_TOO_LARGE" => "INPUT_TOO_LARGE",
        "INVALID_MESSAGE" => "INVALID_MESSAGE",
        "HOST_UNAVAILABLE" => "HOST_UNAVAILABLE",
        "CONNECTION_LOST" => "CONNECTION_LOST",
        "HEARTBEAT_TIMEOUT" => "HEARTBEAT_TIMEOUT",
        "POLICY_DENIED" => "POLICY_DENIED",
        "POLICY_VERSION_MISMATCH" => "POLICY_VERSION_MISMATCH",
        "ORIGIN_DENIED" => "ORIGIN_DENIED",
        "ORIGIN_GRANT_REQUIRED" => "ORIGIN_GRANT_REQUIRED",
        "CAPABILITY_DENIED" => "CAPABILITY_DENIED",
        "APPROVAL_REQUIRED" => "APPROVAL_REQUIRED",
        "APPROVAL_DENIED" => "APPROVAL_DENIED",
        "APPROVAL_REJECTED" => "APPROVAL_REJECTED",
        "APPROVAL_UNAVAILABLE" => "APPROVAL_UNAVAILABLE",
        "APPROVAL_EXPIRED" => "APPROVAL_EXPIRED",
        "APPROVAL_REPLAYED" => "APPROVAL_REPLAYED",
        "APPROVAL_MISMATCH" => "APPROVAL_MISMATCH",
        "LEASE_REQUIRED" => "LEASE_REQUIRED",
        "LEASE_NOT_FOUND" => "LEASE_NOT_FOUND",
        "LEASE_CONFLICT" => "LEASE_CONFLICT",
        "LEASE_EXPIRED" => "LEASE_EXPIRED",
        "FENCE_MISMATCH" => "FENCE_MISMATCH",
        "TAB_BUSY" => "TAB_BUSY",
        "TAB_STALE" => "TAB_STALE",
        "SNAPSHOT_EXPIRED" => "SNAPSHOT_EXPIRED",
        "CDP_DENIED" => "CDP_DENIED",
        "CDP_METHOD_DENIED" => "CDP_METHOD_DENIED",
        "CDP_COMMAND_FAILED" => "CDP_COMMAND_FAILED",
        "ASSET_TOO_LARGE" => "ASSET_TOO_LARGE",
        "ASSET_TYPE_DENIED" => "ASSET_TYPE_DENIED",
        "ASSET_NOT_FOUND" => "ASSET_NOT_FOUND",
        "ASSET_EXPIRED" => "ASSET_EXPIRED",
        "RATE_LIMITED" => "RATE_LIMITED",
        "CANCELLED" => "CANCELLED",
        "TIMEOUT" => "TIMEOUT",
        "METHOD_NOT_FOUND" => "METHOD_NOT_FOUND",
        "DUPLICATE_REQUEST" => "DUPLICATE_REQUEST",
        "REQUEST_NOT_FOUND" => "REQUEST_NOT_FOUND",
        "AUTH_FAILED" => "AUTH_FAILED",
        "PEER_UNAUTHORIZED" => "PEER_UNAUTHORIZED",
        "PROTOCOL_VERSION_MISMATCH" => "PROTOCOL_VERSION_MISMATCH",
        "INTERNAL" => "INTERNAL",
        _ => "INTERNAL",
    };
    let mut mapped = HostError::new(code, error.message);
    mapped.retryable = error.retryable;
    mapped
}

fn handle_response(
    state: &Arc<Mutex<DaemonState>>,
    target_connection_id: &str,
    response: Response,
) {
    let key = (target_connection_id.to_owned(), response.id.clone());
    let pending = state.lock().unwrap().pending.remove(&key);
    let Some(pending) = pending else {
        return;
    };
    if response.error.is_some() || response.result.is_some() {
        let _ = pending.sender.send(
            response
                .error
                .map_or_else(|| Ok(response.result.unwrap()), Err),
        );
    }
}

fn cleanup_connection(state: &Arc<Mutex<DaemonState>>, connection_id: &str) {
    let mut guard = state.lock().unwrap();
    guard.connections.remove(connection_id);
    guard.rates.remove(connection_id);
    let cancelled: Vec<(String, String)> = guard
        .pending
        .iter()
        .filter(|(_, pending)| {
            pending.source_connection_id == connection_id
                || pending.target_connection_id == connection_id
        })
        .map(|(key, _)| key.clone())
        .collect();
    for key in cancelled {
        if let Some(pending) = guard.pending.remove(&key) {
            let error = if pending.source_connection_id == connection_id {
                ProtocolError {
                    code: "CANCELLED".into(),
                    message: "Source connection closed".into(),
                    retryable: false,
                    details: None,
                }
            } else {
                ProtocolError {
                    code: "CONNECTION_LOST".into(),
                    message: "Browser connection closed".into(),
                    retryable: true,
                    details: None,
                }
            };
            let _ = pending.sender.send(Err(error));
        }
    }
}

fn broadcast_notification(state: &Arc<Mutex<DaemonState>>, notification: &Notification) {
    let guard = state.lock().unwrap();
    for connection in guard
        .connections
        .values()
        .filter(|connection| connection.role == Role::Dsh)
    {
        let _ = write_frame(
            &mut *connection.writer.lock().unwrap(),
            &notification.to_value(&connection.id),
        );
    }
}

fn select_target(
    request: &Request,
    state: &Arc<Mutex<DaemonState>>,
) -> HostResult<(String, Arc<Mutex<UnixStream>>)> {
    let data = object(&request.data, "data")?;
    let browser_id = optional_string(data, "browserId", 256)?;
    let guard = state.lock().unwrap();
    let chromium: Vec<&ConnectionState> = guard
        .connections
        .values()
        .filter(|connection| connection.role == Role::Chromium)
        .collect();
    if chromium.is_empty() {
        return Err(HostError::retryable(
            "HOST_UNAVAILABLE",
            "No Chromium client is connected",
        ));
    }
    if let Some(browser_id) = browser_id {
        if let Some(connection) = chromium.iter().find(|connection| {
            connection
                .browser
                .as_ref()
                .map(|browser| {
                    browser.browser_id == browser_id
                        || browser.browser_boot_id == browser_id
                        || browser.extension_instance_id == browser_id
                })
                .unwrap_or(false)
        }) {
            return Ok((connection.id.clone(), connection.writer.clone()));
        }
        if chromium.len() > 1 {
            return Err(HostError::new(
                "HOST_UNAVAILABLE",
                "Requested browser is not connected",
            ));
        }
    }
    if chromium.len() > 1 && request.method != "browsers.list" {
        return Err(HostError::invalid(
            "browserId is required when multiple browsers are connected",
        ));
    }
    let connection = chromium[0];
    Ok((connection.id.clone(), connection.writer.clone()))
}

fn check_rate(state: &Arc<Mutex<DaemonState>>, connection_id: &str) -> bool {
    let now = now_ms();
    let mut guard = state.lock().unwrap();
    let rate = guard.rates.entry(connection_id.to_owned()).or_default();
    if now - rate.window_started >= 60_000 {
        rate.window_started = now;
        rate.count = 0;
    }
    rate.count += 1;
    rate.count <= 600
}

fn cancel_request(
    request: &Request,
    connection_id: &str,
    state: &Arc<Mutex<DaemonState>>,
) -> HostResult<()> {
    let data = object(&request.data, "system.cancel.data")?;
    exact_keys(data, &["requestId"], &["callId"], "system.cancel.data")?;
    let request_id = optional_string(data, "requestId", 128)?;
    let call_id = optional_string(data, "callId", 256)?;
    if request_id.is_none() && call_id.is_none() {
        return Err(HostError::invalid(
            "system.cancel requires requestId or callId",
        ));
    }
    let mut guard = state.lock().unwrap();
    let keys: Vec<(String, String)> = guard
        .pending
        .iter()
        .filter(|(_, pending)| {
            pending.source_connection_id == connection_id
                && (request_id
                    .as_ref()
                    .map(|id| &pending.source_request_id == id)
                    .unwrap_or(false)
                    || call_id
                        .as_ref()
                        .zip(pending.source_call_id.as_ref())
                        .map(|(left, right)| left == right)
                        .unwrap_or(false))
        })
        .map(|(key, _)| key.clone())
        .collect();
    if keys.is_empty() {
        return Err(HostError::new(
            "REQUEST_NOT_FOUND",
            "Pending request not found",
        ));
    }
    for key in keys {
        if let Some(pending) = guard.pending.remove(&key) {
            let _ = pending.sender.send(Err(ProtocolError {
                code: "CANCELLED".into(),
                message: "Request cancelled by caller".into(),
                retryable: false,
                details: None,
            }));
        }
    }
    Ok(())
}

fn learn_browser_id(state: &Arc<Mutex<DaemonState>>, connection_id: &str, data: &JsonValue) {
    let Some(browsers) = data.get("browsers").and_then(JsonValue::as_array) else {
        return;
    };
    if browsers.len() != 1 {
        return;
    }
    let Some(browser_id) = browsers[0].get("browserId").and_then(JsonValue::as_str) else {
        return;
    };
    if let Some(connection) = state.lock().unwrap().connections.get_mut(connection_id) {
        if let Some(browser) = &mut connection.browser {
            browser.browser_id = browser_id.to_owned();
        }
    }
}

fn normalize_outbound(request: &Request) -> HostResult<JsonValue> {
    let mut entries = object(&request.data, "data")?.to_vec();
    match request.method.as_str() {
        "browsers.list" | "tabs.list" | "policy.get" => entries.clear(),
        "tabs.claim" | "tabs.act" | "policy.grantOnce" => {}
        "tabs.release" => entries.retain(|(key, _)| key == "leaseId" || key == "fence"),
        "tabs.navigate" => {
            entries.retain(|(key, _)| {
                matches!(
                    key.as_str(),
                    "leaseId" | "fence" | "expectedOrigin" | "url" | "targetOrigin"
                )
            });
            if !entries.iter().any(|(key, _)| key == "targetOrigin") {
                let url = entries
                    .iter()
                    .find(|(key, _)| key == "url")
                    .and_then(|(_, value)| value.as_str())
                    .ok_or_else(|| HostError::invalid("tabs.navigate requires url"))?;
                entries.push((
                    "targetOrigin".into(),
                    JsonValue::from(origin_from_url(url)?),
                ));
            }
        }
        "tabs.snapshot" => {
            entries.retain(|(key, _)| matches!(key.as_str(), "leaseId" | "fence" | "frameId"));
        }
        "tabs.click" | "tabs.type" | "tabs.scroll" => {
            entries.retain(|(key, _)| {
                !matches!(key.as_str(), "browserId" | "expectedOrigin" | "append")
            });
        }
        "tabs.screenshot" => {
            entries.retain(|(key, _)| matches!(key.as_str(), "leaseId" | "fence" | "format"));
        }
        _ => {}
    }
    Ok(JsonValue::Object(entries))
}

fn normalize_inbound(
    request: &Request,
    source_connection_id: &str,
    data: JsonValue,
    state: &Arc<Mutex<DaemonState>>,
) -> HostResult<JsonValue> {
    match request.method.as_str() {
        "tabs.claim" => {
            let lease = data.get("lease").cloned().unwrap_or(data);
            validate_lease_version(&lease, state)?;
            let lease_id = lease
                .get("leaseId")
                .and_then(JsonValue::as_str)
                .ok_or_else(|| HostError::invalid("Extension returned an invalid lease"))?;
            state.lock().unwrap().lease_cache.insert(
                (source_connection_id.to_owned(), lease_id.to_owned()),
                lease.clone(),
            );
            Ok(JsonValue::object([("lease".into(), lease)]))
        }
        "tabs.release" => {
            if let Some(lease_id) = request.data.get("leaseId").and_then(JsonValue::as_str) {
                state
                    .lock()
                    .unwrap()
                    .lease_cache
                    .remove(&(source_connection_id.to_owned(), lease_id.to_owned()));
            }
            Ok(data)
        }
        "tabs.navigate" => {
            let lease = data.get("lease").cloned().unwrap_or(data);
            validate_lease_version(&lease, state)?;
            let lease_id = lease
                .get("leaseId")
                .and_then(JsonValue::as_str)
                .ok_or_else(|| HostError::invalid("Extension returned an invalid lease"))?;
            state.lock().unwrap().lease_cache.insert(
                (source_connection_id.to_owned(), lease_id.to_owned()),
                lease.clone(),
            );
            Ok(JsonValue::object([("lease".into(), lease)]))
        }
        "tabs.snapshot" => {
            let lease_id = required_string_value(&data, "leaseId", 1024)?;
            let fence = data
                .get("fence")
                .and_then(JsonValue::as_u64)
                .ok_or_else(|| HostError::invalid("Snapshot response is missing fence"))?;
            let lease = lease_from_response(request, source_connection_id, &data, state)?;
            let snapshot = data
                .get("snapshot")
                .cloned()
                .ok_or_else(|| HostError::invalid("Extension returned no snapshot"))?;
            if snapshot.get("leaseId").and_then(JsonValue::as_str)
                != lease.get("leaseId").and_then(JsonValue::as_str)
                || snapshot.get("fence").and_then(JsonValue::as_u64)
                    != lease.get("fence").and_then(JsonValue::as_u64)
                || snapshot.get("origin").and_then(JsonValue::as_str)
                    != lease.get("origin").and_then(JsonValue::as_str)
            {
                return Err(HostError::new(
                    "SNAPSHOT_EXPIRED",
                    "Snapshot identity does not match the current lease",
                ));
            }
            let snapshot = redact_snapshot_credentials(snapshot)?;
            Ok(JsonValue::object(vec![
                ("leaseId".into(), JsonValue::from(lease_id)),
                ("fence".into(), JsonValue::from(fence)),
                ("snapshot".into(), snapshot),
            ]))
        }
        "tabs.act" => {
            let _ = lease_from_response(request, source_connection_id, &data, state)?;
            let ok = data
                .get("ok")
                .and_then(JsonValue::as_bool)
                .ok_or_else(|| HostError::invalid("tabs.act response is missing ok"))?;
            Ok(JsonValue::object([("ok".into(), JsonValue::from(ok))]))
        }
        "tabs.click" | "tabs.type" | "tabs.scroll" => {
            let lease = lease_from_response(request, source_connection_id, &data, state)?;
            Ok(JsonValue::object(vec![
                ("lease".into(), lease),
                ("accepted".into(), JsonValue::Bool(true)),
            ]))
        }
        "tabs.screenshot" => {
            let lease = lease_from_response(request, source_connection_id, &data, state)?;
            let asset = data.get("asset").cloned().unwrap_or(data);
            if let Some(asset_lease_id) = asset.get("leaseId").and_then(JsonValue::as_str) {
                if lease.get("leaseId").and_then(JsonValue::as_str) != Some(asset_lease_id) {
                    return Err(HostError::new(
                        "LEASE_CONFLICT",
                        "Screenshot asset lease mismatch",
                    ));
                }
            }
            Ok(JsonValue::object([("asset".into(), asset)]))
        }
        _ => Ok(data),
    }
}

fn validate_lease_version(lease: &JsonValue, state: &Arc<Mutex<DaemonState>>) -> HostResult<()> {
    let lease_version = lease
        .get("policyVersion")
        .and_then(JsonValue::as_u64)
        .ok_or_else(|| HostError::invalid("Extension lease is missing policyVersion"))?;
    if lease_version != current_policy_version(state)? {
        return Err(HostError::new(
            "POLICY_VERSION_MISMATCH",
            "Extension lease policyVersion is not current",
        ));
    }
    Ok(())
}

fn required_string_value(data: &JsonValue, key: &str, max: usize) -> HostResult<String> {
    let value = data
        .get(key)
        .and_then(JsonValue::as_str)
        .ok_or_else(|| HostError::invalid(format!("Response is missing {key}")))?;
    if value.is_empty() || value.len() > max {
        return Err(HostError::invalid(format!("Response {key} is invalid")));
    }
    Ok(value.to_owned())
}

fn redact_snapshot_credentials(mut snapshot: JsonValue) -> HostResult<JsonValue> {
    let Some(nodes) = snapshot.get_mut("nodes").and_then(JsonValue::as_array_mut) else {
        return Ok(snapshot);
    };
    for node in nodes {
        if node.get("credential").and_then(JsonValue::as_bool) != Some(true) {
            continue;
        }
        if let JsonValue::Object(entries) = node {
            set_json_field(entries, "name", JsonValue::from("[credential]"));
            entries.retain(|(key, _)| !matches!(key.as_str(), "value" | "attributes"));
        }
    }
    Ok(snapshot)
}

fn lease_from_response(
    request: &Request,
    source_connection_id: &str,
    data: &JsonValue,
    state: &Arc<Mutex<DaemonState>>,
) -> HostResult<JsonValue> {
    let request_data = object(&request.data, "data")?;
    let lease_id = data
        .get("leaseId")
        .and_then(JsonValue::as_str)
        .or_else(|| field(request_data, "leaseId").and_then(JsonValue::as_str))
        .ok_or_else(|| HostError::invalid("Extension response is missing leaseId"))?;
    let fence = data
        .get("fence")
        .and_then(JsonValue::as_u64)
        .or_else(|| field(request_data, "fence").and_then(JsonValue::as_u64))
        .ok_or_else(|| HostError::invalid("Extension response is missing fence"))?;
    let origin = data
        .get("origin")
        .and_then(JsonValue::as_str)
        .or_else(|| field(request_data, "expectedOrigin").and_then(JsonValue::as_str));
    let mut guard = state.lock().unwrap();
    let key = (source_connection_id.to_owned(), lease_id.to_owned());
    let mut lease = guard.lease_cache.get(&key).cloned().unwrap_or_else(|| {
        JsonValue::object(vec![
            ("leaseId".into(), JsonValue::from(lease_id)),
            ("state".into(), JsonValue::from("attached")),
            (
                "policyVersion".into(),
                JsonValue::from(guard.policy_version),
            ),
        ])
    });
    if let JsonValue::Object(entries) = &mut lease {
        set_json_field(entries, "leaseId", JsonValue::from(lease_id));
        set_json_field(entries, "fence", JsonValue::from(fence));
        if let Some(origin) = origin {
            set_json_field(entries, "origin", JsonValue::from(origin));
        }
        set_json_field(entries, "state", JsonValue::from("attached"));
        set_json_field(entries, "lastHeartbeatAt", JsonValue::from(now_ms()));
    }
    guard.lease_cache.insert(key, lease.clone());
    Ok(lease)
}

fn set_json_field(entries: &mut Vec<(String, JsonValue)>, key: &str, value: JsonValue) {
    if let Some((_, existing)) = entries.iter_mut().find(|(candidate, _)| candidate == key) {
        *existing = value;
    } else {
        entries.push((key.to_owned(), value));
    }
}

fn validate_method_data(request: &Request, state: &Arc<Mutex<DaemonState>>) -> HostResult<()> {
    let required_params: &[&str] = match request.method.as_str() {
        "browsers.list" | "tabs.list" => &["sessionId"],
        "tabs.claim" | "tabs.navigate" | "tabs.act" | "tabs.click" | "tabs.type"
        | "tabs.scroll" => &["sessionId", "turnId", "callId", "deadlineMs"],
        "tabs.release" | "tabs.snapshot" | "tabs.screenshot" | "policy.grantOnce" => {
            &["sessionId", "callId"]
        }
        _ => &[],
    };
    for param in required_params {
        let present = match *param {
            "sessionId" => request.session_id.is_some(),
            "turnId" => request.turn_id.is_some(),
            "callId" => request.call_id.is_some(),
            "deadlineMs" => request.deadline_ms.is_some(),
            _ => false,
        };
        if !present {
            return Err(HostError::invalid(format!("params.{param} is required")));
        }
    }
    let data = object(&request.data, "data")?;
    match request.method.as_str() {
        "browsers.list" => exact_keys(data, &[], &["browserId"], "data"),
        "tabs.list" => exact_keys(data, &[], &["browserId", "sessionId"], "data"),
        "policy.get" => exact_keys(data, &[], &["browserId"], "data"),
        "policy.grantOnce" => {
            exact_keys(data, &["grant"], &[], "data")?;
            validate_policy_grant_once(request, required(data, "grant")?, state)
        }
        "tabs.claim" => {
            exact_keys(
                data,
                &[
                    "browserId",
                    "tabKey",
                    "expectedOrigin",
                    "requestedCapabilities",
                ],
                &["approvalGrant"],
                "data",
            )?;
            required_string(data, "browserId", 1024)?;
            required_string(data, "tabKey", 1024)?;
            validate_origin(required_string(data, "expectedOrigin", 2048)?)?;
            let capabilities = required(data, "requestedCapabilities")?
                .as_array()
                .ok_or_else(|| HostError::invalid("requestedCapabilities must be an array"))?;
            if capabilities.is_empty() || capabilities.len() > 4 {
                return Err(HostError::invalid(
                    "requestedCapabilities has invalid length",
                ));
            }
            let mut seen = HashSet::new();
            for capability in capabilities {
                let capability = capability.as_str().ok_or_else(|| {
                    HostError::invalid("requestedCapabilities entries must be strings")
                })?;
                if !matches!(capability, "read" | "interact" | "navigate" | "screenshot") {
                    return Err(HostError::new(
                        "CAPABILITY_DENIED",
                        "Requested capability is disabled in P1",
                    ));
                }
                if !seen.insert(capability) {
                    return Err(HostError::invalid("Duplicate requested capability"));
                }
            }
            Ok(())
        }
        "tabs.release" => {
            exact_keys(data, &["leaseId", "fence"], &["browserId"], "data")?;
            validate_lease_ref(data)
        }
        "tabs.navigate" => {
            exact_keys(
                data,
                &["leaseId", "fence", "expectedOrigin", "url"],
                &["targetOrigin", "browserId"],
                "data",
            )?;
            validate_lease_ref(data)?;
            validate_origin(required_string(data, "expectedOrigin", 2048)?)?;
            let url = required_string(data, "url", 8192)?;
            validate_navigation_url(url.clone())?;
            let target_origin = match field(data, "targetOrigin") {
                Some(_) => required_string(data, "targetOrigin", 2048)?,
                None => origin_from_url(&url)?,
            };
            validate_origin(target_origin)?;
            Ok(())
        }
        "tabs.snapshot" => {
            exact_keys(
                data,
                &["leaseId", "fence"],
                &["frameId", "browserId", "expectedOrigin"],
                "data",
            )?;
            validate_lease_ref(data)?;
            if let Some(frame_id) = field(data, "frameId") {
                required_string(data, "frameId", 1024)?;
                let _ = frame_id;
            }
            if field(data, "expectedOrigin").is_some() {
                validate_origin(required_string(data, "expectedOrigin", 2048)?)?;
            }
            Ok(())
        }
        "tabs.act" => {
            let action = required_string(data, "action", 16)?;
            match action.as_str() {
                "click" => {
                    exact_keys(
                        data,
                        &["leaseId", "fence", "snapshotId", "nodeId", "action"],
                        &[],
                        "data",
                    )?;
                    validate_lease_ref(data)?;
                    required_string(data, "snapshotId", 1024)?;
                    required_string(data, "nodeId", 1024)?;
                }
                "type" => {
                    exact_keys(
                        data,
                        &["leaseId", "fence", "snapshotId", "nodeId", "action", "text"],
                        &[],
                        "data",
                    )?;
                    validate_lease_ref(data)?;
                    required_string(data, "snapshotId", 1024)?;
                    required_string(data, "nodeId", 1024)?;
                    let text = required(data, "text")?
                        .as_str()
                        .ok_or_else(|| HostError::invalid("text must be a string"))?;
                    if text.is_empty() || text.len() > 20_000 {
                        return Err(HostError::invalid("text length must be in 1..=20000"));
                    }
                }
                "scroll" => {
                    exact_keys(
                        data,
                        &[
                            "leaseId",
                            "fence",
                            "snapshotId",
                            "action",
                            "deltaX",
                            "deltaY",
                        ],
                        &[],
                        "data",
                    )?;
                    validate_lease_ref(data)?;
                    required_string(data, "snapshotId", 1024)?;
                    validate_integer_range(data, "deltaX", -1_000_000, 1_000_000)?;
                    validate_integer_range(data, "deltaY", -1_000_000, 1_000_000)?;
                }
                "press" => {
                    exact_keys(
                        data,
                        &["leaseId", "fence", "snapshotId", "action", "key"],
                        &[],
                        "data",
                    )?;
                    validate_lease_ref(data)?;
                    required_string(data, "snapshotId", 1024)?;
                    required_string(data, "key", 128)?;
                }
                _ => return Err(HostError::invalid("Unsupported tabs.act action")),
            }
            Ok(())
        }
        "tabs.click" | "tabs.type" | "tabs.scroll" => {
            let mut required_keys = vec!["leaseId", "fence"];
            let mut optional_keys = vec!["browserId", "expectedOrigin"];
            match request.method.as_str() {
                "tabs.click" => required_keys.extend(["snapshotId", "nodeId"]),
                "tabs.type" => {
                    required_keys.extend(["snapshotId", "nodeId", "text"]);
                    optional_keys.push("append");
                }
                "tabs.scroll" => optional_keys.extend(["deltaX", "deltaY", "snapshotId", "nodeId"]),
                _ => {}
            }
            exact_keys(data, &required_keys, &optional_keys, "data")?;
            validate_lease_ref(data)?;
            if field(data, "expectedOrigin").is_some() {
                validate_origin(required_string(data, "expectedOrigin", 2048)?)?;
            }
            match request.method.as_str() {
                "tabs.click" => {
                    required_string(data, "snapshotId", 1024)?;
                    required_string(data, "nodeId", 1024)?;
                }
                "tabs.type" => {
                    required_string(data, "snapshotId", 1024)?;
                    required_string(data, "nodeId", 1024)?;
                    let text = required(data, "text")?
                        .as_str()
                        .ok_or_else(|| HostError::invalid("text must be a string"))?;
                    if text.is_empty() || text.len() > 20_000 {
                        return Err(HostError::invalid("text length must be in 1..=20000"));
                    }
                    if let Some(append) = field(data, "append") {
                        if append.as_bool() != Some(false) {
                            return Err(HostError::invalid("append=true is not supported in P1"));
                        }
                    }
                }
                "tabs.scroll" => {
                    if field(data, "deltaX").is_none() && field(data, "deltaY").is_none() {
                        return Err(HostError::invalid("scroll requires deltaX or deltaY"));
                    }
                    for key in ["deltaX", "deltaY"] {
                        if field(data, key).is_some() {
                            validate_integer_range(data, key, -1_000_000, 1_000_000)?;
                        }
                    }
                }
                _ => {}
            }
            Ok(())
        }
        "tabs.screenshot" => {
            exact_keys(
                data,
                &["leaseId", "fence"],
                &["format", "browserId", "expectedOrigin", "snapshotId"],
                "data",
            )?;
            validate_lease_ref(data)?;
            if let Some(format) = field(data, "format") {
                if !matches!(format.as_str(), Some("png" | "jpeg" | "webp")) {
                    return Err(HostError::invalid("format must be png, jpeg, or webp"));
                }
            }
            if field(data, "expectedOrigin").is_some() {
                validate_origin(required_string(data, "expectedOrigin", 2048)?)?;
            }
            Ok(())
        }
        _ => Err(HostError::new("METHOD_NOT_FOUND", "Unknown method")),
    }
}

fn validate_lease_ref(data: &[(String, JsonValue)]) -> HostResult<()> {
    required_string(data, "leaseId", 1024)?;
    if required(data, "fence")?.as_u64().unwrap_or(0) == 0 {
        return Err(HostError::invalid("fence must be a positive integer"));
    }
    Ok(())
}

fn validate_integer_range(
    data: &[(String, JsonValue)],
    key: &str,
    minimum: i64,
    maximum: i64,
) -> HostResult<()> {
    let value = required(data, key)?
        .as_i64()
        .ok_or_else(|| HostError::invalid(format!("{key} must be an integer")))?;
    if value < minimum || value > maximum {
        return Err(HostError::invalid(format!("{key} is out of range")));
    }
    Ok(())
}

fn validate_policy_grant_once(
    request: &Request,
    value: &JsonValue,
    state: &Arc<Mutex<DaemonState>>,
) -> HostResult<()> {
    let grant = object(value, "policy.grantOnce.grant")?;
    exact_keys(
        grant,
        &[
            "approvalRequestId",
            "sessionId",
            "callId",
            "tabKey",
            "origin",
            "capabilities",
            "actionHash",
            "nonce",
            "createdAt",
            "expiresAt",
            "singleUse",
            "policyVersion",
        ],
        &["leaseId"],
        "grant",
    )?;
    required_string(grant, "approvalRequestId", 1024)?;
    let session_id = required_string(grant, "sessionId", 1024)?;
    let call_id = required_string(grant, "callId", 1024)?;
    required_string(grant, "tabKey", 1024)?;
    if request.session_id.as_deref() != Some(session_id.as_str())
        || request.call_id.as_deref() != Some(call_id.as_str())
    {
        return Err(HostError::new(
            "APPROVAL_MISMATCH",
            "Approval grant identity does not match request",
        ));
    }
    if let Some(lease_id) = optional_string(grant, "leaseId", 1024)? {
        if lease_id.is_empty() {
            return Err(HostError::invalid("grant.leaseId must not be empty"));
        }
    }
    validate_origin(required_string(grant, "origin", 2048)?)?;
    let capabilities = required(grant, "capabilities")?
        .as_array()
        .ok_or_else(|| HostError::invalid("grant.capabilities must be an array"))?;
    if capabilities.is_empty() {
        return Err(HostError::invalid("grant.capabilities must not be empty"));
    }
    let mut seen = HashSet::new();
    for capability in capabilities {
        let Some(capability) = capability.as_str() else {
            return Err(HostError::invalid("grant capability must be a string"));
        };
        if !matches!(capability, "read" | "interact" | "navigate" | "screenshot") {
            return Err(HostError::new(
                "CAPABILITY_DENIED",
                "Grant capability is disabled in P1",
            ));
        }
        if !seen.insert(capability) {
            return Err(HostError::invalid("Duplicate grant capability"));
        }
    }
    let action_hash = required_string(grant, "actionHash", 71)?;
    if !action_hash.starts_with("sha256:")
        || action_hash.len() != 71
        || !action_hash[7..]
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return Err(HostError::invalid(
            "grant.actionHash must be sha256:<64 lowercase hex>",
        ));
    }
    let nonce = required_string(grant, "nonce", 43)?;
    if nonce.len() != 43
        || !nonce
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
        || crate::crypto::base64url_decode(&nonce).map(|bytes| bytes.len()) != Ok(32)
    {
        return Err(HostError::invalid(
            "grant.nonce must encode 32 random bytes as unpadded base64url",
        ));
    }
    if required(grant, "singleUse")?.as_bool() != Some(true) {
        return Err(HostError::invalid("grant.singleUse must be true"));
    }
    if required(grant, "policyVersion")?.as_u64() != Some(current_policy_version(state)?) {
        return Err(HostError::new(
            "POLICY_VERSION_MISMATCH",
            "Approval grant policyVersion is not current",
        ));
    }
    let created_at = required(grant, "createdAt")?.as_i64().unwrap_or(0);
    let expires_at = required(grant, "expiresAt")?.as_i64().unwrap_or(0);
    if created_at <= 0
        || expires_at <= created_at
        || expires_at - created_at > 60_000
        || expires_at <= now_ms()
    {
        return Err(HostError::new(
            "APPROVAL_EXPIRED",
            "Approval grant lifetime is invalid or expired",
        ));
    }
    Ok(())
}

fn origin_from_url(url: &str) -> HostResult<String> {
    let rest = url
        .split_once("://")
        .map(|(_, rest)| rest)
        .ok_or_else(|| HostError::new("ORIGIN_DENIED", "Invalid navigation URL"))?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return Err(HostError::new(
            "ORIGIN_DENIED",
            "Invalid navigation URL authority",
        ));
    }
    let scheme = url.split_once("://").unwrap().0;
    normalize_origin(&format!("{scheme}://{authority}"))
}

fn validate_origin(origin: String) -> HostResult<()> {
    let normalized = normalize_origin(&origin)?;
    if normalized != origin {
        return Err(HostError::new(
            "ORIGIN_DENIED",
            "expectedOrigin must be a normalized exact origin",
        ));
    }
    Ok(())
}

fn normalize_origin(input: &str) -> HostResult<String> {
    let (scheme, rest) = input
        .split_once("://")
        .ok_or_else(|| HostError::new("ORIGIN_DENIED", "Invalid origin"))?;
    if scheme != "http" && scheme != "https" {
        return Err(HostError::new(
            "ORIGIN_DENIED",
            "Only HTTP(S) origins are allowed",
        ));
    }
    if rest.is_empty()
        || rest.contains('/')
        || rest.contains('?')
        || rest.contains('#')
        || rest.contains('@')
        || rest
            .chars()
            .any(|character| character.is_whitespace() || character.is_control())
    {
        return Err(HostError::new(
            "ORIGIN_DENIED",
            "Origin must not contain path, query, fragment, or credentials",
        ));
    }
    let (host, port) = if rest.starts_with('[') {
        let close = rest
            .find(']')
            .ok_or_else(|| HostError::new("ORIGIN_DENIED", "Invalid IPv6 origin"))?;
        let host = &rest[..=close];
        let remainder = &rest[close + 1..];
        let port = if remainder.is_empty() {
            None
        } else {
            let port = remainder
                .strip_prefix(':')
                .ok_or_else(|| HostError::new("ORIGIN_DENIED", "Invalid IPv6 origin port"))?
                .parse::<u16>()
                .map_err(|_| HostError::new("ORIGIN_DENIED", "Invalid origin port"))?;
            if port == 0 {
                return Err(HostError::new("ORIGIN_DENIED", "Invalid origin port"));
            }
            Some(port)
        };
        (host, port)
    } else {
        match rest.rsplit_once(':') {
            Some((host, port)) => {
                let port = port
                    .parse::<u16>()
                    .map_err(|_| HostError::new("ORIGIN_DENIED", "Invalid origin port"))?;
                if port == 0 {
                    return Err(HostError::new("ORIGIN_DENIED", "Invalid origin port"));
                }
                (host, Some(port))
            }
            None => (rest, None),
        }
    };
    if host.is_empty() || (!host.starts_with('[') && host.contains(':')) {
        return Err(HostError::new("ORIGIN_DENIED", "Invalid origin host"));
    }
    let host = host.to_ascii_lowercase();
    let default_port = if scheme == "https" { 443 } else { 80 };
    match port {
        Some(port) if port != default_port => Ok(format!("{scheme}://{host}:{port}")),
        _ => Ok(format!("{scheme}://{host}")),
    }
}

fn validate_navigation_url(url: String) -> HostResult<()> {
    if !(url.starts_with("https://") || url.starts_with("http://"))
        || url.contains('\r')
        || url.contains('\n')
    {
        return Err(HostError::new(
            "ORIGIN_DENIED",
            "Navigation URL must be HTTP(S)",
        ));
    }
    Ok(())
}

fn validate_approval(request: &Request, state: &Arc<Mutex<DaemonState>>) -> HostResult<()> {
    if request.method != "tabs.claim" {
        return Ok(());
    }
    let Some(grant_value) = request.data.get("approvalGrant") else {
        return Ok(());
    };
    if grant_value.is_null() {
        return Ok(());
    }
    let grant = object(grant_value, "approvalGrant")?;
    exact_keys(
        grant,
        &[
            "approvalRequestId",
            "sessionId",
            "callId",
            "tabKey",
            "origin",
            "capabilities",
            "actionHash",
            "nonce",
            "createdAt",
            "expiresAt",
            "singleUse",
            "policyVersion",
        ],
        &["leaseId"],
        "approvalGrant",
    )?;
    let data = object(&request.data, "data")?;
    let approval_request_id = required_string(grant, "approvalRequestId", 1024)?;
    let session_id = required_string(grant, "sessionId", 1024)?;
    let call_id = required_string(grant, "callId", 1024)?;
    let tab_key = required_string(grant, "tabKey", 1024)?;
    if field(grant, "leaseId").is_some() {
        return Err(HostError::new(
            "APPROVAL_MISMATCH",
            "Claim-stage approval must not bind a leaseId",
        ));
    }
    if required(grant, "policyVersion")?.as_u64() != Some(current_policy_version(state)?) {
        return Err(HostError::new(
            "POLICY_VERSION_MISMATCH",
            "Approval policyVersion is not current",
        ));
    }
    let created_at = required(grant, "createdAt")?
        .as_i64()
        .ok_or_else(|| HostError::invalid("approvalGrant.createdAt must be an integer"))?;
    let origin = required_string(grant, "origin", 2048)?;
    validate_origin(origin.clone())?;
    if request.session_id.as_deref() != Some(session_id.as_str())
        || request.call_id.as_deref() != Some(call_id.as_str())
        || required_string(data, "tabKey", 512)? != tab_key
        || required_string(data, "expectedOrigin", 2048)? != origin
    {
        return Err(HostError::new(
            "APPROVAL_MISMATCH",
            "Approval grant identity does not match request",
        ));
    }
    if required(grant, "singleUse")?.as_bool() != Some(true) {
        return Err(HostError::new(
            "APPROVAL_MISMATCH",
            "Approval grant must be single-use",
        ));
    }
    let expires_at = required(grant, "expiresAt")?
        .as_i64()
        .ok_or_else(|| HostError::invalid("approvalGrant.expiresAt must be an integer"))?;
    if created_at <= 0 || expires_at <= created_at || expires_at - created_at > 60_000 {
        return Err(HostError::new(
            "APPROVAL_EXPIRED",
            "Approval grant TTL is invalid",
        ));
    }
    if expires_at <= now_ms() {
        return Err(HostError::new(
            "APPROVAL_EXPIRED",
            "Approval grant has expired",
        ));
    }
    let nonce = required_string(grant, "nonce", 43)?;
    if nonce.len() != 43
        || !nonce
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
        || crate::crypto::base64url_decode(&nonce).map(|bytes| bytes.len()) != Ok(32)
    {
        return Err(HostError::new(
            "APPROVAL_MISMATCH",
            "Approval nonce must encode 32 random bytes as unpadded base64url",
        ));
    }
    let capabilities = required(grant, "capabilities")?
        .as_array()
        .ok_or_else(|| HostError::invalid("approvalGrant.capabilities must be an array"))?;
    let requested = required(data, "requestedCapabilities")?.as_array().unwrap();
    if capabilities.len() != requested.len()
        || !capabilities
            .iter()
            .all(|capability| requested.contains(capability))
    {
        return Err(HostError::new(
            "APPROVAL_MISMATCH",
            "Approval capabilities do not match request",
        ));
    }
    let mut data_without_grant = data.to_vec();
    data_without_grant.retain(|(key, _)| key != "approvalGrant");
    let expected_hash = action_hash(&request.method, &JsonValue::Object(data_without_grant));
    let actual_hash = required_string(grant, "actionHash", 71)?;
    if !actual_hash.starts_with("sha256:")
        || !constant_time_eq(expected_hash.as_bytes(), actual_hash.as_bytes())
    {
        return Err(HostError::new(
            "APPROVAL_MISMATCH",
            "Approval action hash mismatch",
        ));
    }
    let mut guard = state.lock().unwrap();
    if guard.consumed_approvals.contains(&approval_request_id)
        || guard.consumed_approval_nonces.contains(&nonce)
    {
        return Err(HostError::new(
            "APPROVAL_REPLAYED",
            "Approval grant was already consumed",
        ));
    }
    guard.consumed_approvals.insert(approval_request_id.clone());
    guard.consumed_approval_nonces.insert(nonce.clone());
    let journal = JsonValue::object(vec![
        ("version".into(), JsonValue::from(1u64)),
        (
            "approvalRequestIds".into(),
            JsonValue::array(
                guard
                    .consumed_approvals
                    .iter()
                    .cloned()
                    .map(JsonValue::from)
                    .collect::<Vec<_>>(),
            ),
        ),
        (
            "nonces".into(),
            JsonValue::array(
                guard
                    .consumed_approval_nonces
                    .iter()
                    .cloned()
                    .map(JsonValue::from)
                    .collect::<Vec<_>>(),
            ),
        ),
    ]);
    if let Err(error) = atomic_write_private(&guard.approval_journal_path, &journal) {
        guard.consumed_approvals.remove(&approval_request_id);
        guard.consumed_approval_nonces.remove(&nonce);
        return Err(HostError::new(
            "APPROVAL_UNAVAILABLE",
            format!("Failed to persist approval replay guard: {}", error.message),
        ));
    }
    Ok(())
}

fn handle_asset_request(
    request: &Request,
    _connection_id: &str,
    assets: &AssetSpool,
) -> HostResult<JsonValue> {
    let data = object(&request.data, "data")?;
    match request.method.as_str() {
        "assets.read" => {
            exact_keys(data, &["assetId"], &["leaseId", "fence"], "data")?;
            let asset_id = required_string(data, "assetId", 64)?;
            let (asset, bytes) = assets.read(&asset_id)?;
            if let Some(lease_id) = optional_string(data, "leaseId", 128)? {
                if asset.get("leaseId").and_then(JsonValue::as_str) != Some(lease_id.as_str()) {
                    return Err(HostError::new("LEASE_NOT_FOUND", "Asset lease mismatch"));
                }
            }
            if let Some(fence) = field(data, "fence") {
                if fence.as_u64().is_none() {
                    return Err(HostError::invalid("fence must be an integer"));
                }
            }
            let encoded = crate::assets::encode_base64(&bytes);
            if encoded.len() > 6 * 1024 * 1024 {
                return Err(HostError::new(
                    "ASSET_TOO_LARGE",
                    "Use assets.readChunk for large assets",
                ));
            }
            Ok(JsonValue::object(vec![
                ("asset".into(), asset),
                ("dataBase64".into(), JsonValue::from(encoded)),
            ]))
        }
        "assets.readChunk" => {
            exact_keys(data, &["assetId", "offset", "length"], &[], "data")?;
            let asset_id = required_string(data, "assetId", 64)?;
            let offset = usize::try_from(
                required(data, "offset")?
                    .as_u64()
                    .ok_or_else(|| HostError::invalid("offset must be an integer"))?,
            )
            .map_err(|_| HostError::invalid("offset is out of range"))?;
            let length = usize::try_from(
                required(data, "length")?
                    .as_u64()
                    .ok_or_else(|| HostError::invalid("length must be an integer"))?,
            )
            .map_err(|_| HostError::invalid("length is out of range"))?;
            let (asset, bytes, eof) = assets.read_chunk(&asset_id, offset, length)?;
            Ok(JsonValue::object(vec![
                ("asset".into(), asset),
                ("offset".into(), JsonValue::from(offset as u64)),
                (
                    "dataBase64".into(),
                    JsonValue::from(crate::assets::encode_base64(&bytes)),
                ),
                ("eof".into(), JsonValue::from(eof)),
            ]))
        }
        "assets.delete" => {
            exact_keys(data, &["assetId"], &[], "data")?;
            let asset_id = required_string(data, "assetId", 64)?;
            assets.delete(&asset_id)?;
            Ok(JsonValue::object([(
                "deleted".into(),
                JsonValue::Bool(true),
            )]))
        }
        _ => Err(HostError::new("METHOD_NOT_FOUND", "Unknown asset method")),
    }
}

fn process_chromium_asset_request(
    request: &Request,
    connection_id: &str,
    assets: &AssetSpool,
) -> HostResult<JsonValue> {
    let data = object(&request.data, "data")?;
    let owner = AssetOwner {
        connection_id: connection_id.to_owned(),
        session_id: request.session_id.clone(),
    };
    match request.method.as_str() {
        "assets.begin" => {
            exact_keys(
                data,
                &["name", "mime", "bytes"],
                &["sha256", "origin", "leaseId"],
                "data",
            )?;
            let name = required_string(data, "name", 128)?;
            let mime = required_string(data, "mime", 128)?;
            let bytes = usize::try_from(
                required(data, "bytes")?
                    .as_u64()
                    .ok_or_else(|| HostError::invalid("bytes must be an integer"))?,
            )
            .map_err(|_| HostError::invalid("bytes is out of range"))?;
            let digest = optional_string(data, "sha256", 64)?;
            let asset_id = assets.begin(
                owner,
                &name,
                &mime,
                bytes,
                digest.as_deref(),
                field(data, "origin").and_then(JsonValue::as_str),
                field(data, "leaseId").and_then(JsonValue::as_str),
            )?;
            Ok(JsonValue::object([(
                "assetId".into(),
                JsonValue::from(asset_id),
            )]))
        }
        "assets.chunk" => {
            exact_keys(data, &["assetId", "offset", "dataBase64"], &[], "data")?;
            let asset_id = required_string(data, "assetId", 64)?;
            let offset = usize::try_from(
                required(data, "offset")?
                    .as_u64()
                    .ok_or_else(|| HostError::invalid("offset must be an integer"))?,
            )
            .map_err(|_| HostError::invalid("offset is out of range"))?;
            let encoded = required_string(data, "dataBase64", 2 * 1024 * 1024)?;
            let bytes = crate::crypto::base64_decode(&encoded)?;
            assets.append(&asset_id, offset, &bytes, &owner)?;
            Ok(JsonValue::object([(
                "accepted".into(),
                JsonValue::from(bytes.len() as u64),
            )]))
        }
        "assets.finish" => {
            exact_keys(data, &["assetId"], &[], "data")?;
            let asset_id = required_string(data, "assetId", 64)?;
            let asset = assets.finish(&asset_id, &owner)?;
            Ok(JsonValue::object([("asset".into(), asset)]))
        }
        _ => Err(HostError::new("METHOD_NOT_FOUND", "Unknown asset method")),
    }
}

fn validate_socket_path(path: &Path) -> HostResult<()> {
    #[cfg(target_os = "macos")]
    {
        if path.as_os_str().as_bytes().len() >= 104 {
            return Err(HostError::invalid(
                "Unix socket path exceeds macOS sun_path limit",
            ));
        }
    }
    Ok(())
}

fn prepare_socket_path(path: &Path) -> HostResult<()> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            if !metadata.file_type().is_socket() {
                return Err(HostError::internal("Refusing to replace a non-socket path"));
            }
            if metadata.uid() != current_uid() {
                return Err(HostError::auth(
                    "Existing socket is not owned by the current user",
                ));
            }
            match UnixStream::connect(path) {
                Ok(_) => Err(HostError::internal(
                    "A native host is already listening on this socket",
                )),
                Err(error) => {
                    fs::remove_file(path).map_err(|remove_error| {
                        HostError::internal(format!(
                            "Failed to remove stale socket: {remove_error}"
                        ))
                    })?;
                    let _ = error;
                    Ok(())
                }
            }
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(HostError::internal(format!(
            "Failed to inspect socket path: {error}"
        ))),
    }
}

fn load_approval_journal(path: &Path) -> HostResult<(HashSet<String>, HashSet<String>)> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            if !metadata.file_type().is_file()
                || metadata.nlink() != 1
                || metadata.mode() & 0o777 != 0o600
            {
                return Err(HostError::auth(
                    "Approval journal must be a private regular file",
                ));
            }
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return Ok((HashSet::new(), HashSet::new()));
        }
        Err(error) => {
            return Err(HostError::internal(format!(
                "Failed to inspect approval journal: {error}"
            )))
        }
    }
    let bytes = fs::read(path).map_err(|error| {
        HostError::internal(format!("Failed to read approval journal: {error}"))
    })?;
    let value = json::parse(&bytes)?;
    if value.get("version").and_then(JsonValue::as_u64) != Some(1) {
        return Err(HostError::auth("Unsupported approval journal version"));
    }
    let ids = value
        .get("approvalRequestIds")
        .and_then(JsonValue::as_array)
        .ok_or_else(|| HostError::auth("Approval journal IDs are invalid"))?;
    let nonces = value
        .get("nonces")
        .and_then(JsonValue::as_array)
        .ok_or_else(|| HostError::auth("Approval journal nonces are invalid"))?;
    let ids = ids
        .iter()
        .map(|value| {
            value
                .as_str()
                .map(str::to_owned)
                .ok_or_else(|| HostError::auth("Approval journal ID is invalid"))
        })
        .collect::<HostResult<HashSet<_>>>()?;
    let nonces = nonces
        .iter()
        .map(|value| {
            value
                .as_str()
                .map(str::to_owned)
                .ok_or_else(|| HostError::auth("Approval journal nonce is invalid"))
        })
        .collect::<HostResult<HashSet<_>>>()?;
    Ok((ids, nonces))
}

fn atomic_write_private(path: &Path, value: &JsonValue) -> HostResult<()> {
    let parent = path
        .parent()
        .ok_or_else(|| HostError::internal("Capability path has no parent"))?;
    let temporary = parent.join(format!(
        ".{}.tmp-{}",
        path.file_name().unwrap_or_default().to_string_lossy(),
        random_hex(6)?
    ));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&temporary)
        .map_err(|error| {
            HostError::internal(format!("Failed to create capability temp file: {error}"))
        })?;
    file.write_all(value.to_string().as_bytes())
        .map_err(|error| {
            HostError::internal(format!("Failed to write capability file: {error}"))
        })?;
    file.sync_all()
        .map_err(|error| HostError::internal(format!("Failed to sync capability file: {error}")))?;
    fs::rename(&temporary, path).map_err(|error| {
        HostError::internal(format!("Failed to publish capability file: {error}"))
    })?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))
        .map_err(|error| HostError::internal(format!("Failed to protect capability file: {error}")))
}

fn validate_little_endian() -> HostResult<()> {
    if cfg!(target_endian = "little") {
        Ok(())
    } else {
        Err(HostError::internal(
            "Native messaging requires a little-endian platform",
        ))
    }
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_exact_origins_including_ipv6() {
        assert_eq!(
            normalize_origin("https://EXAMPLE.com:443").unwrap(),
            "https://example.com"
        );
        assert_eq!(
            normalize_origin("https://[::1]:443").unwrap(),
            "https://[::1]"
        );
        assert_eq!(
            normalize_origin("http://[::1]:8080").unwrap(),
            "http://[::1]:8080"
        );
        assert!(normalize_origin("https://example.com/path").is_err());
        assert!(normalize_origin("https://user@example.com").is_err());
        assert!(normalize_origin("file:///tmp/x").is_err());
    }

    #[test]
    fn assets_finish_wraps_asset_ref() {
        let dir = std::env::temp_dir().join(format!("dsh-finish-{}", random_hex(6).unwrap()));
        let spool = AssetSpool::new(&dir).unwrap();
        let owner = AssetOwner {
            connection_id: "conn-test".into(),
            session_id: None,
        };
        let bytes = b"\x89PNG\r\n\x1a\nfinish-test";
        let asset_id = spool
            .begin(
                owner.clone(),
                "shot.png",
                "image/png",
                bytes.len(),
                None,
                None,
                None,
            )
            .unwrap();
        spool.append(&asset_id, 0, bytes, &owner).unwrap();
        let request = Request {
            id: "finish-1".into(),
            method: "assets.finish".into(),
            connection_id: "conn-test".into(),
            session_id: None,
            turn_id: None,
            call_id: None,
            deadline_ms: None,
            data: JsonValue::object([("assetId".into(), JsonValue::from(asset_id.clone()))]),
        };
        let response = process_chromium_asset_request(&request, "conn-test", &spool).unwrap();
        assert_eq!(
            response
                .get("asset")
                .and_then(|asset| asset.get("assetId"))
                .and_then(JsonValue::as_str),
            Some(asset_id.as_str())
        );
        assert!(response.get("assetId").is_none());
        fs::remove_dir_all(dir).unwrap();
    }
}
