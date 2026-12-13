import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { ERROR_CODES, fail, throwIfAborted } from './errors.js'

const ALLOWED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp'])

function safeName(name) {
  const base = path.basename(String(name ?? 'agent-browser.jpg'))
    .replace(/[\u0000-\u001f\u007f/\\]/gu, '_')
    .slice(0, 128)
  return base || 'agent-browser.jpg'
}

function detectMime(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  return null
}

function isInside(rootDir, filePath) {
  return path.dirname(path.resolve(filePath)) === path.resolve(rootDir)
}

export class AssetStore {
  constructor({ rootDir, maxBytes = 32 * 1024 * 1024, ttlMs = 15 * 60 * 1000 } = {}) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new TypeError('AssetStore maxBytes must be a positive safe integer')
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new TypeError('AssetStore ttlMs must be a positive safe integer')
    this.rootDir = rootDir
    this.maxBytes = maxBytes
    this.ttlMs = ttlMs
    this.records = new Map()
    this.totalBytes = 0
    this.queue = Promise.resolve()
  }

  enqueue(operation) {
    const result = this.queue.then(operation, operation)
    this.queue = result.then(() => {}, () => {})
    return result
  }

  async init() {
    if (!this.rootDir) throw new TypeError('AssetStore requires rootDir')
    await fs.mkdir(this.rootDir, { recursive: true, mode: 0o700 })
    await this.reconcile()
  }

  async reconcile() {
    this.records.clear()
    this.totalBytes = 0
    const entries = await fs.readdir(this.rootDir, { withFileTypes: true })
    for (const entry of entries) {
      const filePath = path.join(this.rootDir, entry.name)
      if (entry.isSymbolicLink()) {
        await fs.rm(filePath, { force: true }).catch(() => {})
        continue
      }
      if (!entry.isFile()) continue
      let stat
      try {
        stat = await fs.lstat(filePath)
      } catch {
        continue
      }
      if (stat.size === 0 || stat.size > this.maxBytes || stat.mtimeMs + this.ttlMs <= Date.now()) {
        await fs.rm(filePath, { force: true }).catch(() => {})
        continue
      }
      let bytes
      try {
        bytes = await fs.readFile(filePath)
      } catch {
        await fs.rm(filePath, { force: true }).catch(() => {})
        continue
      }
      const mime = detectMime(bytes)
      if (!mime || bytes.length !== stat.size) {
        await fs.rm(filePath, { force: true }).catch(() => {})
        continue
      }
      await fs.chmod(filePath, 0o600).catch(() => {})
      const asset = {
        assetId: entry.name,
        name: entry.name,
        mime,
        bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        createdAt: stat.mtimeMs,
        expiresAt: stat.mtimeMs + this.ttlMs,
        path: filePath,
      }
      this.records.set(entry.name, { asset, filePath, lastAccessAt: stat.mtimeMs })
      this.totalBytes += bytes.length
    }
    await this.sweepInternal(Date.now())
    await this.enforceBudget(0)
  }

  async sweepInternal(now) {
    for (const [assetId, record] of this.records) {
      if (record.asset.expiresAt <= now) await this.deleteInternal(assetId)
    }
  }

  async enforceBudget(incomingBytes = 0) {
    const candidates = [...this.records.values()].sort((left, right) =>
      (left.lastAccessAt ?? left.asset.createdAt) - (right.lastAccessAt ?? right.asset.createdAt))
    for (const record of candidates) {
      if (this.totalBytes + incomingBytes <= this.maxBytes) break
      await this.deleteInternal(record.asset.assetId)
    }
  }

  async deleteInternal(assetId) {
    const record = this.records.get(assetId)
    if (!record) return false
    if (!isInside(this.rootDir, record.filePath)) fail(ERROR_CODES.INTERNAL, 'Asset path escaped the asset directory')
    this.records.delete(assetId)
    this.totalBytes = Math.max(0, this.totalBytes - record.asset.bytes)
    await fs.rm(record.filePath, { force: true }).catch(() => {})
    return true
  }

  put({ data, mime, name, origin, sessionId }, signal) {
    return this.enqueue(async () => {
      throwIfAborted(signal)
      if (!Buffer.isBuffer(data) && !(data instanceof Uint8Array)) {
        fail(ERROR_CODES.INVALID_ARGUMENT, 'Asset data must be bytes')
      }
      const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data)
      if (bytes.length === 0 || bytes.length > this.maxBytes) {
        fail(ERROR_CODES.INVALID_ARGUMENT, `Asset size must be in [1, ${this.maxBytes}]`)
      }
      if (!ALLOWED_MIME.has(mime)) fail(ERROR_CODES.INVALID_ARGUMENT, `Unsupported asset MIME: ${mime}`)
      await this.sweepInternal(Date.now())
      await this.enforceBudget(bytes.length)
      throwIfAborted(signal)
      const assetId = randomUUID()
      const filePath = path.join(this.rootDir, assetId)
      let handle
      try {
        handle = await fs.open(filePath, 'wx', 0o600)
        await handle.writeFile(bytes)
        await handle.sync()
        throwIfAborted(signal)
      } catch (error) {
        await handle?.close().catch(() => {})
        await fs.rm(filePath, { force: true }).catch(() => {})
        throw error
      } finally {
        await handle?.close().catch(() => {})
      }
      const now = Date.now()
      const asset = {
        assetId,
        name: safeName(name),
        mime,
        bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        createdAt: now,
        expiresAt: now + this.ttlMs,
        path: filePath,
        ...(origin ? { origin } : {}),
        ...(sessionId ? { sessionId } : {}),
      }
      this.records.set(assetId, { asset, filePath, lastAccessAt: now })
      this.totalBytes += bytes.length
      return { asset, bytes, path: filePath, mime, expiresAt: asset.expiresAt }
    })
  }

  async get(assetId, signal) {
    throwIfAborted(signal)
    const record = this.records.get(assetId)
    if (!record) fail(ERROR_CODES.INVALID_ARGUMENT, 'Unknown asset')
    if (record.asset.expiresAt <= Date.now()) {
      await this.delete(assetId)
      fail(ERROR_CODES.INVALID_ARGUMENT, 'Asset expired')
    }
    const bytes = await fs.readFile(record.filePath)
    throwIfAborted(signal)
    record.lastAccessAt = Date.now()
    return bytes
  }

  delete(assetId) {
    return this.enqueue(() => this.deleteInternal(assetId))
  }

  sweep(now = Date.now()) {
    return this.enqueue(async () => {
      await this.sweepInternal(now)
      await this.enforceBudget(0)
    })
  }

  close() {
    return this.enqueue(async () => {
      for (const assetId of [...this.records.keys()]) await this.deleteInternal(assetId)
      const entries = await fs.readdir(this.rootDir, { withFileTypes: true }).catch(() => [])
      for (const entry of entries) {
        if (entry.isFile() || entry.isSymbolicLink()) {
          await fs.rm(path.join(this.rootDir, entry.name), { force: true }).catch(() => {})
        }
      }
      this.totalBytes = 0
    })
  }
}
