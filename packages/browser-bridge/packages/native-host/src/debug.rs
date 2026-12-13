use std::fmt;

/// Test-only diagnostics for the real Chromium E2E lane. Never enabled by
/// default and never prints frame bodies, tokens, origins, or asset contents.
pub fn e2e_enabled() -> bool {
    std::env::var("DSH_BROWSER_DEBUG_E2E").as_deref() == Ok("1")
}

pub fn log(message: impl fmt::Display) {
    if e2e_enabled() {
        eprintln!("[e2e] {message}");
    }
}
