use crate::crypto::{base64_encode, hex_encode, random_hex, sha256};
use crate::error::{HostError, HostResult};
use crate::framing::{ASSET_TTL_MS, MAX_ASSET_BYTES};
use crate::json::{self, JsonValue};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone)]
pub struct AssetOwner {
    pub connection_id: String,
    pub session_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct AssetRecord {
    pub asset: JsonValue,
    pub path: PathBuf,
    pub owner: AssetOwner,
}

#[derive(Debug, Clone)]
struct PendingAsset {
    asset_id: String,
    path: PathBuf,
    metadata_path: PathBuf,
    name: String,
    mime: String,
    origin: Option<String>,
    lease_id: Option<String>,
    expected_bytes: usize,
    expected_sha256: Option<String>,
    received: usize,
    owner: AssetOwner,
    created_at: i64,
    expires_at: i64,
}

#[derive(Debug, Clone)]
pub struct AssetSpool {
    root: PathBuf,
    ttl_ms: i64,
}

impl AssetSpool {
    pub fn new(root: impl Into<PathBuf>) -> HostResult<Self> {
        let root = root.into();
        fs::create_dir_all(&root).map_err(|error| {
            HostError::internal(format!("Failed to create asset spool: {error}"))
        })?;
        set_permissions(&root, 0o700)?;
        let spool = Self {
            root,
            ttl_ms: ASSET_TTL_MS,
        };
        spool.cleanup_expired()?;
        Ok(spool)
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    #[allow(clippy::too_many_arguments)]
    pub fn begin(
        &self,
        owner: AssetOwner,
        name: &str,
        mime: &str,
        expected_bytes: usize,
        expected_sha256: Option<&str>,
        origin: Option<&str>,
        lease_id: Option<&str>,
    ) -> HostResult<String> {
        validate_metadata(
            name,
            mime,
            expected_bytes,
            expected_sha256,
            origin,
            lease_id,
        )?;
        let asset_id = random_hex(16)?;
        let path = self.root.join(format!(".{asset_id}.part"));
        let metadata_path = self.root.join(format!("{asset_id}.json"));
        create_private_file(&path)?;
        let now = now_ms();
        let pending = PendingAsset {
            asset_id: asset_id.clone(),
            path,
            metadata_path,
            name: sanitize_name(name),
            mime: mime.to_owned(),
            origin: normalize_optional(origin),
            lease_id: normalize_optional(lease_id),
            expected_bytes,
            expected_sha256: expected_sha256.map(|value| value.to_ascii_lowercase()),
            received: 0,
            owner,
            created_at: now,
            expires_at: now.saturating_add(self.ttl_ms),
        };
        self.write_pending(&pending)?;
        Ok(asset_id)
    }

    pub fn append(
        &self,
        asset_id: &str,
        offset: usize,
        bytes: &[u8],
        owner: &AssetOwner,
    ) -> HostResult<()> {
        validate_asset_id(asset_id)?;
        let mut pending = self.read_pending(asset_id)?;
        if pending.owner.connection_id != owner.connection_id {
            return Err(HostError::new(
                "AUTH_FAILED",
                "Asset belongs to another connection",
            ));
        }
        if offset != pending.received {
            return Err(HostError::invalid("Asset chunk offset is not contiguous"));
        }
        let next = pending
            .received
            .checked_add(bytes.len())
            .ok_or_else(|| HostError::new("ASSET_TOO_LARGE", "Asset exceeds size limit"))?;
        if next > pending.expected_bytes || next > MAX_ASSET_BYTES {
            return Err(HostError::new(
                "ASSET_TOO_LARGE",
                "Asset exceeds size limit",
            ));
        }
        let mut file = OpenOptions::new()
            .append(true)
            .open(&pending.path)
            .map_err(|error| HostError::internal(format!("Failed to open asset chunk: {error}")))?;
        file.write_all(bytes).map_err(|error| {
            HostError::internal(format!("Failed to write asset chunk: {error}"))
        })?;
        file.sync_all()
            .map_err(|error| HostError::internal(format!("Failed to sync asset chunk: {error}")))?;
        pending.received = next;
        self.write_pending(&pending)
    }

    pub fn finish(&self, asset_id: &str, owner: &AssetOwner) -> HostResult<JsonValue> {
        validate_asset_id(asset_id)?;
        let pending = self.read_pending(asset_id)?;
        if pending.owner.connection_id != owner.connection_id {
            return Err(HostError::new(
                "AUTH_FAILED",
                "Asset belongs to another connection",
            ));
        }
        if pending.received != pending.expected_bytes {
            return Err(HostError::invalid("Asset is incomplete"));
        }
        let bytes = fs::read(&pending.path).map_err(|error| {
            HostError::internal(format!("Failed to read staged asset: {error}"))
        })?;
        sniff_mime(&pending.mime, &bytes)?;
        let digest = hex_encode(&sha256(&bytes));
        if let Some(expected) = &pending.expected_sha256 {
            if !crate::crypto::constant_time_eq(expected.as_bytes(), digest.as_bytes()) {
                return Err(HostError::invalid("Asset SHA-256 mismatch"));
            }
        }
        let final_path = self.root.join(format!("{asset_id}.asset"));
        if final_path.exists() {
            return Err(HostError::new(
                "DUPLICATE_REQUEST",
                "Asset already finalized",
            ));
        }
        fs::rename(&pending.path, &final_path)
            .map_err(|error| HostError::internal(format!("Failed to finalize asset: {error}")))?;
        set_permissions(&final_path, 0o600)?;
        let asset = JsonValue::object(vec![
            ("assetId".into(), JsonValue::from(asset_id)),
            ("name".into(), JsonValue::from(pending.name)),
            ("mime".into(), JsonValue::from(pending.mime)),
            (
                "bytes".into(),
                JsonValue::from(pending.expected_bytes as u64),
            ),
            ("sha256".into(), JsonValue::from(digest)),
            ("origin".into(), optional_json(pending.origin)),
            ("leaseId".into(), optional_json(pending.lease_id)),
            ("createdAt".into(), JsonValue::from(pending.created_at)),
            ("expiresAt".into(), JsonValue::from(pending.expires_at)),
        ]);
        let record = serde_record(&asset, &pending.owner, &final_path);
        atomic_write_json(&pending.metadata_path, &record)?;
        Ok(asset)
    }

    pub fn put(
        &self,
        owner: AssetOwner,
        name: &str,
        mime: &str,
        bytes: &[u8],
        origin: Option<&str>,
        lease_id: Option<&str>,
    ) -> HostResult<JsonValue> {
        if bytes.len() > MAX_ASSET_BYTES {
            return Err(HostError::new("ASSET_TOO_LARGE", "Asset exceeds 32 MiB"));
        }
        let digest = hex_encode(&sha256(bytes));
        let asset_id = self.begin(
            owner.clone(),
            name,
            mime,
            bytes.len(),
            Some(&digest),
            origin,
            lease_id,
        )?;
        self.append(&asset_id, 0, bytes, &owner)?;
        self.finish(&asset_id, &owner)
    }

    pub fn read(&self, asset_id: &str) -> HostResult<(JsonValue, Vec<u8>)> {
        validate_asset_id(asset_id)?;
        let record = self.read_record(asset_id)?;
        ensure_fresh(&record.asset)?;
        ensure_private_regular_file(&record.path)?;
        let bytes = fs::read(&record.path)
            .map_err(|error| HostError::internal(format!("Failed to read asset: {error}")))?;
        let expected = required_string(&record.asset, "sha256", 64)?;
        let actual = hex_encode(&sha256(&bytes));
        if !crate::crypto::constant_time_eq(expected.as_bytes(), actual.as_bytes()) {
            return Err(HostError::new(
                "AUTH_FAILED",
                "Asset integrity check failed",
            ));
        }
        Ok((record.asset, bytes))
    }

    pub fn read_chunk(
        &self,
        asset_id: &str,
        offset: usize,
        length: usize,
    ) -> HostResult<(JsonValue, Vec<u8>, bool)> {
        if length == 0 || length > 1024 * 1024 {
            return Err(HostError::invalid(
                "Asset chunk length must be in 1..=1048576",
            ));
        }
        let (asset, bytes) = self.read(asset_id)?;
        if offset > bytes.len() {
            return Err(HostError::invalid("Asset offset is out of range"));
        }
        let end = offset.saturating_add(length).min(bytes.len());
        Ok((asset, bytes[offset..end].to_vec(), end == bytes.len()))
    }

    pub fn delete(&self, asset_id: &str) -> HostResult<()> {
        validate_asset_id(asset_id)?;
        let asset_path = self.root.join(format!("{asset_id}.asset"));
        let metadata_path = self.root.join(format!("{asset_id}.json"));
        let pending_path = self.root.join(format!(".{asset_id}.part"));
        for path in [asset_path, metadata_path, pending_path] {
            match fs::symlink_metadata(&path) {
                Ok(metadata) => {
                    if !metadata.file_type().is_symlink() {
                        fs::remove_file(&path).map_err(|error| {
                            HostError::internal(format!("Failed to delete asset: {error}"))
                        })?;
                    }
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => {
                    return Err(HostError::internal(format!(
                        "Failed to inspect asset: {error}"
                    )))
                }
            }
        }
        Ok(())
    }

    pub fn cleanup_expired(&self) -> HostResult<()> {
        let now = now_ms();
        for entry in fs::read_dir(&self.root)
            .map_err(|error| HostError::internal(format!("Failed to list asset spool: {error}")))?
        {
            let entry = entry.map_err(|error| {
                HostError::internal(format!("Failed to read spool entry: {error}"))
            })?;
            let path = entry.path();
            if path.extension().and_then(|value| value.to_str()) != Some("json") {
                continue;
            }
            let bytes = match fs::read(&path) {
                Ok(bytes) => bytes,
                Err(_) => continue,
            };
            let value = match json::parse(&bytes) {
                Ok(value) => value,
                Err(_) => continue,
            };
            let data = value.get("data");
            let asset = data.and_then(|data| data.get("asset"));
            let record = asset.or(data);
            let expires_at = record
                .and_then(|record| record.get("expiresAt"))
                .and_then(JsonValue::as_i64)
                .unwrap_or(0);
            if expires_at <= now {
                if let Some(asset_id) = record
                    .and_then(|record| record.get("assetId"))
                    .and_then(JsonValue::as_str)
                {
                    let _ = self.delete(asset_id);
                }
            }
        }
        Ok(())
    }

    fn write_pending(&self, pending: &PendingAsset) -> HostResult<()> {
        atomic_write_json(&pending.metadata_path, &serde_pending(pending))
    }

    fn read_pending(&self, asset_id: &str) -> HostResult<PendingAsset> {
        let path = self.root.join(format!("{asset_id}.json"));
        let bytes = fs::read(&path)
            .map_err(|_| HostError::new("ASSET_NOT_FOUND", "Pending asset not found"))?;
        let value = json::parse(&bytes)?;
        if value.get("state").and_then(JsonValue::as_str) != Some("pending") {
            return Err(HostError::new("ASSET_NOT_FOUND", "Pending asset not found"));
        }
        let data = object_field(&value, "data")?;
        Ok(PendingAsset {
            asset_id: required_string(data, "assetId", 64)?,
            path: self.root.join(format!(".{asset_id}.part")),
            metadata_path: path,
            name: required_string(data, "name", 128)?,
            mime: required_string(data, "mime", 128)?,
            origin: optional_string(data, "origin", 2048)?,
            lease_id: optional_string(data, "leaseId", 128)?,
            expected_bytes: usize::try_from(required_u64(data, "expectedBytes")?)
                .map_err(|_| HostError::invalid("Asset size is out of range"))?,
            expected_sha256: optional_string(data, "expectedSha256", 64)?,
            received: usize::try_from(required_u64(data, "received")?)
                .map_err(|_| HostError::invalid("Asset size is out of range"))?,
            owner: AssetOwner {
                connection_id: required_string(data, "ownerConnectionId", 128)?,
                session_id: optional_string(data, "ownerSessionId", 256)?,
            },
            created_at: required_i64(data, "createdAt")?,
            expires_at: required_i64(data, "expiresAt")?,
        })
    }

    fn read_record(&self, asset_id: &str) -> HostResult<AssetRecord> {
        let path = self.root.join(format!("{asset_id}.json"));
        let metadata = fs::symlink_metadata(&path)
            .map_err(|_| HostError::new("ASSET_NOT_FOUND", "Asset not found"))?;
        if !metadata.file_type().is_file()
            || metadata.nlink() != 1
            || metadata.mode() & 0o777 != 0o600
        {
            return Err(HostError::new(
                "AUTH_FAILED",
                "Asset metadata must be a private regular file",
            ));
        }
        let bytes =
            fs::read(&path).map_err(|_| HostError::new("ASSET_NOT_FOUND", "Asset not found"))?;
        let value = json::parse(&bytes)?;
        if value.get("state").and_then(JsonValue::as_str) != Some("ready") {
            return Err(HostError::new("ASSET_NOT_FOUND", "Asset not found"));
        }
        let data = object_field(&value, "data")?;
        Ok(AssetRecord {
            asset: object_field(data, "asset")?.clone(),
            path: self.root.join(format!("{asset_id}.asset")),
            owner: AssetOwner {
                connection_id: required_string(data, "ownerConnectionId", 128)?,
                session_id: optional_string(data, "ownerSessionId", 256)?,
            },
        })
    }
}

fn serde_pending(pending: &PendingAsset) -> JsonValue {
    JsonValue::object(vec![
        ("state".into(), JsonValue::from("pending")),
        (
            "data".into(),
            JsonValue::object(vec![
                ("assetId".into(), JsonValue::from(pending.asset_id.clone())),
                ("name".into(), JsonValue::from(pending.name.clone())),
                ("mime".into(), JsonValue::from(pending.mime.clone())),
                ("origin".into(), optional_json(pending.origin.clone())),
                ("leaseId".into(), optional_json(pending.lease_id.clone())),
                (
                    "expectedBytes".into(),
                    JsonValue::from(pending.expected_bytes as u64),
                ),
                (
                    "expectedSha256".into(),
                    optional_json(pending.expected_sha256.clone()),
                ),
                ("received".into(), JsonValue::from(pending.received as u64)),
                (
                    "ownerConnectionId".into(),
                    JsonValue::from(pending.owner.connection_id.clone()),
                ),
                (
                    "ownerSessionId".into(),
                    optional_json(pending.owner.session_id.clone()),
                ),
                ("createdAt".into(), JsonValue::from(pending.created_at)),
                ("expiresAt".into(), JsonValue::from(pending.expires_at)),
            ]),
        ),
    ])
}

fn serde_record(asset: &JsonValue, owner: &AssetOwner, path: &Path) -> JsonValue {
    let _ = path;
    JsonValue::object(vec![
        ("state".into(), JsonValue::from("ready")),
        (
            "data".into(),
            JsonValue::object(vec![
                ("asset".into(), asset.clone()),
                (
                    "ownerConnectionId".into(),
                    JsonValue::from(owner.connection_id.clone()),
                ),
                (
                    "ownerSessionId".into(),
                    optional_json(owner.session_id.clone()),
                ),
            ]),
        ),
    ])
}

fn validate_metadata(
    name: &str,
    mime: &str,
    expected_bytes: usize,
    expected_sha256: Option<&str>,
    origin: Option<&str>,
    lease_id: Option<&str>,
) -> HostResult<()> {
    if name.is_empty() || name.len() > 128 {
        return Err(HostError::invalid("Asset name has invalid length"));
    }
    if ![
        "image/png",
        "image/jpeg",
        "image/webp",
        "application/pdf",
        "text/plain",
        "text/csv",
        "application/json",
    ]
    .contains(&mime)
    {
        return Err(HostError::new(
            "ASSET_TYPE_DENIED",
            "Asset MIME type is not allowed",
        ));
    }
    if expected_bytes > MAX_ASSET_BYTES {
        return Err(HostError::new("ASSET_TOO_LARGE", "Asset exceeds 32 MiB"));
    }
    if let Some(digest) = expected_sha256 {
        if digest.len() != 64 || !digest.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err(HostError::invalid(
                "Asset SHA-256 must be 64 hexadecimal characters",
            ));
        }
    }
    if origin
        .is_some_and(|value| value.len() > 2048 || value.contains('\n') || value.contains('\r'))
    {
        return Err(HostError::invalid("Asset origin is invalid"));
    }
    if lease_id.is_some_and(|value| value.is_empty() || value.len() > 128) {
        return Err(HostError::invalid("Asset lease ID is invalid"));
    }
    Ok(())
}

fn sniff_mime(expected: &str, bytes: &[u8]) -> HostResult<()> {
    let valid = match expected {
        "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg" => bytes.starts_with(&[0xff, 0xd8, 0xff]),
        "image/webp" => bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP",
        "application/pdf" => bytes.starts_with(b"%PDF-"),
        "text/plain" | "text/csv" | "application/json" => {
            std::str::from_utf8(bytes).is_ok() && !bytes.contains(&0)
        }
        _ => false,
    };
    if valid {
        Ok(())
    } else {
        Err(HostError::new(
            "ASSET_TYPE_DENIED",
            "Asset content does not match MIME type",
        ))
    }
}

fn sanitize_name(name: &str) -> String {
    let mut output = String::new();
    for character in name.chars() {
        if character == '/'
            || character == '\\'
            || character.is_control()
            || character == '\u{007f}'
        {
            output.push('_');
        } else {
            output.push(character);
        }
    }
    let output = output
        .trim()
        .trim_matches(|character| character == '.' || character == '_')
        .to_owned();
    if output.is_empty() {
        "asset".to_owned()
    } else {
        output.chars().take(128).collect()
    }
}

fn normalize_optional(value: Option<&str>) -> Option<String> {
    value.map(str::to_owned)
}

fn optional_json(value: Option<String>) -> JsonValue {
    value.map(JsonValue::from).unwrap_or(JsonValue::Null)
}

fn validate_asset_id(asset_id: &str) -> HostResult<()> {
    if asset_id.len() != 32 || !asset_id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(HostError::invalid("Invalid asset ID"));
    }
    Ok(())
}

fn ensure_fresh(asset: &JsonValue) -> HostResult<()> {
    let expires_at = asset
        .get("expiresAt")
        .and_then(JsonValue::as_i64)
        .ok_or_else(|| HostError::new("ASSET_NOT_FOUND", "Asset metadata is invalid"))?;
    if expires_at <= now_ms() {
        return Err(HostError::new("ASSET_EXPIRED", "Asset has expired"));
    }
    Ok(())
}

fn ensure_private_regular_file(path: &Path) -> HostResult<()> {
    let metadata = fs::symlink_metadata(path)
        .map_err(|_| HostError::new("ASSET_NOT_FOUND", "Asset file not found"))?;
    if !metadata.file_type().is_file() || metadata.nlink() != 1 {
        return Err(HostError::new(
            "AUTH_FAILED",
            "Asset must be a private regular file",
        ));
    }
    if metadata.mode() & 0o777 != 0o600 {
        return Err(HostError::new(
            "AUTH_FAILED",
            "Asset permissions are not 0600",
        ));
    }
    Ok(())
}

fn create_private_file(path: &Path) -> HostResult<()> {
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
        .map_err(|error| HostError::internal(format!("Failed to create private file: {error}")))?;
    set_permissions(path, 0o600)
}

fn set_permissions(path: &Path, mode: u32) -> HostResult<()> {
    fs::set_permissions(path, fs::Permissions::from_mode(mode))
        .map_err(|error| HostError::internal(format!("Failed to set private permissions: {error}")))
}

fn atomic_write_json(path: &Path, value: &JsonValue) -> HostResult<()> {
    let parent = path
        .parent()
        .ok_or_else(|| HostError::internal("Asset metadata path has no parent"))?;
    let temporary = parent.join(format!(".{}.tmp-{}", file_name(path), random_hex(4)?));
    create_private_file(&temporary)?;
    let mut file = File::create(&temporary).map_err(|error| {
        HostError::internal(format!("Failed to create metadata temp file: {error}"))
    })?;
    file.write_all(value.to_string().as_bytes())
        .map_err(|error| HostError::internal(format!("Failed to write metadata: {error}")))?;
    file.sync_all()
        .map_err(|error| HostError::internal(format!("Failed to sync metadata: {error}")))?;
    fs::rename(&temporary, path)
        .map_err(|error| HostError::internal(format!("Failed to publish metadata: {error}")))?;
    set_permissions(path, 0o600)
}

fn file_name(path: &Path) -> String {
    path.file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned()
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

fn object_field<'a>(value: &'a JsonValue, key: &str) -> HostResult<&'a JsonValue> {
    value
        .get(key)
        .ok_or_else(|| HostError::invalid(format!("Missing metadata field {key}")))
}

fn required_string(object: &JsonValue, key: &str, max: usize) -> HostResult<String> {
    let value = object
        .get(key)
        .and_then(JsonValue::as_str)
        .ok_or_else(|| HostError::invalid(format!("Invalid metadata field {key}")))?;
    if value.is_empty() || value.len() > max {
        return Err(HostError::invalid(format!("Invalid metadata field {key}")));
    }
    Ok(value.to_owned())
}

fn optional_string(object: &JsonValue, key: &str, max: usize) -> HostResult<Option<String>> {
    match object.get(key) {
        None | Some(JsonValue::Null) => Ok(None),
        Some(_) => required_string(object, key, max).map(Some),
    }
}

fn required_u64(object: &JsonValue, key: &str) -> HostResult<u64> {
    object
        .get(key)
        .and_then(JsonValue::as_u64)
        .ok_or_else(|| HostError::invalid(format!("Invalid metadata field {key}")))
}

fn required_i64(object: &JsonValue, key: &str) -> HostResult<i64> {
    object
        .get(key)
        .and_then(JsonValue::as_i64)
        .ok_or_else(|| HostError::invalid(format!("Invalid metadata field {key}")))
}

pub fn encode_base64(bytes: &[u8]) -> String {
    base64_encode(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn test_dir() -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "dsh-assets-{}-{}",
            std::process::id(),
            random_hex(4).unwrap()
        ));
        fs::create_dir_all(&path).unwrap();
        path
    }

    #[test]
    fn spool_round_trip_has_private_permissions_and_hash() {
        let dir = test_dir();
        let spool = AssetSpool::new(&dir).unwrap();
        let owner = AssetOwner {
            connection_id: "c1".into(),
            session_id: Some("s1".into()),
        };
        let png = b"\x89PNG\r\n\x1a\nrest";
        let asset = spool
            .put(owner.clone(), "../shot.png", "image/png", png, None, None)
            .unwrap();
        let asset_id = asset.get("assetId").unwrap().as_str().unwrap();
        assert_eq!(asset.get("name").unwrap().as_str().unwrap(), "shot.png");
        let (_, bytes) = spool.read(asset_id).unwrap();
        assert_eq!(bytes, png);
        let metadata = fs::metadata(dir.join(format!("{asset_id}.asset"))).unwrap();
        assert_eq!(metadata.mode() & 0o777, 0o600);
        spool.delete(asset_id).unwrap();
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn rejects_mime_mismatch_and_non_contiguous_chunks() {
        let dir = test_dir();
        let spool = AssetSpool::new(&dir).unwrap();
        let owner = AssetOwner {
            connection_id: "c1".into(),
            session_id: None,
        };
        assert_eq!(
            spool
                .put(owner.clone(), "x.png", "image/png", b"not png", None, None)
                .unwrap_err()
                .code,
            "ASSET_TYPE_DENIED"
        );
        let id = spool
            .begin(owner.clone(), "x.png", "image/png", 10, None, None, None)
            .unwrap();
        assert!(spool.append(&id, 1, b"a", &owner).is_err());
        spool.append(&id, 0, b"\x89PNG\r\n\x1a\n", &owner).unwrap();
        assert!(spool.finish(&id, &owner).is_err());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn expired_assets_are_removed() {
        let dir = test_dir();
        let spool = AssetSpool::new(&dir).unwrap();
        let owner = AssetOwner {
            connection_id: "c1".into(),
            session_id: None,
        };
        let png = b"\x89PNG\r\n\x1a\nrest";
        let asset = spool
            .put(owner, "x.png", "image/png", png, None, None)
            .unwrap();
        let id = asset.get("assetId").unwrap().as_str().unwrap();
        let metadata_path = dir.join(format!("{id}.json"));
        let mut value = json::parse(&fs::read(&metadata_path).unwrap()).unwrap();
        if let JsonValue::Object(entries) = &mut value {
            if let Some((_, JsonValue::Object(data))) =
                entries.iter_mut().find(|(key, _)| key == "data")
            {
                if let Some((_, JsonValue::Object(asset))) =
                    data.iter_mut().find(|(key, _)| key == "asset")
                {
                    for (key, value) in asset {
                        if key == "expiresAt" {
                            *value = JsonValue::from(
                                now_ms() - Duration::from_secs(1).as_millis() as i64,
                            );
                        }
                    }
                }
            }
        }
        fs::write(&metadata_path, value.to_string()).unwrap();
        spool.cleanup_expired().unwrap();
        assert!(!dir.join(format!("{id}.asset")).exists());
        fs::remove_dir_all(dir).unwrap();
    }
}
