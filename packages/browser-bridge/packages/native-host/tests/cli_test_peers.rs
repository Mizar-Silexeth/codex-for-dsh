use dsh_browser_native_host::client::read_capability_file;
use dsh_browser_native_host::crypto::{hex_encode, random_token, sha256};
use dsh_browser_native_host::framing::{read_frame, write_frame, PROTOCOL_VERSION};
use dsh_browser_native_host::json::JsonValue;
use dsh_browser_native_host::protocol::Response;
use std::fs;
use std::io::Read;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{mpsc, Mutex};
use std::thread;
use std::time::Duration;

static BROWSER_TEST_LOCK: Mutex<()> = Mutex::new(());

struct CliDaemon {
    child: Child,
    dir: PathBuf,
}

impl CliDaemon {
    fn start(flag: bool, env_bypass: bool) -> Self {
        Self::start_with_options(flag, env_bypass, None, None)
    }

    fn start_with_options(
        flag: bool,
        env_bypass: bool,
        native_client_path: Option<&Path>,
        native_client_sha256: Option<&str>,
    ) -> Self {
        let dir = std::env::temp_dir().join(format!("dsh-cli-{}", random_token(6).unwrap()));
        fs::create_dir_all(&dir).unwrap();
        let mut command = Command::new(env!("CARGO_BIN_EXE_dsh-browser-host"));
        command
            .arg("daemon")
            .arg("--runtime-dir")
            .arg(&dir)
            .env_remove("DSH_BROWSER_ALLOW_UNVERIFIED_TEST_PEERS")
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        if let Some(path) = native_client_path {
            command.arg("--native-client-path").arg(path);
        }
        if let Some(digest) = native_client_sha256 {
            command.arg("--native-client-sha256").arg(digest);
        }
        if flag {
            command.arg("--allow-unverified-test-peers");
        }
        if env_bypass {
            command.env("DSH_BROWSER_ALLOW_UNVERIFIED_TEST_PEERS", "1");
        }
        let child = command.spawn().unwrap();
        let mut instance = Self { child, dir };
        instance.wait_ready();
        instance
    }

    fn wait_ready(&mut self) {
        for _ in 0..200 {
            if self.dir.join("daemon.json").exists() && self.dir.join("host.sock").exists() {
                return;
            }
            if let Some(status) = self.child.try_wait().unwrap() {
                panic!("native host exited before ready: {status}");
            }
            thread::sleep(Duration::from_millis(10));
        }
        panic!("native host did not become ready");
    }

    fn handshake(&self) -> Response {
        let capability = read_capability_file(&self.dir).unwrap();
        let mut stream = UnixStream::connect(&capability.socket_path).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(4)))
            .unwrap();
        stream
            .set_write_timeout(Some(Duration::from_secs(4)))
            .unwrap();
        write_frame(
            &mut stream,
            &chromium_hello(Some(&capability.chromium_capability_token)),
        )
        .unwrap();
        Response::parse(&read_frame(&mut stream).unwrap().unwrap()).unwrap()
    }
}

impl Drop for CliDaemon {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = fs::remove_dir_all(&self.dir);
    }
}

struct BrowserClient {
    child: Child,
    dir: PathBuf,
}

impl BrowserClient {
    fn start(daemon: &CliDaemon, client: &Path) -> Self {
        let dir = std::env::temp_dir().join(format!("dsh-browser-{}", random_token(6).unwrap()));
        fs::create_dir_all(&dir).unwrap();
        let browser = dir.join("Google Chrome");
        fs::copy("/bin/bash", &browser).unwrap();
        fs::set_permissions(&browser, fs::Permissions::from_mode(0o700)).unwrap();
        #[cfg(target_os = "macos")]
        {
            let mut last_error = String::new();
            for attempt in 0..3 {
                let output = Command::new("/usr/bin/codesign")
                    .arg("--force")
                    .arg("--sign")
                    .arg("-")
                    .arg(&browser)
                    .output()
                    .unwrap();
                if output.status.success() {
                    last_error.clear();
                    break;
                }
                last_error = String::from_utf8_lossy(&output.stderr).into_owned();
                if attempt < 2 {
                    thread::sleep(Duration::from_millis(50));
                }
            }
            assert!(
                last_error.is_empty(),
                "failed to ad-hoc sign fake browser: {last_error}"
            );
        }
        let script = r#""$1" --runtime-dir "$2" --extension-id "abcdefghijklmnopabcdefghijklmnop"
status=$?
exit $status"#;
        let child = Command::new(&browser)
            .arg("-c")
            .arg(script)
            .arg("fake-browser")
            .arg(client)
            .arg(&daemon.dir)
            .env_remove("DSH_BROWSER_ALLOW_UNVERIFIED_TEST_PEERS")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        Self { child, dir }
    }

    fn handshake(&mut self) -> Result<Response, String> {
        let mut stdin = self.child.stdin.take().unwrap();
        write_frame(&mut stdin, &chromium_hello(None)).unwrap();
        let mut stdout = self.child.stdout.take().unwrap();
        let (sender, receiver) = mpsc::channel();
        thread::spawn(move || {
            let _ = sender.send(read_frame(&mut stdout));
        });
        let frame = receiver.recv_timeout(Duration::from_secs(5));
        drop(stdin);
        for _ in 0..200 {
            if self.child.try_wait().unwrap().is_some() {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
        if self.child.try_wait().unwrap().is_none() {
            let _ = self.child.kill();
        }
        let status = self.child.wait();
        let mut stderr = String::new();
        self.child
            .stderr
            .take()
            .unwrap()
            .read_to_string(&mut stderr)
            .unwrap();
        let frame = match frame {
            Ok(Ok(Some(frame))) => frame,
            other => {
                return Err(format!(
                    "native client did not return a hello response: {other:?}; status: {status:?}; stderr: {stderr}"
                ))
            }
        };
        Ok(Response::parse(&frame).unwrap())
    }
}

impl Drop for BrowserClient {
    fn drop(&mut self) {
        if self.child.try_wait().unwrap().is_none() {
            let _ = self.child.kill();
        }
        let _ = self.child.wait();
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn chromium_hello(capability: Option<&str>) -> JsonValue {
    let mut data = vec![
        ("role".into(), JsonValue::from("chromium")),
        (
            "clientNonce".into(),
            JsonValue::from(random_token(32).unwrap()),
        ),
        (
            "extensionId".into(),
            JsonValue::from("abcdefghijklmnopabcdefghijklmnop"),
        ),
        ("browser".into(), JsonValue::from("chrome")),
        ("browserBootId".into(), JsonValue::from("boot-cli")),
        (
            "extensionInstanceId".into(),
            JsonValue::from("instance-cli"),
        ),
        (
            "protocolVersions".into(),
            JsonValue::array([JsonValue::from(PROTOCOL_VERSION)]),
        ),
        ("clientVersion".into(), JsonValue::from("0.1.0")),
    ];
    if let Some(capability) = capability {
        data.push(("capabilityToken".into(), JsonValue::from(capability)));
    }
    JsonValue::object(vec![
        ("jsonrpc".into(), JsonValue::from("2.0")),
        ("id".into(), JsonValue::from("hello-cli")),
        ("method".into(), JsonValue::from("system.hello")),
        (
            "params".into(),
            JsonValue::object(vec![
                ("v".into(), JsonValue::from(PROTOCOL_VERSION)),
                ("connectionId".into(), JsonValue::from("pending")),
                ("data".into(), JsonValue::Object(data)),
            ]),
        ),
    ])
}

fn run_native_client(dir: &PathBuf, flag: bool, env_bypass: bool) -> std::process::Output {
    let mut command = Command::new(env!("CARGO_BIN_EXE_dsh-browser-native-client"));
    command
        .arg("--runtime-dir")
        .arg(dir)
        .arg("--extension-id")
        .arg("abcdefghijklmnopabcdefghijklmnop")
        .env_remove("DSH_BROWSER_ALLOW_UNVERIFIED_TEST_PEERS")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    if flag {
        command.arg("--allow-unverified-test-peers");
    }
    if env_bypass {
        command.env("DSH_BROWSER_ALLOW_UNVERIFIED_TEST_PEERS", "1");
    }
    command.output().unwrap()
}

fn run_native_client_hello(dir: &Path, client_bypass: bool) -> std::process::Output {
    let mut command = Command::new(env!("CARGO_BIN_EXE_dsh-browser-native-client"));
    command
        .arg("--runtime-dir")
        .arg(dir)
        .arg("--extension-id")
        .arg("abcdefghijklmnopabcdefghijklmnop")
        .env_remove("DSH_BROWSER_ALLOW_UNVERIFIED_TEST_PEERS")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if client_bypass {
        command.arg("--allow-unverified-test-peers");
    }
    let mut child = command.spawn().unwrap();
    let mut stdin = child.stdin.take().unwrap();
    write_frame(&mut stdin, &chromium_hello(None)).unwrap();
    drop(stdin);
    for _ in 0..500 {
        if child.try_wait().unwrap().is_some() {
            break;
        }
        thread::sleep(Duration::from_millis(10));
    }
    if child.try_wait().unwrap().is_none() {
        let _ = child.kill();
    }
    child.wait_with_output().unwrap()
}

#[test]
fn native_client_default_rejects_unverified_parent() {
    let dir = std::env::temp_dir().join(format!("dsh-client-{}", random_token(6).unwrap()));
    fs::create_dir_all(&dir).unwrap();
    let output = run_native_client(&dir, false, false);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(!output.status.success());
    assert!(stderr.contains("PEER_UNAUTHORIZED"), "{stderr}");
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn native_client_flag_skips_only_parent_check() {
    let dir = std::env::temp_dir().join(format!("dsh-client-{}", random_token(6).unwrap()));
    fs::create_dir_all(&dir).unwrap();
    let output = run_native_client(&dir, true, false);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(!output.status.success());
    assert!(stderr.contains("HOST_UNAVAILABLE"), "{stderr}");
    assert!(!stderr.contains("PEER_UNAUTHORIZED"), "{stderr}");
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn native_client_env_bypass_skips_only_parent_check() {
    let dir = std::env::temp_dir().join(format!("dsh-client-{}", random_token(6).unwrap()));
    fs::create_dir_all(&dir).unwrap();
    let output = run_native_client(&dir, false, true);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(!output.status.success());
    assert!(stderr.contains("HOST_UNAVAILABLE"), "{stderr}");
    assert!(!stderr.contains("PEER_UNAUTHORIZED"), "{stderr}");
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn native_client_bypass_keeps_capability_file_enforcement() {
    let dir = std::env::temp_dir().join(format!("dsh-client-{}", random_token(6).unwrap()));
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("daemon.json"), b"{}").unwrap();
    let output = run_native_client(&dir, true, false);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(!output.status.success());
    assert!(stderr.contains("AUTH_FAILED"), "{stderr}");
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn wrapper_exec_native_client_completes_chromium_hello() {
    let daemon = CliDaemon::start(true, false);
    let wrapper_dir = std::env::temp_dir().join(format!("dsh-wrap-{}", random_token(6).unwrap()));
    fs::create_dir_all(&wrapper_dir).unwrap();
    let wrapper = wrapper_dir.join("native-host-wrapper.sh");
    let client = env!("CARGO_BIN_EXE_dsh-browser-native-client");
    let script = format!(
        "#!/bin/sh\nexec \"{}\" --runtime-dir \"{}\" --allow-unverified-test-peers \"$@\"\n",
        client,
        daemon.dir.display(),
    );
    fs::write(&wrapper, script).unwrap();
    fs::set_permissions(&wrapper, fs::Permissions::from_mode(0o700)).unwrap();
    let mut child = Command::new(&wrapper)
        .arg("chrome-extension://abcdefghijklmnopabcdefghijklmnop/")
        .env_remove("DSH_BROWSER_ALLOW_UNVERIFIED_TEST_PEERS")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let hello = JsonValue::object(vec![
        ("jsonrpc".into(), JsonValue::from("2.0")),
        ("id".into(), JsonValue::from("hello-wrapper")),
        ("method".into(), JsonValue::from("system.hello")),
        (
            "params".into(),
            JsonValue::object(vec![
                ("v".into(), JsonValue::from(PROTOCOL_VERSION)),
                ("connectionId".into(), JsonValue::from("pending")),
                (
                    "data".into(),
                    JsonValue::object(vec![
                        ("role".into(), JsonValue::from("chromium")),
                        (
                            "clientNonce".into(),
                            JsonValue::from(random_token(32).unwrap()),
                        ),
                        (
                            "extensionId".into(),
                            JsonValue::from("abcdefghijklmnopabcdefghijklmnop"),
                        ),
                        ("browser".into(), JsonValue::from("chrome")),
                        ("browserBootId".into(), JsonValue::from("boot-wrapper")),
                        (
                            "extensionInstanceId".into(),
                            JsonValue::from("instance-wrapper"),
                        ),
                        (
                            "protocolVersions".into(),
                            JsonValue::array([JsonValue::from(PROTOCOL_VERSION)]),
                        ),
                        ("clientVersion".into(), JsonValue::from("0.1.0")),
                    ]),
                ),
            ]),
        ),
    ]);
    let mut stdin = child.stdin.take().unwrap();
    write_frame(&mut stdin, &hello).unwrap();
    let mut stdout = child.stdout.take().unwrap();
    let (sender, receiver) = mpsc::channel();
    thread::spawn(move || {
        let _ = sender.send(read_frame(&mut stdout));
    });
    let frame = receiver
        .recv_timeout(Duration::from_secs(5))
        .expect("wrapper client did not return a hello response")
        .unwrap()
        .unwrap();
    let response = Response::parse(&frame).unwrap();
    drop(stdin);
    let _ = child.kill();
    let _ = child.wait();
    assert!(
        response.error.is_none(),
        "wrapper hello failed: {:?}",
        response.error
    );
    assert!(response.result.is_some());
    let _ = fs::remove_dir_all(wrapper_dir);
}

#[test]
fn default_rejects_unverified_test_peer() {
    let daemon = CliDaemon::start(false, false);
    let response = daemon.handshake();
    assert_eq!(response.error.unwrap().code, "PEER_UNAUTHORIZED");
}

#[test]
fn explicit_flag_allows_unverified_test_peer() {
    let daemon = CliDaemon::start(true, false);
    let response = daemon.handshake();
    assert!(
        response.error.is_none(),
        "flag handshake failed: {:?}",
        response.error
    );
    assert!(response.result.is_some());
}

#[test]
fn environment_bypass_allows_unverified_test_peer() {
    let daemon = CliDaemon::start(false, true);
    let response = daemon.handshake();
    assert!(
        response.error.is_none(),
        "env handshake failed: {:?}",
        response.error
    );
    assert!(response.result.is_some());
}

#[test]
fn default_native_client_path_authorizes_real_client() {
    let _guard = BROWSER_TEST_LOCK.lock().unwrap();
    let daemon = CliDaemon::start(false, false);
    let mut client = BrowserClient::start(
        &daemon,
        Path::new(env!("CARGO_BIN_EXE_dsh-browser-native-client")),
    );
    let response = client.handshake().unwrap();
    assert!(
        response.error.is_none(),
        "default native client handshake failed: {:?}",
        response.error
    );
    assert!(response.result.is_some());
}

#[test]
fn default_native_client_path_rejects_different_client_binary() {
    let _guard = BROWSER_TEST_LOCK.lock().unwrap();
    let daemon = CliDaemon::start(false, false);
    let copy_dir = std::env::temp_dir().join(format!("dsh-copy-{}", random_token(6).unwrap()));
    fs::create_dir_all(&copy_dir).unwrap();
    let copied_client = copy_dir.join("dsh-browser-native-client");
    fs::copy(
        env!("CARGO_BIN_EXE_dsh-browser-native-client"),
        &copied_client,
    )
    .unwrap();
    fs::set_permissions(&copied_client, fs::Permissions::from_mode(0o700)).unwrap();
    let mut client = BrowserClient::start(&daemon, &copied_client);
    let error = client.handshake().unwrap_err();
    assert!(error.contains("PEER_UNAUTHORIZED"), "{error}");
    let _ = fs::remove_dir_all(copy_dir);
}

#[test]
fn daemon_browser_allowlist_still_rejects_non_browser_parent() {
    let daemon = CliDaemon::start(false, false);
    let output = run_native_client_hello(&daemon.dir, true);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(!output.status.success());
    assert!(
        stderr.contains("Chromium parent is not an allowed browser process"),
        "{stderr}"
    );
}

#[test]
fn explicit_native_client_path_authorizes_selected_client() {
    let _guard = BROWSER_TEST_LOCK.lock().unwrap();
    let copy_dir = std::env::temp_dir().join(format!("dsh-copy-{}", random_token(6).unwrap()));
    fs::create_dir_all(&copy_dir).unwrap();
    let copied_client = copy_dir.join("dsh-browser-native-client");
    fs::copy(
        env!("CARGO_BIN_EXE_dsh-browser-native-client"),
        &copied_client,
    )
    .unwrap();
    fs::set_permissions(&copied_client, fs::Permissions::from_mode(0o700)).unwrap();
    let daemon = CliDaemon::start_with_options(false, false, Some(&copied_client), None);
    let mut client = BrowserClient::start(&daemon, &copied_client);
    let response = client.handshake().unwrap();
    assert!(
        response.error.is_none(),
        "explicit native client handshake failed: {:?}",
        response.error
    );
    assert!(response.result.is_some());
    let _ = fs::remove_dir_all(copy_dir);
}

#[test]
fn native_client_sha256_pin_authorizes_matching_client() {
    let _guard = BROWSER_TEST_LOCK.lock().unwrap();
    let client_path = Path::new(env!("CARGO_BIN_EXE_dsh-browser-native-client"));
    let digest = hex_encode(&sha256(&fs::read(client_path).unwrap()));
    let daemon = CliDaemon::start_with_options(false, false, Some(client_path), Some(&digest));
    let mut client = BrowserClient::start(&daemon, client_path);
    let response = client.handshake().unwrap();
    assert!(
        response.error.is_none(),
        "pinned native client handshake failed: {:?}",
        response.error
    );
    assert!(response.result.is_some());
}

#[test]
fn native_client_sha256_pin_rejects_mismatch_at_startup() {
    let runtime_dir = std::env::temp_dir().join(format!("dsh-pin-{}", random_token(6).unwrap()));
    fs::create_dir_all(&runtime_dir).unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_dsh-browser-host"))
        .arg("daemon")
        .arg("--runtime-dir")
        .arg(&runtime_dir)
        .arg("--native-client-path")
        .arg(env!("CARGO_BIN_EXE_dsh-browser-native-client"))
        .arg("--native-client-sha256")
        .arg("00".repeat(32))
        .env_remove("DSH_BROWSER_ALLOW_UNVERIFIED_TEST_PEERS")
        .output()
        .unwrap();
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("SHA-256 pin"), "{stderr}");
    let _ = fs::remove_dir_all(runtime_dir);
}
