use dsh_browser_native_host::client::read_capability_file;
use dsh_browser_native_host::crypto::random_token;
use dsh_browser_native_host::daemon::{Daemon, DaemonConfig};
use dsh_browser_native_host::framing::{read_frame, write_frame, PROTOCOL_VERSION};
use dsh_browser_native_host::json::{self, JsonValue};
use dsh_browser_native_host::peer::current_pid;
use dsh_browser_native_host::protocol::{Notification, Request, Response};
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

struct TestDaemon {
    daemon: Arc<Daemon>,
    dir: PathBuf,
    worker: Option<thread::JoinHandle<()>>,
}

impl TestDaemon {
    fn start() -> Self {
        let dir = std::env::temp_dir().join(format!("dsh-nh-{}", random_token(6).unwrap()));
        fs::create_dir_all(&dir).unwrap();
        let daemon = Arc::new(
            Daemon::bind(DaemonConfig {
                runtime_dir: dir.clone(),
                expected_parent_pid: Some(current_pid()),
                allow_unverified_test_peers: true,
                ..DaemonConfig::default()
            })
            .unwrap(),
        );
        let worker_daemon = daemon.clone();
        let worker = thread::spawn(move || {
            let _ = worker_daemon.run();
        });
        Self {
            daemon,
            dir,
            worker: Some(worker),
        }
    }

    fn capability(&self) -> dsh_browser_native_host::client::CapabilityFile {
        read_capability_file(&self.dir).unwrap()
    }

    fn bootstrap_secret(&self) -> String {
        let value = json::parse(&fs::read(self.dir.join("daemon.json")).unwrap()).unwrap();
        value
            .get("bootstrapSecret")
            .unwrap()
            .as_str()
            .unwrap()
            .to_owned()
    }
}

impl Drop for TestDaemon {
    fn drop(&mut self) {
        self.daemon.shutdown();
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
        let _ = fs::remove_dir_all(&self.dir);
    }
}

struct FakeChromium {
    writer: Arc<Mutex<UnixStream>>,
    requests: mpsc::Receiver<Request>,
    version: Arc<AtomicU64>,
    connection_id: String,
    worker: Option<thread::JoinHandle<()>>,
}

impl FakeChromium {
    fn start(daemon: &TestDaemon) -> Self {
        let mut stream = connect(daemon);
        let capability = daemon.capability();
        let (connection_id, _) = authenticate(
            &mut stream,
            "chromium",
            &capability.chromium_capability_token,
        );
        let writer = Arc::new(Mutex::new(stream.try_clone().unwrap()));
        let (sender, requests) = mpsc::channel();
        let version = Arc::new(AtomicU64::new(1));
        let reader_version = version.clone();
        let reader_connection = connection_id.clone();
        let reader_writer = writer.clone();
        let worker = thread::spawn(move || {
            let mut reader = stream;
            while let Ok(Some(value)) = read_frame(&mut reader) {
                if value.get("method").is_some() {
                    if value.get("id").is_some() {
                        let request = Request::parse(&value).unwrap();
                        if request.method == "policy.get" {
                            let response = if request.deadline_ms.is_some() {
                                Response::failure(
                                    request.id,
                                    dsh_browser_native_host::protocol::ProtocolError {
                                        code: "CANCELLED".into(),
                                        message: "Request deadline has passed".into(),
                                        retryable: false,
                                        details: None,
                                    },
                                )
                            } else {
                                Response::success(
                                    request.id,
                                    JsonValue::object(vec![
                                        (
                                            "policyVersion".into(),
                                            JsonValue::from(reader_version.load(Ordering::SeqCst)),
                                        ),
                                        ("grants".into(), JsonValue::Array(Vec::new())),
                                    ]),
                                )
                            };
                            let _ = write_frame(&mut *reader_writer.lock().unwrap(), &response);
                            continue;
                        }
                        let _ = sender.send(request);
                    } else if let Ok(notification) = Notification::parse(&value) {
                        if notification.method == "system.ping" {
                            let pong = Notification {
                                method: "system.pong".into(),
                                connection_id: reader_connection.clone(),
                                data: JsonValue::Object(Vec::new()),
                            };
                            let _ = write_frame(
                                &mut *reader_writer.lock().unwrap(),
                                &pong.to_value(&reader_connection),
                            );
                        }
                    }
                }
            }
        });
        Self {
            writer,
            requests,
            version,
            connection_id,
            worker: Some(worker),
        }
    }

    fn next_request(&self) -> Request {
        self.requests.recv_timeout(Duration::from_secs(4)).unwrap()
    }

    fn respond(&self, id: impl Into<String>, data: JsonValue) {
        write_frame(
            &mut *self.writer.lock().unwrap(),
            &Response::success(id.into(), data),
        )
        .unwrap();
    }

    fn set_policy_version(&self, version: u64) {
        self.version.store(version, Ordering::SeqCst);
    }

    fn notify_policy_changed(&self, version: u64) {
        self.set_policy_version(version);
        let notification = Notification {
            method: "policy.changed".into(),
            connection_id: self.connection_id.clone(),
            data: JsonValue::object([("policyVersion".into(), JsonValue::from(version))]),
        };
        write_frame(
            &mut *self.writer.lock().unwrap(),
            &notification.to_value(&self.connection_id),
        )
        .unwrap();
    }
}

impl Drop for FakeChromium {
    fn drop(&mut self) {
        let _ = self
            .writer
            .lock()
            .unwrap()
            .shutdown(std::net::Shutdown::Both);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

fn connect(daemon: &TestDaemon) -> UnixStream {
    let stream = UnixStream::connect(daemon.daemon.socket_path()).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(4)))
        .unwrap();
    stream
        .set_write_timeout(Some(Duration::from_secs(4)))
        .unwrap();
    stream
}

fn hello_value(role: &str, token: &str) -> JsonValue {
    let mut data = vec![
        ("role".into(), JsonValue::from(role)),
        (
            "clientNonce".into(),
            JsonValue::from(random_token(32).unwrap()),
        ),
        (
            "protocolVersions".into(),
            JsonValue::array([JsonValue::from(PROTOCOL_VERSION)]),
        ),
        ("clientVersion".into(), JsonValue::from("0.1.0")),
    ];
    if role == "dsh" {
        data.push(("bootstrapSecret".into(), JsonValue::from(token)));
    } else {
        data.extend([
            ("capabilityToken".into(), JsonValue::from(token)),
            (
                "extensionId".into(),
                JsonValue::from("abcdefghijklmnopabcdefghijklmnop"),
            ),
            ("browser".into(), JsonValue::from("chrome")),
            ("browserBootId".into(), JsonValue::from("boot-test")),
            (
                "extensionInstanceId".into(),
                JsonValue::from("instance-test"),
            ),
        ]);
    }
    JsonValue::object(vec![
        ("jsonrpc".into(), JsonValue::from("2.0")),
        ("id".into(), JsonValue::from("hello-1")),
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

fn authenticate(stream: &mut UnixStream, role: &str, token: &str) -> (String, JsonValue) {
    write_frame(stream, &hello_value(role, token)).unwrap();
    let response = read_response(stream, None).unwrap();
    assert!(
        response.error.is_none(),
        "hello failed: {:?}",
        response.error
    );
    let data = response.result.unwrap();
    let connection_id = data
        .get("connectionId")
        .unwrap()
        .as_str()
        .unwrap()
        .to_owned();
    (connection_id, data)
}

fn read_response(stream: &mut UnixStream, connection_id: Option<&str>) -> Option<Response> {
    loop {
        let value = read_frame(stream).unwrap()?;
        if value.get("method").is_some() {
            let notification = Notification::parse(&value).unwrap();
            if notification.method == "system.ping" {
                if let Some(connection_id) = connection_id {
                    let pong = Notification {
                        method: "system.pong".into(),
                        connection_id: connection_id.to_owned(),
                        data: JsonValue::Object(Vec::new()),
                    };
                    write_frame(stream, &pong.to_value(connection_id)).unwrap();
                }
            }
            continue;
        }
        return Some(Response::parse(&value).unwrap());
    }
}

fn request_value(connection_id: &str, id: &str, method: &str, data: JsonValue) -> JsonValue {
    JsonValue::object(vec![
        ("jsonrpc".into(), JsonValue::from("2.0")),
        ("id".into(), JsonValue::from(id)),
        ("method".into(), JsonValue::from(method)),
        (
            "params".into(),
            JsonValue::object(vec![
                ("v".into(), JsonValue::from(PROTOCOL_VERSION)),
                ("connectionId".into(), JsonValue::from(connection_id)),
                ("sessionId".into(), JsonValue::from("session-test")),
                ("turnId".into(), JsonValue::from("turn-test")),
                ("callId".into(), JsonValue::from("call-test")),
                ("deadlineMs".into(), JsonValue::from(1000u64)),
                ("data".into(), data),
            ]),
        ),
    ])
}

fn lease_value(policy_version: u64) -> JsonValue {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    JsonValue::object(vec![
        ("leaseId".into(), JsonValue::from("lease-1")),
        ("tabKey".into(), JsonValue::from("tab-test")),
        ("browserId".into(), JsonValue::from("browser-test")),
        ("sessionId".into(), JsonValue::from("session-test")),
        ("owner".into(), JsonValue::from("dsh")),
        ("state".into(), JsonValue::from("attached")),
        ("fence".into(), JsonValue::from(1u64)),
        ("origin".into(), JsonValue::from("https://example.com")),
        (
            "capabilities".into(),
            JsonValue::array([JsonValue::from("read")]),
        ),
        ("policyVersion".into(), JsonValue::from(policy_version)),
        ("createdAt".into(), JsonValue::from(now)),
        ("expiresAt".into(), JsonValue::from(now + 60_000)),
        ("lastHeartbeatAt".into(), JsonValue::from(now)),
    ])
}

fn claim_lease(chromium: &FakeChromium, dsh: &mut UnixStream, dsh_id: &str, version: u64) {
    write_frame(
        dsh,
        &request_value(
            dsh_id,
            "claim-1",
            "tabs.claim",
            JsonValue::object(vec![
                ("browserId".into(), JsonValue::from("browser-test")),
                ("tabKey".into(), JsonValue::from("tab-test")),
                (
                    "expectedOrigin".into(),
                    JsonValue::from("https://example.com"),
                ),
                (
                    "requestedCapabilities".into(),
                    JsonValue::array([JsonValue::from("read")]),
                ),
            ]),
        ),
    )
    .unwrap();
    let forwarded = chromium.next_request();
    assert_eq!(forwarded.method, "tabs.claim");
    chromium.respond(
        forwarded.id,
        JsonValue::object([("lease".into(), lease_value(version))]),
    );
    let response = read_response(dsh, Some(dsh_id)).unwrap();
    assert!(
        response.error.is_none(),
        "claim failed: {:?}",
        response.error
    );
}

#[test]
fn socket_and_capability_are_owner_only() {
    let daemon = TestDaemon::start();
    let socket_mode = fs::metadata(daemon.daemon.socket_path())
        .unwrap()
        .permissions()
        .mode()
        & 0o777;
    let capability_mode = fs::metadata(daemon.daemon.capability_path())
        .unwrap()
        .permissions()
        .mode()
        & 0o777;
    let runtime_mode = fs::metadata(&daemon.dir).unwrap().permissions().mode() & 0o777;
    assert_eq!(socket_mode, 0o600);
    assert_eq!(capability_mode, 0o600);
    assert_eq!(runtime_mode, 0o700);
}

#[test]
fn rejects_wrong_capability_and_bootstrap_secret() {
    let daemon = TestDaemon::start();
    let mut stream = connect(&daemon);
    write_frame(&mut stream, &hello_value("chromium", "wrong-token")).unwrap();
    let response = read_response(&mut stream, None).unwrap();
    assert_eq!(response.error.unwrap().code, "AUTH_FAILED");

    let mut stream = connect(&daemon);
    write_frame(&mut stream, &hello_value("dsh", "wrong-secret")).unwrap();
    let response = read_response(&mut stream, None).unwrap();
    assert_eq!(response.error.unwrap().code, "AUTH_FAILED");
}

#[test]
fn forwards_act_and_redacts_credential_snapshot() {
    let daemon = TestDaemon::start();
    let chromium = FakeChromium::start(&daemon);
    let mut dsh = connect(&daemon);
    let (dsh_id, welcome) = authenticate(&mut dsh, "dsh", &daemon.bootstrap_secret());
    assert_eq!(welcome.get("policyVersion").unwrap().as_u64(), Some(1));
    claim_lease(&chromium, &mut dsh, &dsh_id, 1);

    write_frame(
        &mut dsh,
        &request_value(
            &dsh_id,
            "act-1",
            "tabs.act",
            JsonValue::object(vec![
                ("leaseId".into(), JsonValue::from("lease-1")),
                ("fence".into(), JsonValue::from(1u64)),
                ("snapshotId".into(), JsonValue::from("snapshot-1")),
                ("nodeId".into(), JsonValue::from("node-1")),
                ("action".into(), JsonValue::from("click")),
            ]),
        ),
    )
    .unwrap();
    let forwarded = chromium.next_request();
    assert_eq!(forwarded.method, "tabs.act");
    chromium.respond(
        forwarded.id,
        JsonValue::object([("ok".into(), JsonValue::Bool(true))]),
    );
    let response = read_response(&mut dsh, Some(&dsh_id)).unwrap();
    assert_eq!(response.result.unwrap().to_string(), "{\"ok\":true}");

    write_frame(
        &mut dsh,
        &request_value(
            &dsh_id,
            "snapshot-1",
            "tabs.snapshot",
            JsonValue::object(vec![
                ("leaseId".into(), JsonValue::from("lease-1")),
                ("fence".into(), JsonValue::from(1u64)),
            ]),
        ),
    )
    .unwrap();
    let forwarded = chromium.next_request();
    assert_eq!(
        forwarded.data.to_string(),
        "{\"leaseId\":\"lease-1\",\"fence\":1}"
    );
    let snapshot = JsonValue::object(vec![
        ("snapshotId".into(), JsonValue::from("snapshot-1")),
        ("leaseId".into(), JsonValue::from("lease-1")),
        ("fence".into(), JsonValue::from(1u64)),
        ("origin".into(), JsonValue::from("https://example.com")),
        (
            "nodes".into(),
            JsonValue::array([JsonValue::object(vec![
                ("nodeId".into(), JsonValue::from("node-secret")),
                ("role".into(), JsonValue::from("textbox")),
                ("name".into(), JsonValue::from("password")),
                ("value".into(), JsonValue::from("hunter2")),
                (
                    "attributes".into(),
                    JsonValue::object([("type".into(), JsonValue::from("password"))]),
                ),
                ("frameId".into(), JsonValue::from("frame-1")),
                ("credential".into(), JsonValue::Bool(true)),
            ])]),
        ),
    ]);
    chromium.respond(
        forwarded.id,
        JsonValue::object(vec![
            ("leaseId".into(), JsonValue::from("lease-1")),
            ("fence".into(), JsonValue::from(1u64)),
            ("snapshot".into(), snapshot),
        ]),
    );
    let response = read_response(&mut dsh, Some(&dsh_id)).unwrap();
    let text = response.result.unwrap().to_string();
    assert!(text.contains("[credential]"));
    assert!(!text.contains("hunter2"));
    assert!(!text.contains("attributes"));
}

#[test]
fn consumes_approval_once_and_rejects_replay() {
    let daemon = TestDaemon::start();
    let chromium = FakeChromium::start(&daemon);
    let mut dsh = connect(&daemon);
    let (dsh_id, _) = authenticate(&mut dsh, "dsh", &daemon.bootstrap_secret());
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    let claim_data = JsonValue::object(vec![
        ("browserId".into(), JsonValue::from("browser-test")),
        ("tabKey".into(), JsonValue::from("tab-test")),
        (
            "expectedOrigin".into(),
            JsonValue::from("https://example.com"),
        ),
        (
            "requestedCapabilities".into(),
            JsonValue::array([JsonValue::from("read")]),
        ),
    ]);
    let action_hash = dsh_browser_native_host::protocol::action_hash("tabs.claim", &claim_data);
    let grant = JsonValue::object(vec![
        ("approvalRequestId".into(), JsonValue::from("approval-1")),
        ("sessionId".into(), JsonValue::from("session-test")),
        ("callId".into(), JsonValue::from("call-test")),
        ("tabKey".into(), JsonValue::from("tab-test")),
        ("origin".into(), JsonValue::from("https://example.com")),
        (
            "capabilities".into(),
            JsonValue::array([JsonValue::from("read")]),
        ),
        ("actionHash".into(), JsonValue::from(action_hash)),
        ("nonce".into(), JsonValue::from(random_token(32).unwrap())),
        ("createdAt".into(), JsonValue::from(now)),
        ("expiresAt".into(), JsonValue::from(now + 60_000)),
        ("singleUse".into(), JsonValue::Bool(true)),
        ("policyVersion".into(), JsonValue::from(1u64)),
    ]);
    let mut data = claim_data.as_object().unwrap().to_vec();
    data.push(("approvalGrant".into(), grant));
    let claim = request_value(&dsh_id, "claim-1", "tabs.claim", JsonValue::Object(data));
    write_frame(&mut dsh, &claim).unwrap();
    let forwarded = chromium.next_request();
    assert_eq!(forwarded.method, "tabs.claim");
    chromium.respond(
        forwarded.id,
        JsonValue::object([("lease".into(), lease_value(1))]),
    );
    assert!(read_response(&mut dsh, Some(&dsh_id))
        .unwrap()
        .error
        .is_none());

    write_frame(&mut dsh, &claim).unwrap();
    let replay = read_response(&mut dsh, Some(&dsh_id)).unwrap();
    assert_eq!(replay.error.unwrap().code, "APPROVAL_REPLAYED");
}

#[test]
fn denies_raw_cdp_and_honors_deadline() {
    let daemon = TestDaemon::start();
    let chromium = FakeChromium::start(&daemon);
    let mut dsh = connect(&daemon);
    let (dsh_id, _) = authenticate(&mut dsh, "dsh", &daemon.bootstrap_secret());
    claim_lease(&chromium, &mut dsh, &dsh_id, 1);

    write_frame(
        &mut dsh,
        &request_value(&dsh_id, "cdp-1", "cdp.send", JsonValue::Object(Vec::new())),
    )
    .unwrap();
    let response = read_response(&mut dsh, Some(&dsh_id)).unwrap();
    assert_eq!(response.error.unwrap().code, "CDP_DENIED");

    write_frame(
        &mut dsh,
        &request_value(
            &dsh_id,
            "timeout-1",
            "tabs.click",
            JsonValue::object(vec![
                ("leaseId".into(), JsonValue::from("lease-1")),
                ("fence".into(), JsonValue::from(1u64)),
                ("snapshotId".into(), JsonValue::from("snapshot-1")),
                ("nodeId".into(), JsonValue::from("node-1")),
            ]),
        ),
    )
    .unwrap();
    let forwarded = chromium.next_request();
    assert_eq!(forwarded.method, "tabs.click");
    let response = read_response(&mut dsh, Some(&dsh_id)).unwrap();
    assert_eq!(response.error.unwrap().code, "TIMEOUT");
}

#[test]
fn cancels_pending_request_without_replaying_it() {
    let daemon = TestDaemon::start();
    let chromium = FakeChromium::start(&daemon);
    let mut dsh = connect(&daemon);
    let (dsh_id, _) = authenticate(&mut dsh, "dsh", &daemon.bootstrap_secret());
    claim_lease(&chromium, &mut dsh, &dsh_id, 1);

    write_frame(
        &mut dsh,
        &request_value(
            &dsh_id,
            "click-cancel",
            "tabs.click",
            JsonValue::object(vec![
                ("leaseId".into(), JsonValue::from("lease-1")),
                ("fence".into(), JsonValue::from(1u64)),
                ("snapshotId".into(), JsonValue::from("snapshot-1")),
                ("nodeId".into(), JsonValue::from("node-1")),
            ]),
        ),
    )
    .unwrap();
    let forwarded = chromium.next_request();
    assert_eq!(forwarded.id, "click-cancel");

    write_frame(
        &mut dsh,
        &request_value(
            &dsh_id,
            "cancel-1",
            "system.cancel",
            JsonValue::object([("requestId".into(), JsonValue::from("click-cancel"))]),
        ),
    )
    .unwrap();
    let first = read_response(&mut dsh, Some(&dsh_id)).unwrap();
    let second = read_response(&mut dsh, Some(&dsh_id)).unwrap();
    let (cancel_response, cancelled) = if first.id == "cancel-1" {
        (first, second)
    } else {
        (second, first)
    };
    assert_eq!(cancel_response.id, "cancel-1");
    assert!(cancel_response.error.is_none());
    assert_eq!(cancelled.id, "click-cancel");
    assert_eq!(cancelled.error.unwrap().code, "CANCELLED");
}

#[test]
fn policy_revocation_propagates_to_welcome_grant_and_lease() {
    let daemon = TestDaemon::start();
    let chromium = FakeChromium::start(&daemon);
    let mut old_dsh = connect(&daemon);
    let (old_id, old_welcome) = authenticate(&mut old_dsh, "dsh", &daemon.bootstrap_secret());
    assert_eq!(old_welcome.get("policyVersion").unwrap().as_u64(), Some(1));
    claim_lease(&chromium, &mut old_dsh, &old_id, 1);

    chromium.notify_policy_changed(2);

    let mut new_dsh = connect(&daemon);
    let (new_id, new_welcome) = authenticate(&mut new_dsh, "dsh", &daemon.bootstrap_secret());
    assert_eq!(new_welcome.get("policyVersion").unwrap().as_u64(), Some(2));

    write_frame(
        &mut old_dsh,
        &request_value(
            &old_id,
            "old-act",
            "tabs.act",
            JsonValue::object(vec![
                ("leaseId".into(), JsonValue::from("lease-1")),
                ("fence".into(), JsonValue::from(1u64)),
                ("snapshotId".into(), JsonValue::from("snapshot-1")),
                ("nodeId".into(), JsonValue::from("node-1")),
                ("action".into(), JsonValue::from("click")),
            ]),
        ),
    )
    .unwrap();
    let mismatch = read_response(&mut old_dsh, Some(&old_id)).unwrap();
    assert_eq!(mismatch.error.unwrap().code, "POLICY_VERSION_MISMATCH");

    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    let grant = JsonValue::object(vec![
        ("approvalRequestId".into(), JsonValue::from("approval-v2")),
        ("sessionId".into(), JsonValue::from("session-test")),
        ("callId".into(), JsonValue::from("call-test")),
        ("tabKey".into(), JsonValue::from("tab-test")),
        ("origin".into(), JsonValue::from("https://example.com")),
        (
            "capabilities".into(),
            JsonValue::array([JsonValue::from("read")]),
        ),
        (
            "actionHash".into(),
            JsonValue::from(format!("sha256:{}", "a".repeat(64))),
        ),
        ("nonce".into(), JsonValue::from(random_token(32).unwrap())),
        ("createdAt".into(), JsonValue::from(now)),
        ("expiresAt".into(), JsonValue::from(now + 60_000)),
        ("singleUse".into(), JsonValue::Bool(true)),
        ("policyVersion".into(), JsonValue::from(2u64)),
    ]);
    write_frame(
        &mut new_dsh,
        &request_value(
            &new_id,
            "grant-v2",
            "policy.grantOnce",
            JsonValue::object([("grant".into(), grant)]),
        ),
    )
    .unwrap();
    let forwarded = chromium.next_request();
    assert_eq!(forwarded.method, "policy.grantOnce");
    let forwarded_grant = forwarded.data.get("grant").unwrap();
    assert_eq!(
        forwarded_grant.get("approvalRequestId").unwrap().as_str(),
        Some("approval-v2")
    );
    assert_eq!(
        forwarded_grant.get("policyVersion").unwrap().as_u64(),
        Some(2)
    );
    assert!(forwarded_grant.get("grantId").is_none());
    assert!(forwarded_grant.get("scope").is_none());
    chromium.respond(
        forwarded.id,
        JsonValue::object(vec![
            ("grantId".into(), JsonValue::from("grant-v2")),
            ("consumed".into(), JsonValue::Bool(true)),
        ]),
    );
    assert!(read_response(&mut new_dsh, Some(&new_id))
        .unwrap()
        .error
        .is_none());

    claim_lease(&chromium, &mut new_dsh, &new_id, 2);
}

#[test]
fn heartbeat_uses_empty_contract_payloads() {
    let daemon = TestDaemon::start();
    let _chromium = FakeChromium::start(&daemon);
    let mut dsh = connect(&daemon);
    let (dsh_id, _) = authenticate(&mut dsh, "dsh", &daemon.bootstrap_secret());

    let value = loop {
        let value = read_frame(&mut dsh).unwrap().unwrap();
        if value.get("method").and_then(JsonValue::as_str) == Some("system.ping") {
            break value;
        }
    };
    let notification = Notification::parse(&value).unwrap();
    assert_eq!(notification.data.to_string(), "{}");
    let pong = Notification {
        method: "system.pong".into(),
        connection_id: dsh_id.clone(),
        data: JsonValue::Object(Vec::new()),
    };
    write_frame(&mut dsh, &pong.to_value(&dsh_id)).unwrap();
}
