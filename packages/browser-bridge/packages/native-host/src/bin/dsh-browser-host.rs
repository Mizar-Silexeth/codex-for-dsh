use dsh_browser_native_host::daemon::{default_runtime_dir, Daemon, DaemonConfig};
use dsh_browser_native_host::json::JsonValue;
use std::path::PathBuf;
use std::process::ExitCode;

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("dsh-browser-host: {error}");
            ExitCode::FAILURE
        }
    }
}

fn run() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args().skip(1);
    let command = args.next().unwrap_or_else(|| "daemon".into());
    if command != "daemon" {
        return Err("usage: dsh-browser-host daemon [--runtime-dir DIR] [--socket PATH] [--parent-pid PID] [--parent-audit-token HEX] [--native-client-path PATH] [--native-client-sha256 HEX] [--allow-unverified-test-peers]".to_string().into());
    }
    let mut config = DaemonConfig {
        runtime_dir: default_runtime_dir(),
        expected_parent_pid: None,
        ..DaemonConfig::default()
    };
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--runtime-dir" => {
                config.runtime_dir =
                    PathBuf::from(args.next().ok_or("--runtime-dir requires a value")?)
            }
            "--socket" => {
                config.socket_path = Some(PathBuf::from(
                    args.next().ok_or("--socket requires a value")?,
                ))
            }
            "--parent-pid" => {
                let value = args.next().ok_or("--parent-pid requires a value")?;
                config.expected_parent_pid = Some(value.parse()?);
            }
            "--parent-audit-token" => {
                let value = args.next().ok_or("--parent-audit-token requires a value")?;
                config.expected_parent_audit_token = Some(parse_audit_token(&value)?);
            }
            "--native-client-path" => {
                config.native_client_path = Some(PathBuf::from(
                    args.next().ok_or("--native-client-path requires a value")?,
                ));
            }
            "--native-client-sha256" => {
                let value = args
                    .next()
                    .ok_or("--native-client-sha256 requires a value")?;
                config.native_client_sha256 = Some(parse_sha256(&value)?);
            }
            "--allow-unverified-test-peers" => {
                config.allow_unverified_test_peers = true;
            }
            "--help" | "-h" => {
                println!("usage: dsh-browser-host daemon [--runtime-dir DIR] [--socket PATH] [--parent-pid PID] [--parent-audit-token HEX] [--native-client-path PATH] [--native-client-sha256 HEX] [--allow-unverified-test-peers]");
                return Ok(());
            }
            _ => return Err(format!("unknown argument: {arg}").into()),
        }
    }
    if std::env::var("DSH_BROWSER_ALLOW_UNVERIFIED_TEST_PEERS").as_deref() == Ok("1") {
        config.allow_unverified_test_peers = true;
    }
    if config.expected_parent_pid.is_none() {
        config.expected_parent_pid = Some(dsh_browser_native_host::peer::current_parent_pid());
    }
    let daemon = Daemon::bind(config)?;
    let ready = JsonValue::object(vec![
        ("ready".into(), JsonValue::Bool(true)),
        (
            "socketPath".into(),
            JsonValue::from(daemon.socket_path().to_string_lossy().into_owned()),
        ),
        (
            "daemonPid".into(),
            JsonValue::from(std::process::id() as u64),
        ),
    ]);
    println!("{}", ready);
    daemon.run()?;
    Ok(())
}

fn parse_audit_token(value: &str) -> Result<[u32; 8], Box<dyn std::error::Error>> {
    if value.len() != 64 || !value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("audit token must be 64 hexadecimal characters".into());
    }
    let mut token = [0u32; 8];
    for (index, word) in token.iter_mut().enumerate() {
        *word = u32::from_str_radix(&value[index * 8..index * 8 + 8], 16)?;
    }
    Ok(token)
}

fn parse_sha256(value: &str) -> Result<[u8; 32], Box<dyn std::error::Error>> {
    let value = value.strip_prefix("sha256:").unwrap_or(value);
    if value.len() != 64 || !value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("native client SHA-256 must be 64 hexadecimal characters".into());
    }
    let mut digest = [0u8; 32];
    for (index, byte) in digest.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&value[index * 2..index * 2 + 2], 16)?;
    }
    Ok(digest)
}
