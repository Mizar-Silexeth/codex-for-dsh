use dsh_browser_native_host::client::{ClientConfig, NativeClient};
use dsh_browser_native_host::daemon::default_runtime_dir;
use dsh_browser_native_host::peer::{current_parent_pid, executable_path};
use std::path::PathBuf;
use std::process::ExitCode;

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("dsh-browser-native-client: {error}");
            ExitCode::FAILURE
        }
    }
}

fn run() -> Result<(), Box<dyn std::error::Error>> {
    let mut runtime_dir = default_runtime_dir();
    let mut extension_id = std::env::var("DSH_BROWSER_EXTENSION_ID").ok();
    let mut browser = std::env::var("DSH_BROWSER_BROWSER").ok();
    let mut boot_id = std::env::var("DSH_BROWSER_BOOT_ID").ok();
    let mut instance_id = std::env::var("DSH_BROWSER_EXTENSION_INSTANCE_ID").ok();
    let mut allow_unverified_test_peers = false;
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        if let Some(origin) = arg.strip_prefix("chrome-extension://") {
            extension_id = Some(origin.trim_end_matches('/').to_owned());
            continue;
        }
        match arg.as_str() {
            "--runtime-dir" => {
                runtime_dir = PathBuf::from(args.next().ok_or("--runtime-dir requires a value")?)
            }
            "--extension-id" => {
                extension_id = Some(args.next().ok_or("--extension-id requires a value")?)
            }
            "--browser" => browser = Some(args.next().ok_or("--browser requires a value")?),
            "--boot-id" => boot_id = Some(args.next().ok_or("--boot-id requires a value")?),
            "--instance-id" => {
                instance_id = Some(args.next().ok_or("--instance-id requires a value")?)
            }
            "--allow-unverified-test-peers" => {
                allow_unverified_test_peers = true;
            }
            "--help" | "-h" => {
                println!("usage: dsh-browser-native-client [chrome-extension://EXTENSION_ID/] [--runtime-dir DIR] [--extension-id ID] [--browser FAMILY] [--boot-id ID] [--instance-id ID] [--allow-unverified-test-peers]");
                return Ok(());
            }
            _ => return Err(format!("unknown argument: {arg}").into()),
        }
    }
    if std::env::var("DSH_BROWSER_ALLOW_UNVERIFIED_TEST_PEERS").as_deref() == Ok("1") {
        allow_unverified_test_peers = true;
    }
    let extension_id = extension_id.ok_or("Chromium did not provide an extension origin")?;
    if extension_id.is_empty() || extension_id.len() > 128 || extension_id.contains('/') {
        return Err("invalid extension ID".into());
    }
    if browser.is_none() {
        browser = Some(if allow_unverified_test_peers {
            "chrome".to_owned()
        } else {
            let parent_path = executable_path(current_parent_pid())?;
            detect_browser_family(&parent_path)
                .unwrap_or("chrome")
                .to_owned()
        });
    }
    let mut config = ClientConfig::new(runtime_dir, extension_id);
    config.browser = browser.unwrap();
    config.verify_parent = !allow_unverified_test_peers;
    if let Some(value) = boot_id {
        config.browser_boot_id = value;
    }
    if let Some(value) = instance_id {
        config.extension_instance_id = value;
    }
    let client = NativeClient::connect(&config)?;
    client.run()?;
    Ok(())
}

fn detect_browser_family(path: &std::path::Path) -> Option<&'static str> {
    let name = path.file_name()?.to_str()?.to_ascii_lowercase();
    match name.as_str() {
        "microsoft edge" | "microsoft-edge" => Some("edge"),
        "brave" | "brave browser" | "brave-browser" => Some("brave"),
        "vivaldi" => Some("vivaldi"),
        "opera" => Some("opera"),
        "chromium" | "chromium-browser" => Some("chromium"),
        _ => Some("chrome"),
    }
}
