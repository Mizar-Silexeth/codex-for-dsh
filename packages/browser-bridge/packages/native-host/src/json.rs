use crate::error::{HostError, HostResult};
use std::collections::HashSet;
use std::fmt;

const MAX_DEPTH: usize = 128;

/// A lossless JSON value. Object entries retain order and duplicates are rejected
/// while parsing, which is important for security-sensitive envelopes.
#[derive(Debug, Clone, PartialEq)]
pub enum JsonValue {
    Null,
    Bool(bool),
    Number(String),
    String(String),
    Array(Vec<JsonValue>),
    Object(Vec<(String, JsonValue)>),
}

impl JsonValue {
    pub fn as_object(&self) -> Option<&[(String, JsonValue)]> {
        match self {
            Self::Object(entries) => Some(entries),
            _ => None,
        }
    }

    pub fn as_array(&self) -> Option<&[JsonValue]> {
        match self {
            Self::Array(values) => Some(values),
            _ => None,
        }
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            Self::String(value) => Some(value),
            _ => None,
        }
    }

    pub fn as_bool(&self) -> Option<bool> {
        match self {
            Self::Bool(value) => Some(*value),
            _ => None,
        }
    }

    pub fn as_i64(&self) -> Option<i64> {
        match self {
            Self::Number(value) => value.parse().ok(),
            _ => None,
        }
    }

    pub fn as_u64(&self) -> Option<u64> {
        match self {
            Self::Number(value) => value.parse().ok(),
            _ => None,
        }
    }

    pub fn as_f64(&self) -> Option<f64> {
        match self {
            Self::Number(value) => value.parse().ok(),
            _ => None,
        }
    }

    pub fn get(&self, key: &str) -> Option<&JsonValue> {
        self.as_object()?
            .iter()
            .find_map(|(candidate, value)| (candidate == key).then_some(value))
    }

    pub fn get_mut(&mut self, key: &str) -> Option<&mut JsonValue> {
        match self {
            Self::Object(entries) => entries
                .iter_mut()
                .find_map(|(candidate, value)| (candidate == key).then_some(value)),
            _ => None,
        }
    }

    pub fn as_array_mut(&mut self) -> Option<&mut Vec<JsonValue>> {
        match self {
            Self::Array(values) => Some(values),
            _ => None,
        }
    }

    pub fn is_null(&self) -> bool {
        matches!(self, Self::Null)
    }

    pub fn object(entries: impl Into<Vec<(String, JsonValue)>>) -> Self {
        Self::Object(entries.into())
    }

    pub fn string(value: impl Into<String>) -> Self {
        Self::String(value.into())
    }

    pub fn number(value: impl ToString) -> Self {
        Self::Number(value.to_string())
    }

    pub fn array(values: impl Into<Vec<JsonValue>>) -> Self {
        Self::Array(values.into())
    }
}

impl From<&str> for JsonValue {
    fn from(value: &str) -> Self {
        Self::String(value.to_owned())
    }
}

impl From<String> for JsonValue {
    fn from(value: String) -> Self {
        Self::String(value)
    }
}

impl From<bool> for JsonValue {
    fn from(value: bool) -> Self {
        Self::Bool(value)
    }
}

impl From<i64> for JsonValue {
    fn from(value: i64) -> Self {
        Self::Number(value.to_string())
    }
}

impl From<u64> for JsonValue {
    fn from(value: u64) -> Self {
        Self::Number(value.to_string())
    }
}

impl fmt::Display for JsonValue {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let mut output = String::new();
        write_value(self, &mut output);
        f.write_str(&output)
    }
}

pub fn parse(input: &[u8]) -> HostResult<JsonValue> {
    let text =
        std::str::from_utf8(input).map_err(|_| HostError::invalid("JSON is not valid UTF-8"))?;
    let mut parser = Parser {
        input: text.as_bytes(),
        pos: 0,
    };
    parser.skip_whitespace();
    let value = parser.parse_value(0)?;
    parser.skip_whitespace();
    if parser.pos != parser.input.len() {
        return Err(HostError::invalid("Trailing characters after JSON value"));
    }
    if !matches!(value, JsonValue::Object(_)) {
        return Err(HostError::invalid("Frame must contain a JSON object"));
    }
    Ok(value)
}

pub fn parse_value(input: &[u8]) -> HostResult<JsonValue> {
    parse(input)
}

fn write_value(value: &JsonValue, output: &mut String) {
    match value {
        JsonValue::Null => output.push_str("null"),
        JsonValue::Bool(true) => output.push_str("true"),
        JsonValue::Bool(false) => output.push_str("false"),
        JsonValue::Number(number) => output.push_str(number),
        JsonValue::String(string) => write_string(string, output),
        JsonValue::Array(values) => {
            output.push('[');
            for (index, value) in values.iter().enumerate() {
                if index != 0 {
                    output.push(',');
                }
                write_value(value, output);
            }
            output.push(']');
        }
        JsonValue::Object(entries) => {
            output.push('{');
            for (index, (key, value)) in entries.iter().enumerate() {
                if index != 0 {
                    output.push(',');
                }
                write_string(key, output);
                output.push(':');
                write_value(value, output);
            }
            output.push('}');
        }
    }
}

fn write_string(value: &str, output: &mut String) {
    output.push('"');
    for character in value.chars() {
        match character {
            '"' => output.push_str("\\\""),
            '\\' => output.push_str("\\\\"),
            '\u{08}' => output.push_str("\\b"),
            '\u{0c}' => output.push_str("\\f"),
            '\n' => output.push_str("\\n"),
            '\r' => output.push_str("\\r"),
            '\t' => output.push_str("\\t"),
            c if c <= '\u{1f}' => {
                use std::fmt::Write;
                let _ = write!(output, "\\u{:04x}", c as u32);
            }
            c => output.push(c),
        }
    }
    output.push('"');
}

struct Parser<'a> {
    input: &'a [u8],
    pos: usize,
}

impl Parser<'_> {
    fn parse_value(&mut self, depth: usize) -> HostResult<JsonValue> {
        if depth > MAX_DEPTH {
            return Err(HostError::invalid("JSON nesting limit exceeded"));
        }
        self.skip_whitespace();
        let byte = self
            .peek()
            .ok_or_else(|| HostError::invalid("Unexpected end of JSON"))?;
        match byte {
            b'n' => {
                self.literal(b"null")?;
                Ok(JsonValue::Null)
            }
            b't' => {
                self.literal(b"true")?;
                Ok(JsonValue::Bool(true))
            }
            b'f' => {
                self.literal(b"false")?;
                Ok(JsonValue::Bool(false))
            }
            b'"' => self.parse_string().map(JsonValue::String),
            b'[' => self.parse_array(depth + 1),
            b'{' => self.parse_object(depth + 1),
            b'-' | b'0'..=b'9' => self.parse_number(),
            _ => Err(HostError::invalid("Invalid JSON value")),
        }
    }

    fn parse_array(&mut self, depth: usize) -> HostResult<JsonValue> {
        self.expect(b'[')?;
        self.skip_whitespace();
        let mut values = Vec::new();
        if self.consume(b']') {
            return Ok(JsonValue::Array(values));
        }
        loop {
            values.push(self.parse_value(depth)?);
            self.skip_whitespace();
            if self.consume(b']') {
                break;
            }
            self.expect(b',')?;
            self.skip_whitespace();
            if self.peek() == Some(b']') {
                return Err(HostError::invalid("Trailing comma in JSON array"));
            }
        }
        Ok(JsonValue::Array(values))
    }

    fn parse_object(&mut self, depth: usize) -> HostResult<JsonValue> {
        self.expect(b'{')?;
        self.skip_whitespace();
        let mut entries = Vec::new();
        let mut keys = HashSet::new();
        if self.consume(b'}') {
            return Ok(JsonValue::Object(entries));
        }
        loop {
            self.skip_whitespace();
            if self.peek() != Some(b'"') {
                return Err(HostError::invalid("JSON object key must be a string"));
            }
            let key = self.parse_string()?;
            if !keys.insert(key.clone()) {
                return Err(HostError::invalid("Duplicate JSON object key"));
            }
            self.skip_whitespace();
            self.expect(b':')?;
            let value = self.parse_value(depth)?;
            entries.push((key, value));
            self.skip_whitespace();
            if self.consume(b'}') {
                break;
            }
            self.expect(b',')?;
            self.skip_whitespace();
            if self.peek() == Some(b'}') {
                return Err(HostError::invalid("Trailing comma in JSON object"));
            }
        }
        Ok(JsonValue::Object(entries))
    }

    fn parse_string(&mut self) -> HostResult<String> {
        self.expect(b'"')?;
        let mut output = String::new();
        loop {
            let byte = self
                .peek()
                .ok_or_else(|| HostError::invalid("Unterminated JSON string"))?;
            match byte {
                b'"' => {
                    self.pos += 1;
                    return Ok(output);
                }
                b'\\' => {
                    self.pos += 1;
                    let escape = self
                        .peek()
                        .ok_or_else(|| HostError::invalid("Unterminated JSON escape"))?;
                    self.pos += 1;
                    match escape {
                        b'"' => output.push('"'),
                        b'\\' => output.push('\\'),
                        b'/' => output.push('/'),
                        b'b' => output.push('\u{08}'),
                        b'f' => output.push('\u{0c}'),
                        b'n' => output.push('\n'),
                        b'r' => output.push('\r'),
                        b't' => output.push('\t'),
                        b'u' => {
                            let first = self.parse_hex4()?;
                            let code_point = if (0xd800..=0xdbff).contains(&first) {
                                if self.peek() != Some(b'\\')
                                    || self.input.get(self.pos + 1) != Some(&b'u')
                                {
                                    return Err(HostError::invalid(
                                        "Unpaired high Unicode surrogate",
                                    ));
                                }
                                self.pos += 2;
                                let second = self.parse_hex4()?;
                                if !(0xdc00..=0xdfff).contains(&second) {
                                    return Err(HostError::invalid(
                                        "Invalid low Unicode surrogate",
                                    ));
                                }
                                0x10000
                                    + (((first - 0xd800) as u32) << 10)
                                    + (second - 0xdc00) as u32
                            } else if (0xdc00..=0xdfff).contains(&first) {
                                return Err(HostError::invalid("Unpaired low Unicode surrogate"));
                            } else {
                                first as u32
                            };
                            let character = char::from_u32(code_point)
                                .ok_or_else(|| HostError::invalid("Invalid Unicode scalar"))?;
                            output.push(character);
                        }
                        _ => return Err(HostError::invalid("Invalid JSON escape")),
                    }
                }
                0x00..=0x1f => return Err(HostError::invalid("Control character in JSON string")),
                _ => {
                    let start = self.pos;
                    while let Some(byte) = self.peek() {
                        if byte == b'"' || byte == b'\\' || byte <= 0x1f {
                            break;
                        }
                        self.pos += 1;
                    }
                    let segment = std::str::from_utf8(&self.input[start..self.pos])
                        .map_err(|_| HostError::invalid("Invalid UTF-8 in JSON string"))?;
                    output.push_str(segment);
                }
            }
        }
    }

    fn parse_hex4(&mut self) -> HostResult<u16> {
        if self.pos + 4 > self.input.len() {
            return Err(HostError::invalid("Truncated Unicode escape"));
        }
        let mut value = 0u16;
        for _ in 0..4 {
            let byte = self.input[self.pos];
            self.pos += 1;
            let digit = match byte {
                b'0'..=b'9' => byte - b'0',
                b'a'..=b'f' => byte - b'a' + 10,
                b'A'..=b'F' => byte - b'A' + 10,
                _ => return Err(HostError::invalid("Invalid Unicode escape")),
            };
            value = value * 16 + digit as u16;
        }
        Ok(value)
    }

    fn parse_number(&mut self) -> HostResult<JsonValue> {
        let start = self.pos;
        self.consume(b'-');
        match self.peek() {
            Some(b'0') => {
                self.pos += 1;
                if matches!(self.peek(), Some(b'0'..=b'9')) {
                    return Err(HostError::invalid("Leading zero in JSON number"));
                }
            }
            Some(b'1'..=b'9') => {
                self.pos += 1;
                while matches!(self.peek(), Some(b'0'..=b'9')) {
                    self.pos += 1;
                }
            }
            _ => return Err(HostError::invalid("Invalid JSON number")),
        }
        let mut floating = false;
        if self.consume(b'.') {
            floating = true;
            if !matches!(self.peek(), Some(b'0'..=b'9')) {
                return Err(HostError::invalid("Missing fraction digits"));
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            floating = true;
            self.pos += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.pos += 1;
            }
            if !matches!(self.peek(), Some(b'0'..=b'9')) {
                return Err(HostError::invalid("Missing exponent digits"));
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }
        let raw = std::str::from_utf8(&self.input[start..self.pos])
            .map_err(|_| HostError::invalid("Invalid JSON number"))?;
        if raw.len() > 128 {
            return Err(HostError::invalid("JSON number is too large"));
        }
        if floating {
            if !raw
                .parse::<f64>()
                .map(|value| value.is_finite())
                .unwrap_or(false)
            {
                return Err(HostError::invalid("JSON number is not finite"));
            }
        } else if raw.starts_with('-') {
            if raw.parse::<i64>().is_err() {
                return Err(HostError::invalid("JSON integer is out of range"));
            }
        } else if raw.parse::<u64>().is_err() {
            return Err(HostError::invalid("JSON integer is out of range"));
        }
        Ok(JsonValue::Number(raw.to_owned()))
    }

    fn literal(&mut self, literal: &[u8]) -> HostResult<()> {
        if self.input.get(self.pos..self.pos + literal.len()) != Some(literal) {
            return Err(HostError::invalid("Invalid JSON literal"));
        }
        self.pos += literal.len();
        Ok(())
    }

    fn skip_whitespace(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\n' | b'\r' | b'\t')) {
            self.pos += 1;
        }
    }

    fn peek(&self) -> Option<u8> {
        self.input.get(self.pos).copied()
    }

    fn consume(&mut self, expected: u8) -> bool {
        if self.peek() == Some(expected) {
            self.pos += 1;
            true
        } else {
            false
        }
    }

    fn expect(&mut self, expected: u8) -> HostResult<()> {
        if self.consume(expected) {
            Ok(())
        } else {
            Err(HostError::invalid("Unexpected JSON token"))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_duplicate_keys() {
        assert!(parse(br#"{"a":1,"a":2}"#).is_err());
    }

    #[test]
    fn rejects_invalid_unicode_and_numbers() {
        assert!(parse(br#"{"a":"\uD800"}"#).is_err());
        assert!(parse(br#"{"a":01}"#).is_err());
        assert!(parse(br#"{"a":1e400}"#).is_err());
    }

    #[test]
    fn round_trips_unicode_and_numbers() {
        let value = parse(br#"{"a":"\uD83D\uDE80","n":9007199254740993}"#).unwrap();
        assert_eq!(value.to_string(), "{\"a\":\"🚀\",\"n\":9007199254740993}");
    }
}
