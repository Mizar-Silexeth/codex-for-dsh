use crate::error::{HostError, HostResult};
use crate::json::{self, JsonValue};
use std::io::{self, Read, Write};
use std::thread;
use std::time::{Duration, Instant};

pub const PROTOCOL_VERSION: &str = "dsh.browser/1";
pub const MAX_FRAME_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_TABS_PER_SESSION: u64 = 8;
pub const MAX_SNAPSHOT_NODES: u64 = 200;
pub const MAX_SNAPSHOT_CHARS: u64 = 20_000;
pub const MAX_ASSET_BYTES: usize = 32 * 1024 * 1024;
pub const HEARTBEAT_INTERVAL_MS: u64 = 2_000;
pub const HEARTBEAT_TIMEOUT_MS: u64 = 6_000;
pub const ASSET_TTL_MS: i64 = 15 * 60 * 1000;
pub const FRAME_READ_TIMEOUT: Duration = Duration::from_secs(30);
pub const FRAME_WRITE_TIMEOUT: Duration = Duration::from_secs(30);

pub fn encode_frame(value: &JsonValue) -> HostResult<Vec<u8>> {
    if !matches!(value, JsonValue::Object(_)) {
        return Err(HostError::invalid("Frame must contain a JSON object"));
    }
    let body = value.to_string().into_bytes();
    if body.len() > MAX_FRAME_BYTES {
        return Err(HostError::new("FRAME_TOO_LARGE", "Frame exceeds 8 MiB"));
    }
    let mut frame = Vec::with_capacity(body.len() + 4);
    frame.extend_from_slice(&(body.len() as u32).to_le_bytes());
    frame.extend_from_slice(&body);
    Ok(frame)
}

pub fn write_frame<W: Write>(writer: &mut W, value: &JsonValue) -> HostResult<()> {
    write_frame_with_timeout(writer, value, FRAME_WRITE_TIMEOUT)
}

fn write_frame_with_timeout<W: Write>(
    writer: &mut W,
    value: &JsonValue,
    timeout: Duration,
) -> HostResult<()> {
    let frame = encode_frame(value)?;
    let deadline = Instant::now() + timeout;
    let mut remaining = frame.as_slice();

    while !remaining.is_empty() {
        let remaining_time = deadline.saturating_duration_since(Instant::now());
        if remaining_time.is_zero() {
            return Err(HostError::new("TIMEOUT", "Frame write timed out"));
        }

        match writer.write(remaining) {
            Ok(0) => {
                return Err(HostError::new(
                    "CONNECTION_LOST",
                    "Failed to write frame: failed to write whole buffer",
                ))
            }
            Ok(count) => remaining = &remaining[count..],
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
                ) =>
            {
                thread::sleep(Duration::from_millis(1).min(remaining_time));
            }
            Err(error) => {
                return Err(HostError::new(
                    "CONNECTION_LOST",
                    format!("Failed to write frame: {error}"),
                ))
            }
        }
    }

    Ok(())
}

pub fn read_frame<R: Read>(reader: &mut R) -> HostResult<Option<JsonValue>> {
    read_frame_with_timeout(reader, FRAME_READ_TIMEOUT)
}

fn read_frame_with_timeout<R: Read>(
    reader: &mut R,
    timeout: Duration,
) -> HostResult<Option<JsonValue>> {
    let deadline = Instant::now() + timeout;
    let mut header = [0u8; 4];
    let mut received = 0usize;
    while received < header.len() {
        if Instant::now() >= deadline {
            return Err(HostError::new("TIMEOUT", "Frame read timed out"));
        }
        match reader.read(&mut header[received..]) {
            Ok(0) if received == 0 => return Ok(None),
            Ok(0) => return Err(HostError::new("CONNECTION_LOST", "Truncated frame header")),
            Ok(count) => received += count,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                ) =>
            {
                thread::sleep(Duration::from_millis(1));
                continue;
            }
            Err(error) => {
                return Err(HostError::new(
                    "CONNECTION_LOST",
                    format!("Failed to read frame header: {error}"),
                ))
            }
        }
    }
    let length = u32::from_le_bytes(header) as usize;
    if length > MAX_FRAME_BYTES {
        return Err(HostError::new("FRAME_TOO_LARGE", "Frame exceeds 8 MiB"));
    }
    if length == 0 {
        return Err(HostError::invalid("Empty frame"));
    }
    let mut body = vec![0u8; length];
    let mut received = 0usize;
    while received < body.len() {
        if Instant::now() >= deadline {
            return Err(HostError::new("TIMEOUT", "Frame read timed out"));
        }
        match reader.read(&mut body[received..]) {
            Ok(0) => return Err(HostError::new("CONNECTION_LOST", "Truncated frame body")),
            Ok(count) => received += count,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                ) =>
            {
                thread::sleep(Duration::from_millis(1));
                continue;
            }
            Err(error) => {
                return Err(HostError::new(
                    "CONNECTION_LOST",
                    format!("Failed to read frame body: {error}"),
                ))
            }
        }
    }
    Ok(Some(json::parse(&body)?))
}

impl From<io::Error> for HostError {
    fn from(error: io::Error) -> Self {
        match error.kind() {
            io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut => {
                HostError::new("TIMEOUT", "Socket operation timed out")
            }
            io::ErrorKind::UnexpectedEof => HostError::new("CONNECTION_LOST", "Connection closed"),
            _ => HostError::new("CONNECTION_LOST", format!("Socket error: {error}")),
        }
    }
}

/// Incremental decoder used by tests and embedders. A framing error is fatal:
/// callers must close the stream rather than attempt to resynchronise.
#[derive(Debug, Default)]
pub struct FrameDecoder {
    buffer: Vec<u8>,
}

impl FrameDecoder {
    pub fn push(&mut self, chunk: &[u8]) -> HostResult<Vec<JsonValue>> {
        self.buffer.extend_from_slice(chunk);
        let mut values = Vec::new();
        loop {
            if self.buffer.len() < 4 {
                break;
            }
            let length = u32::from_le_bytes(self.buffer[..4].try_into().unwrap()) as usize;
            if length > MAX_FRAME_BYTES {
                return Err(HostError::new("FRAME_TOO_LARGE", "Frame exceeds 8 MiB"));
            }
            if length == 0 {
                return Err(HostError::invalid("Empty frame"));
            }
            if self.buffer.len() < 4 + length {
                break;
            }
            let body = &self.buffer[4..4 + length];
            values.push(json::parse(body)?);
            self.buffer.drain(..4 + length);
        }
        Ok(values)
    }

    pub fn buffered_len(&self) -> usize {
        self.buffer.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn framing_is_little_endian_and_handles_fragmentation() {
        let value = JsonValue::object([("ok".into(), JsonValue::Bool(true))]);
        let frame = encode_frame(&value).unwrap();
        assert_eq!(&frame[..4], &11u32.to_le_bytes());
        let mut decoder = FrameDecoder::default();
        assert!(decoder.push(&frame[..3]).unwrap().is_empty());
        let values = decoder.push(&frame[3..]).unwrap();
        assert_eq!(values, vec![value]);
    }

    #[test]
    fn framing_handles_coalesced_messages() {
        let first = JsonValue::object([("n".into(), JsonValue::from(1u64))]);
        let second = JsonValue::object([("n".into(), JsonValue::from(2u64))]);
        let mut bytes = encode_frame(&first).unwrap();
        bytes.extend(encode_frame(&second).unwrap());
        let mut decoder = FrameDecoder::default();
        assert_eq!(decoder.push(&bytes).unwrap(), vec![first, second]);
    }

    #[test]
    fn rejects_oversized_frame_before_allocation() {
        let mut decoder = FrameDecoder::default();
        let error = decoder
            .push(&(MAX_FRAME_BYTES as u32 + 1).to_le_bytes())
            .unwrap_err();
        assert_eq!(error.code, "FRAME_TOO_LARGE");
    }

    #[test]
    fn distinguishes_clean_eof_from_truncated_header() {
        let mut empty = std::io::Cursor::new(Vec::new());
        assert!(read_frame(&mut empty).unwrap().is_none());
        let mut truncated = std::io::Cursor::new(vec![0u8, 0u8]);
        assert_eq!(
            read_frame(&mut truncated).unwrap_err().code,
            "CONNECTION_LOST"
        );
    }

    #[test]
    fn distinguishes_truncated_body_from_clean_eof() {
        let value = JsonValue::object([("ok".into(), JsonValue::Bool(true))]);
        let frame = encode_frame(&value).unwrap();
        let mut truncated = std::io::Cursor::new(frame[..frame.len() - 1].to_vec());
        let error = read_frame(&mut truncated).unwrap_err();
        assert_eq!(error.code, "CONNECTION_LOST");
        assert!(error.message.contains("Truncated frame body"));
    }

    struct FlakyChunks {
        inner: std::io::Cursor<Vec<u8>>,
        phase: u8,
    }

    impl FlakyChunks {
        fn new(bytes: Vec<u8>) -> Self {
            Self {
                inner: std::io::Cursor::new(bytes),
                phase: 0,
            }
        }
    }

    impl Read for FlakyChunks {
        fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
            match self.phase {
                0 => {
                    self.phase = 1;
                    Err(io::Error::new(io::ErrorKind::WouldBlock, "EAGAIN"))
                }
                1 => {
                    self.phase = 2;
                    Err(io::Error::new(io::ErrorKind::Interrupted, "EINTR"))
                }
                _ => {
                    self.phase = 0;
                    let length = buffer.len().min(997);
                    self.inner.read(&mut buffer[..length])
                }
            }
        }
    }

    #[test]
    fn large_fragmented_frame_survives_repeated_eagain_and_eintr() {
        let value = JsonValue::object([("data".into(), JsonValue::String("x".repeat(512 * 1024)))]);
        let frame = encode_frame(&value).unwrap();
        let mut reader = FlakyChunks::new(frame);
        let decoded = read_frame(&mut reader).unwrap().unwrap();
        assert_eq!(decoded, value);
    }

    struct FlakyWriter {
        bytes: Vec<u8>,
        phase: u8,
    }

    impl Write for FlakyWriter {
        fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
            match self.phase {
                0 => {
                    self.phase = 1;
                    let count = buffer.len().min(3);
                    self.bytes.extend_from_slice(&buffer[..count]);
                    Ok(count)
                }
                1 => {
                    self.phase = 2;
                    Err(io::Error::new(io::ErrorKind::WouldBlock, "EAGAIN"))
                }
                2 => {
                    self.phase = 3;
                    Err(io::Error::new(io::ErrorKind::Interrupted, "EINTR"))
                }
                _ => {
                    let count = buffer.len().min(997);
                    self.bytes.extend_from_slice(&buffer[..count]);
                    Ok(count)
                }
            }
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn large_frame_survives_partial_write_would_block_and_eintr() {
        let value = JsonValue::object([("data".into(), JsonValue::String("x".repeat(15 * 1024)))]);
        let mut writer = FlakyWriter {
            bytes: Vec::new(),
            phase: 0,
        };
        write_frame(&mut writer, &value).unwrap();
        assert_eq!(writer.bytes, encode_frame(&value).unwrap());
    }

    struct AlwaysWouldBlock;

    impl Read for AlwaysWouldBlock {
        fn read(&mut self, _buffer: &mut [u8]) -> io::Result<usize> {
            Err(io::Error::new(io::ErrorKind::WouldBlock, "EAGAIN"))
        }
    }

    impl Write for AlwaysWouldBlock {
        fn write(&mut self, _buffer: &[u8]) -> io::Result<usize> {
            Err(io::Error::new(io::ErrorKind::WouldBlock, "EAGAIN"))
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn repeated_would_block_respects_total_frame_timeout() {
        let error =
            read_frame_with_timeout(&mut AlwaysWouldBlock, Duration::from_millis(30)).unwrap_err();
        assert_eq!(error.code, "TIMEOUT");
    }

    #[test]
    fn repeated_would_block_write_respects_total_frame_timeout() {
        let value = JsonValue::object([("ok".into(), JsonValue::Bool(true))]);
        let started = Instant::now();
        let error =
            write_frame_with_timeout(&mut AlwaysWouldBlock, &value, Duration::from_millis(30))
                .unwrap_err();
        assert_eq!(error.code, "TIMEOUT");
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    struct PartialThenWouldBlock {
        bytes: Vec<u8>,
        wrote_prefix: bool,
    }

    impl Write for PartialThenWouldBlock {
        fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
            if self.wrote_prefix {
                return Err(io::Error::new(io::ErrorKind::WouldBlock, "EAGAIN"));
            }
            self.wrote_prefix = true;
            let count = buffer.len().min(3);
            self.bytes.extend_from_slice(&buffer[..count]);
            Ok(count)
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn write_timeout_is_total_across_partial_write_and_retries() {
        let value = JsonValue::object([("ok".into(), JsonValue::Bool(true))]);
        let mut writer = PartialThenWouldBlock {
            bytes: Vec::new(),
            wrote_prefix: false,
        };
        let error =
            write_frame_with_timeout(&mut writer, &value, Duration::from_millis(30)).unwrap_err();
        assert_eq!(error.code, "TIMEOUT");
        assert_eq!(writer.bytes.len(), 3);
    }

    struct FailingWriter {
        kind: io::ErrorKind,
    }

    impl Write for FailingWriter {
        fn write(&mut self, _buffer: &[u8]) -> io::Result<usize> {
            Err(io::Error::new(self.kind, "peer closed"))
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn permanent_write_error_keeps_connection_lost_semantics() {
        let value = JsonValue::object([("ok".into(), JsonValue::Bool(true))]);
        let mut writer = FailingWriter {
            kind: io::ErrorKind::BrokenPipe,
        };
        let error = write_frame(&mut writer, &value).unwrap_err();
        assert_eq!(error.code, "CONNECTION_LOST");
        assert_eq!(error.message, "Failed to write frame: peer closed");
    }

    struct ZeroWriter;

    impl Write for ZeroWriter {
        fn write(&mut self, _buffer: &[u8]) -> io::Result<usize> {
            Ok(0)
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn zero_length_write_keeps_connection_lost_semantics() {
        let value = JsonValue::object([("ok".into(), JsonValue::Bool(true))]);
        let error = write_frame(&mut ZeroWriter, &value).unwrap_err();
        assert_eq!(error.code, "CONNECTION_LOST");
        assert_eq!(
            error.message,
            "Failed to write frame: failed to write whole buffer"
        );
    }
}
