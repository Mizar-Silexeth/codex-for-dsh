use crate::crypto::{constant_time_eq, sha256};
use crate::error::{HostError, HostResult};
use crate::framing::PROTOCOL_VERSION;
use crate::json::JsonValue;

pub const DEFAULT_REQUEST_TIMEOUT_MS: u64 = 30_000;
pub const MAX_REQUEST_TIMEOUT_MS: u64 = 120_000;

#[derive(Debug, Clone)]
pub struct Request {
    pub id: String,
    pub method: String,
    pub connection_id: String,
    pub session_id: Option<String>,
    pub turn_id: Option<String>,
    pub call_id: Option<String>,
    pub deadline_ms: Option<u64>,
    pub data: JsonValue,
}

impl Request {
    pub fn parse(value: &JsonValue) -> HostResult<Self> {
        let root = object(value, "request")?;
        exact_keys(root, &["jsonrpc", "id", "method", "params"], &[], "request")?;
        expect_string(root, "jsonrpc", "2.0")?;
        let id = required_string(root, "id", 128)?;
        let method = required_string(root, "method", 128)?;
        let params = object(required(root, "params")?, "params")?;
        exact_keys(
            params,
            &["v", "connectionId", "data"],
            &["sessionId", "turnId", "callId", "deadlineMs"],
            "params",
        )?;
        expect_string(params, "v", PROTOCOL_VERSION)?;
        let connection_id = required_string(params, "connectionId", 128)?;
        let session_id = optional_string(params, "sessionId", 256)?;
        let turn_id = optional_string(params, "turnId", 256)?;
        let call_id = optional_string(params, "callId", 256)?;
        let deadline_ms = match field(params, "deadlineMs") {
            None => None,
            Some(value) => {
                let deadline = value
                    .as_u64()
                    .filter(|value| *value > 0 && *value <= MAX_REQUEST_TIMEOUT_MS)
                    .ok_or_else(|| HostError::invalid("deadlineMs must be in 1..=120000"))?;
                Some(deadline)
            }
        };
        let data = required(params, "data")?.clone();
        Ok(Self {
            id,
            method,
            connection_id,
            session_id,
            turn_id,
            call_id,
            deadline_ms,
            data,
        })
    }

    pub fn to_value(&self, connection_id: &str) -> JsonValue {
        let mut params = vec![
            ("v".into(), JsonValue::from(PROTOCOL_VERSION)),
            ("connectionId".into(), JsonValue::from(connection_id)),
        ];
        if let Some(value) = &self.session_id {
            params.push(("sessionId".into(), JsonValue::from(value.clone())));
        }
        if let Some(value) = &self.turn_id {
            params.push(("turnId".into(), JsonValue::from(value.clone())));
        }
        if let Some(value) = &self.call_id {
            params.push(("callId".into(), JsonValue::from(value.clone())));
        }
        if let Some(value) = self.deadline_ms {
            params.push(("deadlineMs".into(), JsonValue::from(value)));
        }
        params.push(("data".into(), self.data.clone()));
        JsonValue::object(vec![
            ("jsonrpc".into(), JsonValue::from("2.0")),
            ("id".into(), JsonValue::from(self.id.clone())),
            ("method".into(), JsonValue::from(self.method.clone())),
            ("params".into(), JsonValue::object(params)),
        ])
    }
}

#[derive(Debug, Clone)]
pub struct Response {
    pub id: String,
    pub result: Option<JsonValue>,
    pub error: Option<ProtocolError>,
}

impl Response {
    pub fn parse(value: &JsonValue) -> HostResult<Self> {
        let root = object(value, "response")?;
        exact_keys(root, &["jsonrpc", "id"], &["result", "error"], "response")?;
        expect_string(root, "jsonrpc", "2.0")?;
        let id = required_string(root, "id", 128)?;
        if field(root, "result").is_some() == field(root, "error").is_some() {
            return Err(HostError::invalid(
                "Response must contain exactly one of result or error",
            ));
        }
        if let Some(result) = field(root, "result") {
            let result = object(result, "result")?;
            exact_keys(result, &["v", "data"], &[], "result")?;
            expect_string(result, "v", PROTOCOL_VERSION)?;
            let _ = required(result, "data")?;
            Ok(Self {
                id,
                result: Some(field(result, "data").unwrap().clone()),
                error: None,
            })
        } else {
            let error = ProtocolError::parse(required(root, "error")?)?;
            Ok(Self {
                id,
                result: None,
                error: Some(error),
            })
        }
    }

    pub fn success(id: impl Into<String>, data: JsonValue) -> JsonValue {
        JsonValue::object(vec![
            ("jsonrpc".into(), JsonValue::from("2.0")),
            ("id".into(), JsonValue::from(id.into())),
            (
                "result".into(),
                JsonValue::object(vec![
                    ("v".into(), JsonValue::from(PROTOCOL_VERSION)),
                    ("data".into(), data),
                ]),
            ),
        ])
    }

    pub fn failure(id: impl Into<String>, error: ProtocolError) -> JsonValue {
        JsonValue::object(vec![
            ("jsonrpc".into(), JsonValue::from("2.0")),
            ("id".into(), JsonValue::from(id.into())),
            ("error".into(), error.to_value()),
        ])
    }
}

#[derive(Debug, Clone)]
pub struct ProtocolError {
    pub code: String,
    pub message: String,
    pub retryable: bool,
    pub details: Option<JsonValue>,
}

impl ProtocolError {
    pub fn parse(value: &JsonValue) -> HostResult<Self> {
        let object = object(value, "error")?;
        exact_keys(
            object,
            &["code", "message", "retryable"],
            &["details"],
            "error",
        )?;
        let code = required_string(object, "code", 128)?;
        let message = required_string(object, "message", 2048)?;
        let retryable = required(object, "retryable")?
            .as_bool()
            .ok_or_else(|| HostError::invalid("error.retryable must be boolean"))?;
        let details = field(object, "details").cloned();
        if let Some(details) = &details {
            object_value(details, "error.details")?;
        }
        Ok(Self {
            code,
            message,
            retryable,
            details,
        })
    }

    pub fn to_value(&self) -> JsonValue {
        let mut value = vec![
            ("code".into(), JsonValue::from(self.code.clone())),
            ("message".into(), JsonValue::from(self.message.clone())),
            ("retryable".into(), JsonValue::from(self.retryable)),
        ];
        if let Some(details) = &self.details {
            value.push(("details".into(), details.clone()));
        }
        JsonValue::object(value)
    }
}

impl From<HostError> for ProtocolError {
    fn from(error: HostError) -> Self {
        Self {
            code: error.code.to_owned(),
            message: error.message,
            retryable: error.retryable,
            details: None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct Notification {
    pub method: String,
    pub connection_id: String,
    pub data: JsonValue,
}

impl Notification {
    pub fn parse(value: &JsonValue) -> HostResult<Self> {
        let root = object(value, "notification")?;
        exact_keys(root, &["jsonrpc", "method", "params"], &[], "notification")?;
        expect_string(root, "jsonrpc", "2.0")?;
        let method = required_string(root, "method", 128)?;
        let params = object(required(root, "params")?, "params")?;
        exact_keys(params, &["v", "connectionId", "data"], &[], "params")?;
        expect_string(params, "v", PROTOCOL_VERSION)?;
        let connection_id = required_string(params, "connectionId", 128)?;
        let data = required(params, "data")?.clone();
        Ok(Self {
            method,
            connection_id,
            data,
        })
    }

    pub fn to_value(&self, connection_id: &str) -> JsonValue {
        JsonValue::object(vec![
            ("jsonrpc".into(), JsonValue::from("2.0")),
            ("method".into(), JsonValue::from(self.method.clone())),
            (
                "params".into(),
                JsonValue::object(vec![
                    ("v".into(), JsonValue::from(PROTOCOL_VERSION)),
                    ("connectionId".into(), JsonValue::from(connection_id)),
                    ("data".into(), self.data.clone()),
                ]),
            ),
        ])
    }
}

pub fn object<'a>(value: &'a JsonValue, name: &str) -> HostResult<&'a [(String, JsonValue)]> {
    value
        .as_object()
        .ok_or_else(|| HostError::invalid(format!("{name} must be an object")))
}

pub fn object_value<'a>(value: &'a JsonValue, name: &str) -> HostResult<&'a [(String, JsonValue)]> {
    object(value, name)
}

pub fn required<'a>(object: &'a [(String, JsonValue)], key: &str) -> HostResult<&'a JsonValue> {
    object
        .iter()
        .find_map(|(candidate, value)| (candidate == key).then_some(value))
        .ok_or_else(|| HostError::invalid(format!("Missing required field {key}")))
}

pub fn exact_keys(
    object: &[(String, JsonValue)],
    required_keys: &[&str],
    optional_keys: &[&str],
    name: &str,
) -> HostResult<()> {
    for key in required_keys {
        if !object.iter().any(|(candidate, _)| candidate == key) {
            return Err(HostError::invalid(format!(
                "Missing required field {name}.{key}"
            )));
        }
    }
    for (key, _) in object {
        if !required_keys.contains(&key.as_str()) && !optional_keys.contains(&key.as_str()) {
            return Err(HostError::invalid(format!("Unknown field {name}.{key}")));
        }
    }
    Ok(())
}

pub fn expect_string(object: &[(String, JsonValue)], key: &str, expected: &str) -> HostResult<()> {
    let value = required(object, key)?
        .as_str()
        .ok_or_else(|| HostError::invalid(format!("{key} must be a string")))?;
    if value != expected {
        return Err(HostError::invalid(format!("Unsupported {key}")));
    }
    Ok(())
}

pub fn required_string(
    object: &[(String, JsonValue)],
    key: &str,
    max_length: usize,
) -> HostResult<String> {
    let value = required(object, key)?
        .as_str()
        .ok_or_else(|| HostError::invalid(format!("{key} must be a string")))?;
    if value.is_empty() || value.len() > max_length {
        return Err(HostError::invalid(format!("{key} has invalid length")));
    }
    Ok(value.to_owned())
}

pub fn optional_string(
    object: &[(String, JsonValue)],
    key: &str,
    max_length: usize,
) -> HostResult<Option<String>> {
    match field(object, key) {
        None => Ok(None),
        Some(_) => required_string(object, key, max_length).map(Some),
    }
}

pub fn field<'a>(object: &'a [(String, JsonValue)], key: &str) -> Option<&'a JsonValue> {
    object
        .iter()
        .find_map(|(candidate, value)| (candidate == key).then_some(value))
}

pub fn stable_stringify(value: &JsonValue) -> String {
    let mut output = String::new();
    write_stable(value, &mut output);
    output
}

fn write_stable(value: &JsonValue, output: &mut String) {
    match value {
        JsonValue::Null => output.push_str("null"),
        JsonValue::Bool(value) => output.push_str(if *value { "true" } else { "false" }),
        JsonValue::Number(value) => output.push_str(value),
        JsonValue::String(value) => output.push_str(&JsonValue::String(value.clone()).to_string()),
        JsonValue::Array(values) => {
            output.push('[');
            for (index, value) in values.iter().enumerate() {
                if index > 0 {
                    output.push(',');
                }
                write_stable(value, output);
            }
            output.push(']');
        }
        JsonValue::Object(entries) => {
            let mut sorted: Vec<&(String, JsonValue)> = entries.iter().collect();
            sorted.sort_by(|left, right| code_unit_cmp(&left.0, &right.0));
            output.push('{');
            for (index, (key, value)) in sorted.into_iter().enumerate() {
                if index > 0 {
                    output.push(',');
                }
                output.push_str(&JsonValue::String(key.clone()).to_string());
                output.push(':');
                write_stable(value, output);
            }
            output.push('}');
        }
    }
}

fn code_unit_cmp(left: &str, right: &str) -> std::cmp::Ordering {
    let mut left = left.encode_utf16();
    let mut right = right.encode_utf16();
    loop {
        match (left.next(), right.next()) {
            (Some(a), Some(b)) => match a.cmp(&b) {
                std::cmp::Ordering::Equal => {}
                ordering => return ordering,
            },
            (None, None) => return std::cmp::Ordering::Equal,
            (None, Some(_)) => return std::cmp::Ordering::Less,
            (Some(_), None) => return std::cmp::Ordering::Greater,
        }
    }
}

pub fn action_hash(method: &str, data: &JsonValue) -> String {
    let payload = JsonValue::object(vec![
        ("method".into(), JsonValue::from(method)),
        ("data".into(), data.clone()),
    ]);
    format!(
        "sha256:{}",
        crate::crypto::hex_encode(&sha256(stable_stringify(&payload).as_bytes()))
    )
}

pub fn secret_matches(expected: &str, candidate: &str) -> bool {
    constant_time_eq(expected.as_bytes(), candidate.as_bytes())
}

pub fn is_forward_method(method: &str) -> bool {
    matches!(
        method,
        "browsers.list"
            | "tabs.list"
            | "tabs.claim"
            | "tabs.release"
            | "tabs.navigate"
            | "tabs.snapshot"
            | "tabs.click"
            | "tabs.type"
            | "tabs.scroll"
            | "tabs.act"
            | "tabs.screenshot"
            | "policy.get"
            | "policy.grantOnce"
    )
}

pub fn explicitly_denied_method(method: &str) -> Option<&'static str> {
    match method {
        "cdp.send" | "cdp.readEvents" | "cdp.eval" | "cdp.evaluate" => Some("CDP_DENIED"),
        "tabs.listAll" => Some("POLICY_DENIED"),
        "tabs.upload" | "tabs.download" | "assets.export" | "files.upload" | "files.download" => {
            Some("POLICY_DENIED")
        }
        "runtime.evaluate" | "js.evaluate" | "tabs.evaluate" | "tabs.eval" => Some("CDP_DENIED"),
        _ => None,
    }
}

pub fn limits_value() -> JsonValue {
    JsonValue::object(vec![
        (
            "maxFrameBytes".into(),
            JsonValue::from(crate::framing::MAX_FRAME_BYTES as u64),
        ),
        (
            "maxTabsPerSession".into(),
            JsonValue::from(crate::framing::MAX_TABS_PER_SESSION),
        ),
        (
            "maxSnapshotNodes".into(),
            JsonValue::from(crate::framing::MAX_SNAPSHOT_NODES),
        ),
        (
            "maxSnapshotChars".into(),
            JsonValue::from(crate::framing::MAX_SNAPSHOT_CHARS),
        ),
        (
            "maxAssetBytes".into(),
            JsonValue::from(crate::framing::MAX_ASSET_BYTES as u64),
        ),
        (
            "heartbeatIntervalMs".into(),
            JsonValue::from(crate::framing::HEARTBEAT_INTERVAL_MS),
        ),
        (
            "heartbeatTimeoutMs".into(),
            JsonValue::from(crate::framing::HEARTBEAT_TIMEOUT_MS),
        ),
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strict_request_rejects_unknown_fields() {
        let value = crate::json::parse(
            br#"{"jsonrpc":"2.0","id":"1","method":"tabs.list","params":{"v":"dsh.browser/1","connectionId":"c","data":{},"extra":1}}"#,
        )
        .unwrap();
        assert_eq!(Request::parse(&value).unwrap_err().code, "INVALID_MESSAGE");
    }

    #[test]
    fn action_hash_is_stable_across_key_order() {
        let left = crate::json::parse(br#"{"b":2,"a":{"d":4,"c":3}}"#).unwrap();
        let right = crate::json::parse(br#"{"a":{"c":3,"d":4},"b":2}"#).unwrap();
        let hash = action_hash("tabs.click", &left);
        assert_eq!(hash, action_hash("tabs.click", &right));
        assert!(hash.starts_with("sha256:"));
        assert_eq!(hash.len(), 71);
    }
}
