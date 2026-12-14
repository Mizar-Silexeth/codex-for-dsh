var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __esm = (fn, res, err) => function __init() {
  if (err) throw err[0];
  try {
    return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
  } catch (e) {
    throw err = [e], e;
  }
};
var __export = (target, all) => {
  for (var name2 in all)
    __defProp(target, name2, { get: all[name2], enumerable: true });
};

// packages/host/src/errors.js
function fail(code, message, details) {
  throw new HostError(code, message, details);
}
function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  throw new HostError(ERROR_CODES.CANCELLED, "Operation cancelled", { cause: signal.reason });
}
function asHostError(error) {
  if (error instanceof HostError) return error;
  return new HostError(ERROR_CODES.INTERNAL, "Operation failed", { cause: error });
}
function publicErrorMessage(code) {
  return PUBLIC_MESSAGES[code] ?? PUBLIC_MESSAGES[ERROR_CODES.INTERNAL];
}
var HostError, ERROR_CODES, PUBLIC_MESSAGES;
var init_errors = __esm({
  "packages/host/src/errors.js"() {
    HostError = class extends Error {
      constructor(code, message, details = {}) {
        super(message);
        this.name = "HostError";
        this.code = code;
        this.details = details;
      }
    };
    ERROR_CODES = Object.freeze({
      INVALID_ARGUMENT: "INVALID_ARGUMENT",
      SESSION_NOT_LIVE: "SESSION_NOT_LIVE",
      SESSION_EXISTS: "SESSION_EXISTS",
      USER_CONTROL: "USER_CONTROL",
      APPROVAL_REQUIRED: "APPROVAL_REQUIRED",
      APPROVAL_REJECTED: "APPROVAL_REJECTED",
      APPROVAL_EXPIRED: "APPROVAL_EXPIRED",
      APPROVAL_REPLAYED: "APPROVAL_REPLAYED",
      APPROVAL_MISMATCH: "APPROVAL_MISMATCH",
      ORIGIN_DENIED: "ORIGIN_DENIED",
      // 批过之后页面自己换了 origin（与「从没批过」的 ORIGIN_DENIED 分家，见 docs/ORIGIN-C-20261214.md）。
      ORIGIN_CHANGED: "ORIGIN_CHANGED",
      NAVIGATION_BLOCKED: "NAVIGATION_BLOCKED",
      NAVIGATION_TIMEOUT: "NAVIGATION_TIMEOUT",
      STALE_SNAPSHOT: "STALE_SNAPSHOT",
      NODE_NOT_FOUND: "NODE_NOT_FOUND",
      CREDENTIAL_VISIBLE: "CREDENTIAL_VISIBLE",
      // R1（d01）：live 帧缺失时必须可区分地失败，不得静默回退成静态截图。
      // 与 CDP_ERROR 分家的理由：调用方要能据此判定"这次没拿到实时画面"是**能力事实**而非浏览器故障。
      NO_LIVE_SCREENCAST_FRAME: "NO_LIVE_SCREENCAST_FRAME",
      INPUT_BLOCKED: "INPUT_BLOCKED",
      CDP_ERROR: "CDP_ERROR",
      BROWSER_UNAVAILABLE: "BROWSER_UNAVAILABLE",
      BROWSER_CRASHED: "BROWSER_CRASHED",
      FIREWALL_UNAVAILABLE: "FIREWALL_UNAVAILABLE",
      CONNECTION_LOST: "CONNECTION_LOST",
      SLOW_CLIENT: "SLOW_CLIENT",
      CANCELLED: "CANCELLED",
      INTERNAL: "INTERNAL"
    });
    PUBLIC_MESSAGES = Object.freeze({
      [ERROR_CODES.INVALID_ARGUMENT]: "Invalid arguments",
      [ERROR_CODES.SESSION_NOT_LIVE]: "Session is not live",
      [ERROR_CODES.SESSION_EXISTS]: "Session already exists",
      [ERROR_CODES.USER_CONTROL]: "The user currently controls this page",
      [ERROR_CODES.APPROVAL_REQUIRED]: "Origin approval is required",
      [ERROR_CODES.APPROVAL_REJECTED]: "Origin approval was rejected",
      [ERROR_CODES.APPROVAL_EXPIRED]: "Origin approval has expired",
      [ERROR_CODES.APPROVAL_REPLAYED]: "Origin approval has already been used",
      [ERROR_CODES.APPROVAL_MISMATCH]: "Origin approval does not match this request",
      [ERROR_CODES.ORIGIN_DENIED]: "The requested origin is not allowed",
      [ERROR_CODES.ORIGIN_CHANGED]: "The page moved to a different origin after it was approved; re-approve before acting",
      [ERROR_CODES.NAVIGATION_BLOCKED]: "Navigation was blocked by policy",
      [ERROR_CODES.NAVIGATION_TIMEOUT]: "Navigation timed out",
      [ERROR_CODES.STALE_SNAPSHOT]: "The snapshot is stale; capture a fresh snapshot",
      [ERROR_CODES.NODE_NOT_FOUND]: "The snapshot node is no longer available",
      [ERROR_CODES.CREDENTIAL_VISIBLE]: "Screenshot blocked because sensitive fields are visible or could not be ruled out",
      [ERROR_CODES.NO_LIVE_SCREENCAST_FRAME]: "No live screencast frame is available; the capture was refused instead of falling back to a static screenshot",
      [ERROR_CODES.INPUT_BLOCKED]: "This input is blocked",
      [ERROR_CODES.CDP_ERROR]: "The browser command failed",
      [ERROR_CODES.BROWSER_UNAVAILABLE]: "The browser is unavailable",
      [ERROR_CODES.BROWSER_CRASHED]: "The browser crashed",
      [ERROR_CODES.FIREWALL_UNAVAILABLE]: "The required process firewall is unavailable or failed verification",
      [ERROR_CODES.CONNECTION_LOST]: "The browser connection was lost",
      [ERROR_CODES.SLOW_CLIENT]: "The client is too slow",
      [ERROR_CODES.CANCELLED]: "Operation cancelled",
      [ERROR_CODES.INTERNAL]: "Operation failed"
    });
  }
});

// packages/host/src/firewall-slots.js
var firewall_slots_exports = {};
__export(firewall_slots_exports, {
  FIREWALL_ANCHOR: () => FIREWALL_ANCHOR,
  FIREWALL_LOCK_ROOT: () => FIREWALL_LOCK_ROOT,
  FIREWALL_MANIFEST_VERSION: () => FIREWALL_MANIFEST_VERSION,
  FIREWALL_ROOT: () => FIREWALL_ROOT,
  FirewallSlotAllocator: () => FirewallSlotAllocator,
  cleanupStaleFirewallReclaimGuards: () => cleanupStaleFirewallReclaimGuards,
  createFirewallLockBackend: () => createFirewallLockBackend,
  loadFirewallManifest: () => loadFirewallManifest,
  renderPfRules: () => renderPfRules,
  validateFirewallManifest: () => validateFirewallManifest
});
import { createHash as createHash3, randomUUID as randomUUID3 } from "node:crypto";
import { execFile as execFileCallback } from "node:child_process";
import fsPromises from "node:fs/promises";
import os3 from "node:os";
import path4 from "node:path";
import { promisify as promisify2 } from "node:util";
function firewallError(message, details = {}) {
  return new HostError(ERROR_CODES.FIREWALL_UNAVAILABLE, message, details);
}
function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
function assertExactKeys(value, expected, label) {
  if (!isPlainObject(value)) throw firewallError(`${label} must be an object`);
  const expectedSet = new Set(expected);
  const unknown = Object.keys(value).filter((key) => !expectedSet.has(key));
  if (unknown.length > 0) {
    throw firewallError(`${label} contains unknown field(s): ${unknown.sort().join(", ")}`);
  }
  for (const key of expected) {
    if (!Object.hasOwn(value, key)) throw firewallError(`${label} is missing required field ${key}`);
  }
}
function assertSafeAbsolutePath(value, label) {
  if (typeof value !== "string" || value.length === 0 || path4.posix.isAbsolute(value) !== true) {
    throw firewallError(`${label} must be an absolute path`);
  }
  if (value.includes("\0") || value.split("/").includes("..") || value.includes("\\")) {
    throw firewallError(`${label} must be a normalized absolute path without traversal`);
  }
  if (path4.posix.normalize(value) !== value) {
    throw firewallError(`${label} must be a normalized absolute path`);
  }
}
function assertFixedPath(value, expected, label) {
  assertSafeAbsolutePath(value, label);
  if (value !== expected) throw firewallError(`${label} must be ${expected}`);
}
function normalizeHostGids(hostGids, { allowEmpty = false } = {}) {
  let values;
  if (hostGids instanceof Set) {
    values = [...hostGids];
  } else if (Array.isArray(hostGids)) {
    values = [...hostGids];
  } else if (isPlainObject(hostGids)) {
    values = [hostGids.real, hostGids.effective, hostGids.saved, hostGids.realGid, hostGids.effectiveGid, hostGids.savedGid].filter((value) => value !== void 0 && value !== null);
  } else {
    throw firewallError("hostGids must be a Set, array, or real/effective/saved gid object");
  }
  const normalized = /* @__PURE__ */ new Set();
  for (const value of values) {
    if (!Number.isSafeInteger(value) || value < 0 || value > 4294967295) {
      throw firewallError("hostGids entries must be unsigned 32-bit integers");
    }
    normalized.add(value);
  }
  if (!allowEmpty && normalized.size === 0) throw firewallError("hostGids must contain at least one gid");
  return normalized;
}
function assertGid(value, label) {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_GID) {
    throw firewallError(`${label} must be an integer in [1, ${MAX_GID}]`);
  }
}
function assertProxyPort(value, label) {
  if (!Number.isSafeInteger(value) || value < MIN_PROXY_PORT || value > MAX_PROXY_PORT) {
    throw firewallError(`${label} must be an integer in [${MIN_PROXY_PORT}, ${MAX_PROXY_PORT}]`);
  }
}
function validateManifestStructure(manifest) {
  assertExactKeys(manifest, MANIFEST_KEYS, "firewall manifest");
  if (manifest.version !== FIREWALL_MANIFEST_VERSION) {
    throw firewallError(`firewall manifest version must be ${FIREWALL_MANIFEST_VERSION}`);
  }
  if (manifest.anchor !== FIREWALL_ANCHOR) throw firewallError(`firewall manifest anchor must be ${FIREWALL_ANCHOR}`);
  assertFixedPath(manifest.fwctl, path4.join(FIREWALL_ROOT, "fwctl"), "firewall manifest fwctl");
  assertFixedPath(manifest.gidcheck, path4.join(FIREWALL_ROOT, "gidcheck"), "firewall manifest gidcheck");
  assertFixedPath(manifest.allowlist, path4.join(FIREWALL_ROOT, "chromium-allowlist.txt"), "firewall manifest allowlist");
  if (!Array.isArray(manifest.slots) || manifest.slots.length === 0) {
    throw firewallError("firewall manifest slots must be a non-empty array");
  }
  const seen = { id: /* @__PURE__ */ new Set(), group: /* @__PURE__ */ new Set(), gid: /* @__PURE__ */ new Set(), proxyPort: /* @__PURE__ */ new Set(), launcher: /* @__PURE__ */ new Set() };
  for (const [index, slot] of manifest.slots.entries()) {
    const label = `firewall manifest slots[${index}]`;
    assertExactKeys(slot, SLOT_KEYS, label);
    if (typeof slot.id !== "string" || !ID_PATTERN.test(slot.id)) {
      throw firewallError(`${label}.id must be a lowercase safe identifier`);
    }
    if (typeof slot.group !== "string" || !GROUP_PATTERN.test(slot.group)) {
      throw firewallError(`${label}.group must be a safe group name`);
    }
    assertGid(slot.gid, `${label}.gid`);
    assertProxyPort(slot.proxyPort, `${label}.proxyPort`);
    assertSafeAbsolutePath(slot.launcher, `${label}.launcher`);
    if (typeof slot.launcherSha256 !== "string" || !SHA256_PATTERN.test(slot.launcherSha256)) {
      throw firewallError(`${label}.launcherSha256 must be 64 hexadecimal characters`);
    }
    for (const field of ["id", "group", "gid", "proxyPort", "launcher"]) {
      if (seen[field].has(slot[field])) {
        const label2 = field === "proxyPort" ? "port" : field;
        throw firewallError(`duplicate slot ${label2}: ${slot[field]}`);
      }
      seen[field].add(slot[field]);
    }
  }
  for (const slot of manifest.slots) {
    assertFixedPath(
      slot.launcher,
      path4.join(FIREWALL_ROOT, "slots", slot.id, "chromium-launcher"),
      `launcher for slot ${slot.id}`
    );
  }
  return manifest;
}
function validateManifest(manifest, hostGids, { allowEmptyHostGids = false } = {}) {
  validateManifestStructure(manifest);
  const normalizedHostGids = normalizeHostGids(hostGids, { allowEmpty: allowEmptyHostGids });
  for (const slot of manifest.slots) {
    if (normalizedHostGids.has(slot.gid)) {
      throw firewallError(`slot ${slot.id} gid ${slot.gid} conflicts with a Host gid`);
    }
  }
}
function deepFreeze(value) {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}
function cloneManifest(manifest) {
  return deepFreeze(structuredClone(manifest));
}
async function verifyFirewallInstallation(manifest, fs5 = fsPromises) {
  const verifyDirectory = async (directoryPath, label) => {
    let stat;
    try {
      stat = await fs5.lstat(directoryPath);
    } catch (error) {
      throw firewallError(`${label} directory is missing or cannot be inspected: ${directoryPath}`, { cause: error });
    }
    if (typeof stat.isSymbolicLink === "function" && stat.isSymbolicLink()) {
      throw firewallError(`${label} directory must not be a symlink: ${directoryPath}`);
    }
    if (typeof stat.isDirectory !== "function" || !stat.isDirectory()) {
      throw firewallError(`${label} must be a real directory: ${directoryPath}`);
    }
    if (stat.uid !== 0) throw firewallError(`${label} directory owner must be uid 0: ${directoryPath}`);
    if (!Number.isSafeInteger(stat.mode) || (stat.mode & 18) !== 0) {
      throw firewallError(`${label} directory must not be group/world-writable: ${directoryPath}`);
    }
    let realPath;
    try {
      realPath = await fs5.realpath(directoryPath);
    } catch (error) {
      throw firewallError(`${label} directory realpath cannot be resolved: ${directoryPath}`, { cause: error });
    }
    if (path4.resolve(realPath) !== path4.resolve(directoryPath)) {
      throw firewallError(`${label} directory resolves outside its validated path: ${directoryPath}`);
    }
  };
  const verifyFile = async (filePath, label, mode) => {
    let stat;
    try {
      stat = await fs5.lstat(filePath);
    } catch (error) {
      throw firewallError(`${label} is missing or cannot be inspected: ${filePath}`, { cause: error });
    }
    if (typeof stat.isSymbolicLink === "function" && stat.isSymbolicLink()) {
      throw firewallError(`${label} must not be a symlink: ${filePath}`);
    }
    if (typeof stat.isFile !== "function" || !stat.isFile()) {
      throw firewallError(`${label} must be a regular file: ${filePath}`);
    }
    if (stat.uid !== 0) throw firewallError(`${label} owner must be uid 0: ${filePath}`);
    if (!Number.isSafeInteger(stat.mode) || (stat.mode & 4095) !== mode) {
      throw firewallError(`${label} mode must be ${mode.toString(8)}: ${filePath}`);
    }
    let realPath;
    try {
      realPath = await fs5.realpath(filePath);
    } catch (error) {
      throw firewallError(`${label} realpath cannot be resolved: ${filePath}`, { cause: error });
    }
    if (path4.resolve(realPath) !== path4.resolve(filePath)) {
      throw firewallError(`${label} resolves outside its validated path: ${filePath}`);
    }
  };
  await verifyDirectory(FIREWALL_ROOT, "firewall root");
  await verifyDirectory(path4.join(FIREWALL_ROOT, "slots"), "firewall slots");
  await verifyFile(manifest.fwctl, "fwctl helper", HELPER_MODE);
  await verifyFile(manifest.gidcheck, "gidcheck helper", HELPER_MODE);
  await verifyFile(manifest.allowlist, "Chromium allowlist", ALLOWLIST_MODE);
  return true;
}
function publicSlot(slot) {
  return Object.freeze({
    id: slot.id,
    group: slot.group,
    gid: slot.gid,
    proxyPort: slot.proxyPort,
    launcher: slot.launcher,
    launcherSha256: slot.launcherSha256
  });
}
function sameSlot(left, right) {
  return SLOT_KEYS.every((key) => left?.[key] === right[key]);
}
function assertSessionId(sessionId) {
  if (typeof sessionId !== "string" || sessionId.length === 0 || sessionId.length > 256 || sessionId.includes("\0")) {
    throw firewallError("sessionId must be a non-empty string of at most 256 characters");
  }
}
function isLockBusy(error) {
  return error?.details?.reason === "locked" || error?.code === "FIREWALL_LOCKED";
}
function lockedError(message, details = {}) {
  return firewallError(message, { ...details, reason: "locked" });
}
function defaultIsPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === "ESRCH") return false;
    if (error?.code === "EPERM") return true;
    throw error;
  }
}
async function gidcheckAllowsReclaim(gidcheckPath, gid, execFile3 = execFileAsync2) {
  let result;
  try {
    result = await execFile3(gidcheckPath, ["--gid", String(gid), "--json"], { timeout: 1e4, maxBuffer: 1024 * 1024 });
  } catch (error) {
    throw firewallError(`gidcheck --gid ${gid} failed; refusing stale reclaim`, { cause: error });
  }
  let report;
  try {
    report = JSON.parse(String(result?.stdout ?? ""));
  } catch (error) {
    throw firewallError(`gidcheck --gid ${gid} returned invalid JSON; refusing stale reclaim`, { cause: error });
  }
  if (report?.ok !== true || report.expected_gid !== gid || !Array.isArray(report.processes) || report.processes.length !== 0 || report.unverifiable_pids !== 0) {
    throw firewallError(`gidcheck --gid ${gid} reports live processes, unverifiable pids, or no clear verdict; refusing stale reclaim`);
  }
  return true;
}
function createFirewallLockBackend({
  root = FIREWALL_LOCK_ROOT,
  fs: fs5 = fsPromises,
  pid = process.pid,
  uid = process.getuid(),
  now = () => Date.now(),
  isPidAlive = defaultIsPidAlive,
  canReclaim,
  execFile: execFile3 = execFileAsync2,
  maintenanceLock
} = {}) {
  assertSafeAbsolutePath(root, "firewall lock root");
  if (!fs5 || typeof fs5.mkdir !== "function" || typeof fs5.lstat !== "function" || typeof fs5.readdir !== "function" || typeof fs5.readFile !== "function" || typeof fs5.writeFile !== "function" || typeof fs5.unlink !== "function" || typeof fs5.rmdir !== "function" || typeof fs5.rename !== "function") {
    throw firewallError("firewall lock fs dependency must provide mkdir, lstat, readdir, readFile, writeFile, unlink, rmdir, and rename");
  }
  if (!Number.isSafeInteger(pid) || pid <= 1) throw firewallError("firewall lock pid must be a positive integer greater than 1");
  if (!Number.isSafeInteger(uid) || uid < 0) throw firewallError("firewall lock uid must be an unsigned integer");
  if (typeof now !== "function" || typeof isPidAlive !== "function" || typeof canReclaim !== "function" || typeof execFile3 !== "function") {
    throw firewallError("firewall lock now/isPidAlive/canReclaim/execFile dependencies must be functions");
  }
  if (maintenanceLock !== void 0 && typeof maintenanceLock.acquire !== "function") {
    throw firewallError("firewall maintenanceLock dependency must provide acquire");
  }
  const maintenanceLockPath = path4.join(root, ".maintenance.shlock");
  const effectiveMaintenanceLock = maintenanceLock ?? {
    async acquire() {
      try {
        await execFile3("/usr/bin/shlock", ["-p", String(pid), "-f", maintenanceLockPath], { timeout: 1e4, maxBuffer: 1024 * 1024 });
      } catch (error) {
        throw lockedError(`firewall maintenance lock is already held or unavailable: ${maintenanceLockPath}`, { cause: error });
      }
      return async () => {
        try {
          await fs5.unlink(maintenanceLockPath);
        } catch (error) {
          if (error?.code !== "ENOENT") throw firewallError(`unable to release firewall maintenance lock ${maintenanceLockPath}`, { cause: error });
        }
      };
    }
  };
  const withMaintenanceLock = async (operation) => {
    const release2 = await effectiveMaintenanceLock.acquire();
    try {
      return await operation();
    } finally {
      await release2();
    }
  };
  const lockPathFor = (slotId) => {
    if (typeof slotId !== "string" || !ID_PATTERN.test(slotId)) throw firewallError("firewall lock slotId must be a safe identifier");
    return path4.join(root, `${slotId}.lock`);
  };
  const verifyDirectory = async (directoryPath, label) => {
    let stat;
    try {
      stat = await fs5.lstat(directoryPath);
    } catch (error) {
      throw firewallError(`${label} directory is missing or cannot be inspected: ${directoryPath}`, { cause: error });
    }
    if (typeof stat.isSymbolicLink === "function" && stat.isSymbolicLink()) {
      throw firewallError(`${label} directory must not be a symlink: ${directoryPath}`);
    }
    if (typeof stat.isDirectory !== "function" || !stat.isDirectory()) {
      throw firewallError(`${label} must be a real directory: ${directoryPath}`);
    }
    if (stat.uid !== uid) throw firewallError(`${label} owner must be uid ${uid}: ${directoryPath}`);
    if (!Number.isSafeInteger(stat.mode) || (stat.mode & 4095) !== 448) {
      throw firewallError(`${label} mode must be 700: ${directoryPath}`);
    }
    return stat;
  };
  const maintenancePath = path4.join(root, ".maintenance");
  const assertNoMaintenance = async () => {
    if (await recoverStaleMaintenance()) return;
    try {
      await fs5.lstat(maintenancePath);
    } catch (error) {
      if (error?.code === "ENOENT") return;
      throw firewallError(`unable to inspect firewall maintenance guard ${maintenancePath}`, { cause: error });
    }
    throw lockedError(`firewall lock maintenance is in progress: ${maintenancePath}`);
  };
  const readOwner = async (lockPath, slotId, expectedPath = lockPath) => {
    const ownerPath = path4.join(lockPath, "owner.json");
    let text;
    try {
      text = await fs5.readFile(ownerPath, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      throw firewallError(`unable to read firewall lock owner ${ownerPath}`, { cause: error });
    }
    let owner;
    try {
      owner = JSON.parse(text);
    } catch (error) {
      throw lockedError(`firewall lock owner is invalid JSON: ${ownerPath}`, { cause: error });
    }
    assertExactKeys(owner, OWNER_KEYS, "firewall lock owner");
    if (owner.path !== expectedPath || owner.slotId !== slotId || !Number.isSafeInteger(owner.pid) || owner.pid <= 1 || typeof owner.sessionId !== "string" || owner.sessionId.length === 0 || owner.sessionId.length > 256 || owner.sessionId.includes("\0") || !Number.isSafeInteger(owner.time) || owner.time < 0 || typeof owner.token !== "string" || !TOKEN_PATTERN.test(owner.token)) {
      throw lockedError(`firewall lock owner metadata is inconsistent: ${ownerPath}`);
    }
    return owner;
  };
  const recoverStaleMaintenance = async () => {
    try {
      await fs5.lstat(maintenancePath);
    } catch (error) {
      if (error?.code === "ENOENT") return false;
      throw firewallError(`unable to inspect firewall maintenance guard ${maintenancePath}`, { cause: error });
    }
    await verifyDirectory(maintenancePath, "firewall maintenance guard");
    const owner = await readOwner(maintenancePath, "__maintenance__");
    if (!owner) {
      try {
        await fs5.rmdir(maintenancePath);
        return true;
      } catch (error) {
        if (error?.code === "ENOTEMPTY" || error?.code === "EEXIST") return false;
        throw firewallError(`unable to remove empty firewall maintenance guard`, { cause: error });
      }
    }
    let alive;
    try {
      alive = await isPidAlive(owner.pid);
    } catch (error) {
      throw firewallError(`unable to determine firewall maintenance pid liveness for ${owner.pid}`, { cause: error });
    }
    if (alive) return false;
    const tombstone = path4.join(root, `.maintenance.stale.${randomUUID3()}`);
    try {
      await fs5.rename(maintenancePath, tombstone);
    } catch (error) {
      if (error?.code === "ENOENT") return false;
      throw firewallError(`unable to atomically reclaim firewall maintenance guard`, { cause: error });
    }
    const confirmed = await readOwner(tombstone, "__maintenance__", maintenancePath);
    if (confirmed && confirmed.token !== owner.token) {
      throw lockedError(`firewall maintenance guard changed during stale recovery; tombstone retained at ${tombstone}`);
    }
    if (confirmed) await fs5.unlink(path4.join(tombstone, "owner.json"));
    try {
      await fs5.rmdir(tombstone);
    } catch (error) {
      throw firewallError(`unable to remove stale firewall maintenance tombstone ${tombstone}`, { cause: error });
    }
    return true;
  };
  const reclaimStale = async (lockPath, slotId) => {
    await verifyDirectory(lockPath, "stale firewall slot lock");
    const owner = await readOwner(lockPath, slotId);
    if (!owner) return false;
    let alive;
    try {
      alive = await isPidAlive(owner.pid);
    } catch (error) {
      throw firewallError(`unable to determine firewall lock pid liveness for ${owner.pid}`, { cause: error });
    }
    if (alive) return false;
    const confirmed = await readOwner(lockPath, slotId);
    if (!confirmed || confirmed.path !== owner.path || confirmed.token !== owner.token) return false;
    let allowed = false;
    try {
      allowed = await canReclaim(slotId);
    } catch (error) {
      throw firewallError(`gid reclaim verification failed for slot ${slotId}; refusing stale reclaim`, { cause: error });
    }
    if (!allowed) return false;
    await fs5.unlink(path4.join(lockPath, "owner.json"));
    try {
      await fs5.rmdir(lockPath);
    } catch (error) {
      throw lockedError(`firewall lock changed while reclaiming stale owner: ${lockPath}`, { cause: error });
    }
    return true;
  };
  const acquire = async ({ slotId, sessionId, token }) => {
    assertSessionId(sessionId);
    if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) throw firewallError("firewall lock token must be a UUID");
    const lockPath = lockPathFor(slotId);
    await fs5.mkdir(root, { recursive: true, mode: 448 });
    await verifyDirectory(root, "firewall lock root");
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await fs5.mkdir(lockPath, { mode: 448 });
        await verifyDirectory(lockPath, "firewall slot lock");
        break;
      } catch (error) {
        if (error?.code !== "EEXIST") throw firewallError(`unable to create firewall lock ${lockPath}`, { cause: error });
        await verifyDirectory(lockPath, "firewall slot lock");
        if (attempt === 0) {
          const reclaimed = await withMaintenanceLock(async () => {
            const reclaimGuard = path4.join(root, `${slotId}.reclaim`);
            await assertNoMaintenance();
            try {
              await fs5.mkdir(reclaimGuard, { mode: 448 });
            } catch (guardError) {
              if (guardError?.code === "EEXIST") throw lockedError(`firewall slot stale reclaim is already in progress: ${slotId}`);
              throw firewallError(`unable to create firewall reclaim guard for ${slotId}`, { cause: guardError });
            }
            let reclaimed2 = false;
            let reclaimError;
            try {
              await verifyDirectory(reclaimGuard, "firewall reclaim guard");
              const guardToken = randomUUID3();
              const guardOwner = {
                path: reclaimGuard,
                pid,
                sessionId,
                slotId,
                time: now(),
                token: guardToken
              };
              try {
                await fs5.writeFile(path4.join(reclaimGuard, "owner.json"), `${JSON.stringify(guardOwner, null, 2)}
`, { flag: "wx", mode: 384 });
              } catch (error2) {
                await fs5.unlink(path4.join(reclaimGuard, "owner.json")).catch(() => {
                });
                await fs5.rmdir(reclaimGuard).catch(() => {
                });
                throw firewallError(`unable to write firewall reclaim guard owner for ${slotId}`, { cause: error2 });
              }
              reclaimed2 = await reclaimStale(lockPath, slotId);
            } catch (error2) {
              reclaimError = error2;
            }
            try {
              await fs5.unlink(path4.join(reclaimGuard, "owner.json")).catch((error2) => {
                if (error2?.code !== "ENOENT") throw error2;
              });
              await fs5.rmdir(reclaimGuard);
            } catch (cleanupError) {
              if (!reclaimError) reclaimError = firewallError(`unable to remove firewall reclaim guard for ${slotId}`, { cause: cleanupError });
            }
            if (reclaimError) throw reclaimError;
            return reclaimed2;
          });
          if (reclaimed) continue;
        }
        throw lockedError(`firewall slot is locked by another process: ${slotId}`);
      }
    }
    const owner = { path: lockPath, pid, sessionId, slotId, time: now(), token };
    try {
      await fs5.writeFile(path4.join(lockPath, "owner.json"), `${JSON.stringify(owner, null, 2)}
`, { flag: "wx", mode: 384 });
    } catch (error) {
      await fs5.unlink(path4.join(lockPath, "owner.json")).catch(() => {
      });
      await fs5.rmdir(lockPath).catch(() => {
      });
      throw firewallError(`unable to write firewall lock owner for ${slotId}`, { cause: error });
    }
    return { lockPath, token };
  };
  const release = async ({ slotId, token }) => {
    if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) throw firewallError("firewall lock token must be a UUID");
    const lockPath = lockPathFor(slotId);
    try {
      await verifyDirectory(root, "firewall lock root");
      await verifyDirectory(lockPath, "firewall slot lock");
    } catch (error) {
      if (error?.details?.cause?.code === "ENOENT") return false;
      throw error;
    }
    const owner = await readOwner(lockPath, slotId);
    if (!owner || owner.token !== token) return false;
    const confirmed = await readOwner(lockPath, slotId);
    if (!confirmed || confirmed.path !== owner.path || confirmed.token !== owner.token) return false;
    await fs5.unlink(path4.join(lockPath, "owner.json"));
    try {
      await fs5.rmdir(lockPath);
    } catch (error) {
      throw firewallError(`unable to remove firewall lock directory ${lockPath}`, { cause: error });
    }
    return true;
  };
  const cleanupStaleReclaimGuards = async () => {
    try {
      await fs5.lstat(root);
    } catch (error) {
      if (error?.code === "ENOENT") return [];
      throw firewallError(`unable to inspect firewall lock root ${root}`, { cause: error });
    }
    await verifyDirectory(root, "firewall lock root");
    return withMaintenanceLock(async () => {
      await recoverStaleMaintenance();
      try {
        await fs5.mkdir(maintenancePath, { mode: 448 });
      } catch (error) {
        if (error?.code === "EEXIST") throw lockedError(`firewall lock maintenance is already in progress: ${maintenancePath}`);
        throw firewallError(`unable to create firewall maintenance guard`, { cause: error });
      }
      let cleaned = [];
      let failure;
      try {
        const maintenanceToken = randomUUID3();
        const assertMaintenanceOwned = async () => {
          await verifyDirectory(maintenancePath, "firewall maintenance guard");
          const current = await readOwner(maintenancePath, "__maintenance__");
          if (!current || current.token !== maintenanceToken) {
            throw lockedError(`firewall maintenance ownership changed during cleanup: ${maintenancePath}`);
          }
        };
        await verifyDirectory(maintenancePath, "firewall maintenance guard");
        await fs5.writeFile(path4.join(maintenancePath, "owner.json"), `${JSON.stringify({
          path: maintenancePath,
          pid,
          sessionId: "cleanup",
          slotId: "__maintenance__",
          time: now(),
          token: maintenanceToken
        }, null, 2)}
`, { flag: "wx", mode: 384 });
        await assertMaintenanceOwned();
        let names;
        try {
          names = await fs5.readdir(root);
        } catch (error) {
          throw firewallError(`unable to list firewall lock root ${root}`, { cause: error });
        }
        for (const name2 of names.filter((value) => value.endsWith(".reclaim")).sort()) {
          const slotId = name2.slice(0, -".reclaim".length);
          const guardPath = path4.join(root, name2);
          await verifyDirectory(guardPath, "firewall reclaim guard");
          const owner = await readOwner(guardPath, slotId);
          if (!owner) throw lockedError(`firewall reclaim guard has no owner: ${guardPath}`);
          let alive;
          try {
            alive = await isPidAlive(owner.pid);
          } catch (error) {
            throw firewallError(`unable to determine firewall reclaim guard pid liveness for ${owner.pid}`, { cause: error });
          }
          if (alive) continue;
          const confirmed = await readOwner(guardPath, slotId);
          if (!confirmed || confirmed.path !== owner.path || confirmed.token !== owner.token) {
            throw lockedError(`firewall reclaim guard changed during cleanup: ${guardPath}`);
          }
          let allowed = false;
          try {
            allowed = await canReclaim(slotId);
          } catch (error) {
            throw firewallError(`gid reclaim verification failed for guard ${slotId}; refusing cleanup`, { cause: error });
          }
          if (!allowed) throw firewallError(`gidcheck --gid is not clear for guard ${slotId}; refusing cleanup`);
          await assertMaintenanceOwned();
          await fs5.unlink(path4.join(guardPath, "owner.json"));
          try {
            await fs5.rmdir(guardPath);
          } catch (error) {
            throw firewallError(`unable to remove firewall reclaim guard ${guardPath}`, { cause: error });
          }
          cleaned.push({ slotId, path: guardPath, token: owner.token });
        }
      } catch (error) {
        failure = error;
      } finally {
        try {
          await fs5.unlink(path4.join(maintenancePath, "owner.json")).catch((error) => {
            if (error?.code !== "ENOENT") throw error;
          });
          await fs5.rmdir(maintenancePath).catch((error) => {
            if (error?.code !== "ENOENT") throw error;
          });
        } catch (error) {
          if (!failure) failure = firewallError("unable to remove firewall maintenance guard", { cause: error });
        }
      }
      if (failure) throw failure;
      return cleaned;
    });
  };
  return Object.freeze({ root, acquire, release, cleanupStaleReclaimGuards });
}
async function cleanupStaleFirewallReclaimGuards({ manifest, execFile: execFile3 = execFileAsync2, installationFs = fsPromises, ...backendOptions } = {}) {
  let candidate;
  try {
    candidate = structuredClone(manifest);
  } catch (error) {
    throw firewallError("firewall manifest must be cloneable data", { cause: error });
  }
  validateManifest(candidate, [], { allowEmptyHostGids: true });
  await verifyFirewallInstallation(candidate, installationFs);
  const slotById = new Map(candidate.slots.map((slot) => [slot.id, slot]));
  const backend = createFirewallLockBackend({
    ...backendOptions,
    canReclaim: (slotId) => {
      const slot = slotById.get(slotId);
      if (!slot) throw firewallError(`firewall manifest has no slot ${slotId}`);
      return gidcheckAllowsReclaim(candidate.gidcheck, slot.gid, execFile3);
    }
  });
  return backend.cleanupStaleReclaimGuards();
}
async function loadFirewallManifest(manifestPath, { fs: fs5 = fsPromises } = {}) {
  const expectedPath = path4.join(FIREWALL_ROOT, "manifest.json");
  if (manifestPath !== expectedPath) throw firewallError(`firewall manifest path must be ${expectedPath}`);
  if (!fs5 || typeof fs5.lstat !== "function" || typeof fs5.realpath !== "function" || typeof fs5.readFile !== "function") {
    throw firewallError("firewall manifest fs dependency must provide lstat, realpath, and readFile");
  }
  let stat;
  try {
    stat = await fs5.lstat(manifestPath);
  } catch (error) {
    throw firewallError(`firewall manifest is missing or cannot be inspected: ${manifestPath}`, { cause: error });
  }
  if (typeof stat.isSymbolicLink === "function" && stat.isSymbolicLink()) {
    throw firewallError(`firewall manifest must not be a symlink: ${manifestPath}`);
  }
  if (typeof stat.isFile !== "function" || !stat.isFile()) {
    throw firewallError(`firewall manifest must be a regular file: ${manifestPath}`);
  }
  if (stat.uid !== 0) throw firewallError(`firewall manifest owner must be uid 0: ${manifestPath}`);
  if (!Number.isSafeInteger(stat.mode) || (stat.mode & 4095) !== 420) {
    throw firewallError(`firewall manifest mode must be 644: ${manifestPath}`);
  }
  let realPath;
  try {
    realPath = await fs5.realpath(manifestPath);
  } catch (error) {
    throw firewallError(`firewall manifest realpath cannot be resolved: ${manifestPath}`, { cause: error });
  }
  if (path4.resolve(realPath) !== path4.resolve(manifestPath)) {
    throw firewallError(`firewall manifest resolves outside its validated path: ${manifestPath}`);
  }
  let text;
  try {
    text = await fs5.readFile(manifestPath, "utf8");
  } catch (error) {
    throw firewallError(`unable to read firewall manifest ${manifestPath}`, { cause: error });
  }
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch (error) {
    throw firewallError(`firewall manifest ${manifestPath} is not valid JSON`, { cause: error });
  }
  validateManifest(manifest, [], { allowEmptyHostGids: true });
  return cloneManifest(manifest);
}
function validateFirewallManifest(manifest, hostGids) {
  validateManifest(manifest, hostGids);
}
function renderPfRules(slot) {
  assertExactKeys(slot, SLOT_KEYS, "firewall slot");
  const { id, group, gid, proxyPort, launcher, launcherSha256 } = slot;
  if (typeof id !== "string" || !ID_PATTERN.test(id)) throw firewallError("firewall slot id must be a safe identifier");
  if (typeof group !== "string" || !GROUP_PATTERN.test(group)) throw firewallError("firewall slot group must be a safe group name");
  assertGid(gid, "firewall slot gid");
  assertProxyPort(proxyPort, "firewall slot proxyPort");
  assertSafeAbsolutePath(launcher, "firewall slot launcher");
  if (typeof launcherSha256 !== "string" || !SHA256_PATTERN.test(launcherSha256)) {
    throw firewallError("firewall slot launcherSha256 must be 64 hexadecimal characters");
  }
  return [
    `pass out quick on lo0 inet proto tcp from any to 127.0.0.1 port ${proxyPort} group ${gid} keep state`,
    `block out quick inet proto { tcp, udp } from any to any group ${gid}`,
    `block out quick inet6 proto { tcp, udp } from any to any group ${gid}`,
    `block in quick inet proto { tcp, udp } from any to any group ${gid}`,
    `block in quick inet6 proto { tcp, udp } from any to any group ${gid}`,
    ""
  ].join("\n");
}
var execFileAsync2, FIREWALL_MANIFEST_VERSION, FIREWALL_ANCHOR, FIREWALL_ROOT, FIREWALL_LOCK_ROOT, MANIFEST_KEYS, SLOT_KEYS, ID_PATTERN, GROUP_PATTERN, SHA256_PATTERN, MAX_GID, MIN_PROXY_PORT, MAX_PROXY_PORT, HELPER_MODE, ALLOWLIST_MODE, LAUNCHER_MODE, OWNER_KEYS, TOKEN_PATTERN, FirewallSlotAllocator;
var init_firewall_slots = __esm({
  "packages/host/src/firewall-slots.js"() {
    init_errors();
    execFileAsync2 = promisify2(execFileCallback);
    FIREWALL_MANIFEST_VERSION = 1;
    FIREWALL_ANCHOR = "com.apple/dsh-agent-browser";
    FIREWALL_ROOT = "/usr/local/libexec/dsh-agent-browser";
    FIREWALL_LOCK_ROOT = path4.join(os3.homedir(), "Library", "Application Support", "dsh-agent-browser", "firewall-locks");
    MANIFEST_KEYS = Object.freeze(["allowlist", "anchor", "fwctl", "gidcheck", "slots", "version"]);
    SLOT_KEYS = Object.freeze(["group", "gid", "id", "launcher", "launcherSha256", "proxyPort"]);
    ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
    GROUP_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u;
    SHA256_PATTERN = /^[0-9a-f]{64}$/iu;
    MAX_GID = 4294967294;
    MIN_PROXY_PORT = 1024;
    MAX_PROXY_PORT = 65535;
    HELPER_MODE = 493;
    ALLOWLIST_MODE = 420;
    LAUNCHER_MODE = 1517;
    OWNER_KEYS = Object.freeze(["path", "pid", "sessionId", "slotId", "time", "token"]);
    TOKEN_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
    FirewallSlotAllocator = class {
      constructor(manifest, { hostGids, fs: fs5 = fsPromises, execFile: execFile3, lockBackend } = {}) {
        let candidate;
        try {
          candidate = structuredClone(manifest);
        } catch (error) {
          throw firewallError("firewall manifest must be cloneable data", { cause: error });
        }
        validateFirewallManifest(candidate, hostGids);
        if (!fs5 || typeof fs5.lstat !== "function" || typeof fs5.readFile !== "function" || typeof fs5.realpath !== "function") {
          throw firewallError("FirewallSlotAllocator fs dependency must provide lstat, readFile, and realpath");
        }
        if (execFile3 !== void 0 && typeof execFile3 !== "function") {
          throw firewallError("FirewallSlotAllocator execFile dependency must be a function");
        }
        if (lockBackend !== void 0 && (typeof lockBackend.acquire !== "function" || typeof lockBackend.release !== "function")) {
          throw firewallError("FirewallSlotAllocator lockBackend must provide acquire and release");
        }
        this._manifest = deepFreeze(candidate);
        this._slots = this._manifest.slots;
        this._slotById = new Map(this._slots.map((slot) => [slot.id, slot]));
        this._hostGids = normalizeHostGids(hostGids);
        this._fs = fs5;
        this._execFile = execFile3;
        if (lockBackend === void 0) {
          lockBackend = createFirewallLockBackend({
            canReclaim: (slotId) => this._canReclaimSlot(this._slotById.get(slotId))
          });
        }
        this._lockBackend = lockBackend;
        this._allocations = /* @__PURE__ */ new Map();
        this._owners = /* @__PURE__ */ new Map();
        this._acquiring = /* @__PURE__ */ new Map();
        this._releasing = /* @__PURE__ */ new Set();
        this._slotTokens = /* @__PURE__ */ new Map();
        this._handleTokens = /* @__PURE__ */ new WeakMap();
      }
      async _verifyFile(filePath, { label, uid = 0, gid, mode }) {
        let stat;
        try {
          stat = await this._fs.lstat(filePath);
        } catch (error) {
          throw firewallError(`${label} is missing or cannot be inspected: ${filePath}`, { cause: error });
        }
        if (typeof stat.isSymbolicLink === "function" && stat.isSymbolicLink()) {
          throw firewallError(`${label} must not be a symlink: ${filePath}`);
        }
        if (typeof stat.isFile !== "function" || !stat.isFile()) {
          throw firewallError(`${label} must be a regular file: ${filePath}`);
        }
        if (stat.uid !== uid) throw firewallError(`${label} owner must be uid ${uid}: ${filePath}`);
        if (gid !== void 0 && stat.gid !== gid) throw firewallError(`${label} group must be gid ${gid}: ${filePath}`);
        if (!Number.isSafeInteger(stat.mode) || (stat.mode & 4095) !== mode) {
          throw firewallError(`${label} mode must be ${mode.toString(8)}: ${filePath}`);
        }
        let realPath;
        try {
          realPath = await this._fs.realpath(filePath);
        } catch (error) {
          throw firewallError(`${label} realpath cannot be resolved: ${filePath}`, { cause: error });
        }
        if (path4.resolve(realPath) !== path4.resolve(filePath)) {
          throw firewallError(`${label} resolves outside its validated path: ${filePath}`);
        }
        return stat;
      }
      async _verifyDirectory(directoryPath, label) {
        let stat;
        try {
          stat = await this._fs.lstat(directoryPath);
        } catch (error) {
          throw firewallError(`${label} directory is missing or cannot be inspected: ${directoryPath}`, { cause: error });
        }
        if (typeof stat.isSymbolicLink === "function" && stat.isSymbolicLink()) {
          throw firewallError(`${label} directory must not be a symlink: ${directoryPath}`);
        }
        if (typeof stat.isDirectory !== "function" || !stat.isDirectory()) {
          throw firewallError(`${label} must be a directory: ${directoryPath}`);
        }
        if (stat.uid !== 0) throw firewallError(`${label} directory owner must be uid 0: ${directoryPath}`);
        if (!Number.isSafeInteger(stat.mode) || (stat.mode & 18) !== 0) {
          throw firewallError(`${label} directory must not be group/world-writable: ${directoryPath}`);
        }
        let realPath;
        try {
          realPath = await this._fs.realpath(directoryPath);
        } catch (error) {
          throw firewallError(`${label} directory realpath cannot be resolved: ${directoryPath}`, { cause: error });
        }
        if (path4.resolve(realPath) !== path4.resolve(directoryPath)) {
          throw firewallError(`${label} directory resolves outside its validated path: ${directoryPath}`);
        }
        return stat;
      }
      async _sha256(filePath, label) {
        if (this._execFile) {
          let result;
          try {
            result = await this._execFile("/usr/bin/shasum", ["-a", "256", filePath]);
          } catch (error) {
            throw firewallError(`${label} sha256 command failed: ${filePath}`, { cause: error });
          }
          const match = /^([0-9a-f]{64})\s/iu.exec(String(result?.stdout ?? ""));
          if (!match) throw firewallError(`${label} sha256 command returned invalid output: ${filePath}`);
          return match[1].toLowerCase();
        }
        let content;
        try {
          content = await this._fs.readFile(filePath);
        } catch (error) {
          throw firewallError(`${label} cannot be read for sha256: ${filePath}`, { cause: error });
        }
        return createHash3("sha256").update(content).digest("hex");
      }
      async _canReclaimSlot(slot) {
        const validated = this._slotById.get(slot?.id);
        if (!validated || !sameSlot(slot, validated)) throw firewallError("cannot verify gid reclaim for an unknown slot");
        await this.verifyInstallation();
        return gidcheckAllowsReclaim(this._manifest.gidcheck, validated.gid, this._execFile ?? execFileAsync2);
      }
      async verifyInstallation() {
        return verifyFirewallInstallation(this._manifest, this._fs);
      }
      async verifySlot(slot) {
        const validated = this._slotById.get(slot?.id);
        if (!validated || !sameSlot(slot, validated)) {
          throw firewallError("slot is not present in the validated firewall manifest");
        }
        slot = validated;
        await this.verifyInstallation();
        await this._verifyDirectory(path4.dirname(slot.launcher), `slot ${slot.id}`);
        await this._verifyFile(slot.launcher, {
          label: `launcher for slot ${slot.id}`,
          gid: slot.gid,
          mode: LAUNCHER_MODE
        });
        const actualHash = await this._sha256(slot.launcher, `launcher for slot ${slot.id}`);
        if (actualHash !== slot.launcherSha256.toLowerCase()) {
          throw firewallError(`launcher for slot ${slot.id} sha256 does not match the manifest`);
        }
        return true;
      }
      _issueSlot(slot) {
        const handle = publicSlot(slot);
        const token = this._slotTokens.get(slot.id);
        if (token !== void 0) this._handleTokens.set(handle, token);
        return handle;
      }
      async acquire(sessionId) {
        assertSessionId(sessionId);
        const pending = this._acquiring.get(sessionId);
        if (pending) {
          const handle = await pending;
          const token2 = this._handleTokens.get(handle);
          if (this._allocations.get(sessionId) !== handle.id || this._owners.get(handle.id) !== sessionId || this._releasing.has(handle.id) || token2 === void 0 || this._slotTokens.get(handle.id) !== token2) {
            throw firewallError(`slot ${handle.id} allocation changed while acquire was pending`);
          }
          return this._issueSlot(this._slotById.get(handle.id));
        }
        const existingId = this._allocations.get(sessionId);
        if (existingId) {
          const slot = this._slotById.get(existingId);
          const token2 = this._slotTokens.get(slot.id);
          const handle = this._issueSlot(slot);
          await this.verifySlot(slot);
          if (this._allocations.get(sessionId) !== slot.id || this._owners.get(slot.id) !== sessionId || this._releasing.has(slot.id) || this._slotTokens.get(slot.id) !== token2) {
            throw firewallError(`slot ${slot.id} allocation changed during verification`);
          }
          return handle;
        }
        if (!this._slots.some((candidate) => !this._owners.has(candidate.id) && !this._releasing.has(candidate.id))) {
          throw firewallError("no firewall slots available: all slots are occupied");
        }
        const token = randomUUID3();
        let reservedSlot;
        let lockAcquired = false;
        const acquisition = (async () => {
          try {
            for (const candidate of this._slots) {
              if (this._owners.has(candidate.id) || this._releasing.has(candidate.id)) continue;
              this._owners.set(candidate.id, sessionId);
              reservedSlot = candidate;
              try {
                await this._lockBackend.acquire({
                  slotId: candidate.id,
                  sessionId,
                  token,
                  pid: process.pid,
                  time: Date.now()
                });
                lockAcquired = true;
                break;
              } catch (error) {
                if (this._owners.get(candidate.id) === sessionId) this._owners.delete(candidate.id);
                reservedSlot = void 0;
                if (isLockBusy(error)) continue;
                throw error;
              }
            }
            if (!reservedSlot || !lockAcquired) throw firewallError("no firewall slots available: all slots are locked");
            await this.verifySlot(reservedSlot);
            await this._canReclaimSlot(reservedSlot);
            this._slotTokens.set(reservedSlot.id, token);
            this._allocations.set(sessionId, reservedSlot.id);
            return this._issueSlot(reservedSlot);
          } catch (error) {
            let failure = error;
            if (reservedSlot && lockAcquired) {
              try {
                await this._lockBackend.release({ slotId: reservedSlot.id, token });
              } catch (releaseError) {
                failure = firewallError("slot acquisition failed and firewall lock cleanup failed", { cause: error, releaseError });
              }
            }
            if (reservedSlot && this._owners.get(reservedSlot.id) === sessionId) {
              this._owners.delete(reservedSlot.id);
              this._slotTokens.delete(reservedSlot.id);
            }
            throw failure;
          }
        })();
        this._acquiring.set(sessionId, acquisition);
        const cleanup = () => {
          if (this._acquiring.get(sessionId) === acquisition) this._acquiring.delete(sessionId);
        };
        acquisition.then(cleanup, cleanup);
        return acquisition;
      }
      async release(slotOrId) {
        const isHandle = slotOrId !== null && typeof slotOrId === "object";
        const id = typeof slotOrId === "string" ? slotOrId : slotOrId?.id;
        if (typeof id !== "string" || id.length === 0) throw firewallError("release requires a slot object or slot id");
        if (isHandle) {
          const token2 = this._handleTokens.get(slotOrId);
          if (token2 === void 0 || this._slotTokens.get(id) !== token2) return false;
        }
        for (const sessionId2 of this._acquiring.keys()) {
          if (this._owners.get(id) === sessionId2) {
            throw firewallError(`cannot release slot ${id} while session ${sessionId2} is still acquiring it`);
          }
        }
        const sessionId = this._owners.get(id);
        if (!sessionId || this._releasing.has(id)) return false;
        this._releasing.add(id);
        const token = this._slotTokens.get(id);
        let released;
        try {
          released = await this._lockBackend.release({ slotId: id, token });
        } catch (error) {
          this._releasing.delete(id);
          throw error;
        }
        if (!released) {
          this._releasing.delete(id);
          return false;
        }
        this._owners.delete(id);
        this._allocations.delete(sessionId);
        this._slotTokens.delete(id);
        this._releasing.delete(id);
        return true;
      }
      snapshot() {
        const slots = this._slots.map((slot) => Object.freeze({
          id: slot.id,
          group: slot.group,
          gid: slot.gid,
          proxyPort: slot.proxyPort,
          sessionId: this._owners.get(slot.id) ?? null,
          state: this._owners.has(slot.id) ? "allocated" : "free"
        }));
        const allocations = Object.freeze(Object.fromEntries(this._allocations.entries()));
        return Object.freeze({ slots: Object.freeze(slots), allocations });
      }
    };
  }
});

// packages/host/index.js
import { Service } from "@deepseek-ai/cordis";
import Schema from "@deepseek-ai/schemastery";

// packages/host/src/protocol.js
init_errors();
import { createHash } from "node:crypto";
var WS_PATH = "/agent-browser/ws";
var MAX_CLIENT_MESSAGE_BYTES = 64 * 1024;
var MAX_SCREENCAST_FRAME_BYTES = 4 * 1024 * 1024;
var MAX_WS_BUFFERED_BYTES = 8 * 1024 * 1024;
var FRAME_ACK_TIMEOUT_MS = 5e3;
var SNAPSHOT_TTL_MS = 3e4;
var MAX_SNAPSHOT_NODES = 200;
var MAX_SNAPSHOT_CANDIDATES = MAX_SNAPSHOT_NODES * 5;
var MAX_SNAPSHOT_CHARS = 2e4;
var DIFFERENCE_BYTE_GATE = Object.freeze({
  floorBytes: 1e3,
  ratioNumerator: 7,
  ratioDenominator: 10,
  source: "internal-ledger"
});
var DIFFERENCE_COUNT_BUDGET = Object.freeze({ limit: 32, source: "dsh-engineering" });
var DIFFERENCE_GATE_MODES = Object.freeze(["count", "byte", "shadow"]);
var MAX_TEXT_INPUT_CHARS = 2e4;
var NAVIGATION_TIMEOUT_MS = 6e4;
var DEFAULT_CAPABILITIES = Object.freeze({
  back: false,
  forward: false,
  websocketPolicy: "UNVER",
  crashScope: "session"
});
var METADATA_HOSTNAMES = /* @__PURE__ */ new Set([
  "metadata.google.internal",
  "metadata.google",
  "instance-data",
  "metadata.azure.internal"
]);
function ipv4Number(hostname) {
  const parts = hostname.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/u.test(part))) return null;
  const values = parts.map(Number);
  if (values.some((value) => value < 0 || value > 255)) return null;
  return (values[0] << 24 >>> 0) + (values[1] << 16) + (values[2] << 8) + values[3];
}
function isPrivateIpv4(hostname) {
  const value = ipv4Number(hostname);
  if (value === null) return false;
  const a = value >>> 24 & 255;
  const b = value >>> 16 & 255;
  const c = value >>> 8 & 255;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return value === 2825093392 >>> 0 || value === 1684301e3 >>> 0 || value === 2852039166 >>> 0 || value === 2852039170 >>> 0;
}
function parseIpv6(hostname) {
  let value = hostname.toLowerCase().replace(/^\[|\]$/gu, "");
  if (value.includes("%")) return null;
  let embeddedIpv4;
  const lastColon = value.lastIndexOf(":");
  if (value.includes(".", lastColon + 1)) {
    const ipv4 = value.slice(lastColon + 1);
    const number = ipv4Number(ipv4);
    if (number === null) return null;
    embeddedIpv4 = number;
    value = `${value.slice(0, lastColon + 1)}${(number >>> 16).toString(16)}:${(number & 65535).toString(16)}`;
  }
  const halves = value.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if (left.some((part) => !/^[0-9a-f]{1,4}$/u.test(part)) || right.some((part) => !/^[0-9a-f]{1,4}$/u.test(part))) return null;
  if (halves.length === 1 && left.length !== 8) return null;
  const missing = 8 - left.length - right.length;
  if (halves.length === 2 && missing < 1) return null;
  const parts = [...left, ...Array.from({ length: halves.length === 2 ? missing : 0 }, () => "0"), ...right];
  if (parts.length !== 8) return null;
  return { parts: parts.map((part) => Number.parseInt(part, 16)), embeddedIpv4 };
}
function isPrivateIpv6(hostname) {
  const parsed = parseIpv6(hostname);
  if (!parsed) return true;
  if (parsed.embeddedIpv4 !== void 0 && isPrivateIpv4(`${parsed.embeddedIpv4 >>> 24}.${parsed.embeddedIpv4 >>> 16 & 255}.${parsed.embeddedIpv4 >>> 8 & 255}.${parsed.embeddedIpv4 & 255}`)) return true;
  const [first, second] = parsed.parts;
  if (first === 0 && second === 0 && parsed.parts.slice(2, 5).every((part) => part === 0) && parsed.parts[5] === 65535) {
    const embedded = (parsed.parts[6] << 16 >>> 0) + parsed.parts[7];
    if (isPrivateIpv4(`${embedded >>> 24}.${embedded >>> 16 & 255}.${embedded >>> 8 & 255}.${embedded & 255}`)) return true;
  }
  if (first === 0 && second === 0 && parsed.parts.slice(2, 7).every((part) => part === 0) && (parsed.parts[7] === 0 || parsed.parts[7] === 1)) return true;
  if ((first & 65024) === 64512) return true;
  if ((first & 65472) === 65152) return true;
  if ((first & 65280) === 65280) return true;
  if (first === 8193 && second === 3512) return true;
  if (first === 8193 && (second & 65520) === 16) return true;
  return false;
}
function isPrivateAddress(input) {
  const hostname = String(input ?? "").toLowerCase().replace(/^\[|\]$/gu, "");
  if (hostname.includes(":")) return isPrivateIpv6(hostname);
  return isPrivateIpv4(hostname);
}
function isPrivateNetworkUrl(input) {
  let url;
  try {
    url = new URL(input);
  } catch {
    return true;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return true;
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/gu, "").replace(/\.$/u, "");
  if (METADATA_HOSTNAMES.has(hostname)) return true;
  return isPrivateAddress(hostname);
}
function redactUrl(input) {
  if (typeof input !== "string" || input.length === 0) return "about:blank";
  try {
    const url = new URL(input);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.href;
  } catch {
    return input.split(/[?#]/u, 1)[0] || "about:blank";
  }
}
var MOUSE_BUTTONS = /* @__PURE__ */ new Set(["none", "left", "right", "middle"]);
var MOUSE_ACTIONS = /* @__PURE__ */ new Set(["move", "down", "up", "press", "release", "click"]);
var KEY_ACTIONS = /* @__PURE__ */ new Set(["down", "up", "press"]);
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function exactKeys(value, required, optional = []) {
  if (!isRecord(value)) fail(ERROR_CODES.INVALID_ARGUMENT, "Expected an object");
  const allowed = /* @__PURE__ */ new Set([...required, ...optional]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) fail(ERROR_CODES.INVALID_ARGUMENT, `Unknown field: ${key}`);
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) fail(ERROR_CODES.INVALID_ARGUMENT, `Missing field: ${key}`);
  }
  return value;
}
function string(value, name2, maxLength = 4096) {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength) {
    fail(ERROR_CODES.INVALID_ARGUMENT, `${name2} must be a non-empty string of at most ${maxLength} characters`);
  }
  return value;
}
function finite(value, name2, min = -1e6, max = 1e6) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    fail(ERROR_CODES.INVALID_ARGUMENT, `${name2} must be a finite number in [${min}, ${max}]`);
  }
  return value;
}
function modifiers(value) {
  if (value === void 0) return 0;
  if (!Number.isInteger(value) || value < 0 || value > 255) {
    fail(ERROR_CODES.INVALID_ARGUMENT, "modifiers must be an integer in [0, 255]");
  }
  return value;
}
function normalizeHostname(hostname) {
  const value = String(hostname ?? "").toLowerCase();
  if (!value) return null;
  if (!value.endsWith(".")) return value;
  const stripped = value.slice(0, -1);
  if (!stripped || stripped.endsWith(".") || stripped.includes("..") || stripped.startsWith(".")) return null;
  return stripped;
}
function normalizeUrl(url) {
  const hostname = normalizeHostname(url.hostname);
  if (hostname === null) return null;
  if (hostname !== url.hostname) url.hostname = hostname;
  return url.origin;
}
function originOf(input) {
  let url;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  return normalizeUrl(url);
}
function validateNavigationUrl(input, blockedOrigins = [], { blockPrivateNetwork = true, allowedPrivateOrigins = [] } = {}) {
  const raw = string(input, "url", 8192);
  let url;
  try {
    url = new URL(raw);
  } catch {
    fail(ERROR_CODES.ORIGIN_DENIED, "Navigation URL is invalid");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    fail(ERROR_CODES.ORIGIN_DENIED, "Only HTTP(S) navigation is allowed");
  }
  if (url.username || url.password) fail(ERROR_CODES.ORIGIN_DENIED, "Credentials in URLs are not allowed");
  const origin = normalizeUrl(url);
  if (origin === null) fail(ERROR_CODES.ORIGIN_DENIED, "Navigation URL hostname is not a valid absolute DNS name");
  if (blockedOrigins.some((blocked) => originOf(blocked) === origin)) {
    fail(ERROR_CODES.NAVIGATION_BLOCKED, "Navigation to the DSH application origin is blocked");
  }
  if (blockPrivateNetwork && isPrivateNetworkUrl(url) && !allowedPrivateOrigins.includes(origin)) {
    fail(ERROR_CODES.ORIGIN_DENIED, "Navigation to a private or metadata address is blocked");
  }
  return { url: url.href, origin };
}
function navigationActionHash(sessionId, origin) {
  const digest = createHash("sha256").update("agent-browser.navigate\0", "utf8").update(sessionId, "utf8").update("\0", "utf8").update(origin, "utf8").digest("hex");
  return `sha256:${digest}`;
}
function validateApprovalToken(token, { sessionId, origin }) {
  if (token === void 0 || token === null) return null;
  exactKeys(
    token,
    ["approvalRequestId", "sessionId", "origin", "actionHash", "nonce", "expiresAt", "singleUse"]
  );
  const approvalRequestId = string(token.approvalRequestId, "approvalRequestId", 1024);
  const tokenSessionId = string(token.sessionId, "sessionId", 1024);
  const tokenOrigin = string(token.origin, "origin", 2048);
  const actionHash = string(token.actionHash, "actionHash", 128);
  const nonce = string(token.nonce, "nonce", 1024);
  if (!Number.isSafeInteger(token.expiresAt) || token.expiresAt <= 0) {
    fail(ERROR_CODES.INVALID_ARGUMENT, "expiresAt must be a positive safe integer");
  }
  if (token.singleUse !== true) fail(ERROR_CODES.INVALID_ARGUMENT, "singleUse must be true");
  if (tokenSessionId !== sessionId) fail(ERROR_CODES.APPROVAL_MISMATCH, "Approval session does not match");
  if (originOf(tokenOrigin) !== origin) fail(ERROR_CODES.APPROVAL_MISMATCH, "Approval origin does not match");
  if (actionHash !== navigationActionHash(sessionId, origin)) {
    fail(ERROR_CODES.APPROVAL_MISMATCH, "Approval action hash does not match");
  }
  if (nonce.length < 16) fail(ERROR_CODES.INVALID_ARGUMENT, "Approval nonce must contain at least 16 characters");
  return Object.freeze({ ...token, approvalRequestId, sessionId: tokenSessionId, origin: tokenOrigin, actionHash, nonce });
}
function validateMouseEvent(event) {
  exactKeys(event, ["kind", "action", "x", "y"], ["button", "buttons", "clickCount", "modifiers"]);
  if (event.kind !== "mouse") fail(ERROR_CODES.INVALID_ARGUMENT, "event.kind must be mouse");
  if (!MOUSE_ACTIONS.has(event.action)) fail(ERROR_CODES.INVALID_ARGUMENT, "Unsupported mouse action");
  const button = event.button ?? "none";
  if (!MOUSE_BUTTONS.has(button)) fail(ERROR_CODES.INVALID_ARGUMENT, "Unsupported mouse button");
  if (event.buttons !== void 0 && (!Number.isInteger(event.buttons) || event.buttons < 0 || event.buttons > 7)) {
    fail(ERROR_CODES.INVALID_ARGUMENT, "buttons must be an integer bitmask in [0, 7]");
  }
  const clickCount = event.clickCount ?? (event.action === "move" ? 0 : 1);
  const minimumClickCount = event.action === "move" ? 0 : 1;
  if (!Number.isInteger(clickCount) || clickCount < minimumClickCount || clickCount > 3) {
    fail(ERROR_CODES.INVALID_ARGUMENT, `clickCount must be an integer in [${minimumClickCount}, 3]`);
  }
  return {
    kind: "mouse",
    action: event.action,
    x: finite(event.x, "x", 0, 16384),
    y: finite(event.y, "y", 0, 16384),
    button: event.action === "move" && event.buttons === 0 ? "none" : button,
    ...event.buttons === void 0 ? {} : { buttons: event.buttons },
    clickCount,
    modifiers: modifiers(event.modifiers)
  };
}
function validateWheelEvent(event) {
  exactKeys(event, ["kind", "x", "y"], ["deltaX", "deltaY", "modifiers"]);
  if (event.kind !== "wheel") fail(ERROR_CODES.INVALID_ARGUMENT, "event.kind must be wheel");
  return {
    kind: "wheel",
    x: finite(event.x, "x", 0, 16384),
    y: finite(event.y, "y", 0, 16384),
    deltaX: finite(event.deltaX ?? 0, "deltaX", -1e5, 1e5),
    deltaY: finite(event.deltaY ?? 0, "deltaY", -1e5, 1e5),
    modifiers: modifiers(event.modifiers)
  };
}
function validateKeyEvent(event) {
  exactKeys(event, ["kind", "action", "key"], ["code", "modifiers"]);
  if (event.kind !== "key") fail(ERROR_CODES.INVALID_ARGUMENT, "event.kind must be key");
  if (!KEY_ACTIONS.has(event.action)) fail(ERROR_CODES.INVALID_ARGUMENT, "Unsupported key action");
  return {
    kind: "key",
    action: event.action,
    key: string(event.key, "key", 64),
    code: event.code === void 0 ? void 0 : string(event.code, "code", 64),
    modifiers: modifiers(event.modifiers)
  };
}
function validateTextEvent(event) {
  exactKeys(event, ["kind", "text"]);
  if (event.kind !== "text") fail(ERROR_CODES.INVALID_ARGUMENT, "event.kind must be text");
  if (typeof event.text !== "string" || event.text.length > MAX_TEXT_INPUT_CHARS) {
    fail(ERROR_CODES.INVALID_ARGUMENT, `text must be a string of at most ${MAX_TEXT_INPUT_CHARS} characters`);
  }
  return { kind: "text", text: event.text };
}
function validateInputEvent(event) {
  if (!isRecord(event)) fail(ERROR_CODES.INVALID_ARGUMENT, "input event must be an object");
  switch (event.kind) {
    case "mouse":
      return validateMouseEvent(event);
    case "wheel":
      return validateWheelEvent(event);
    case "key":
      return validateKeyEvent(event);
    case "text":
      return validateTextEvent(event);
    default:
      return fail(ERROR_CODES.INVALID_ARGUMENT, "Unsupported input event kind");
  }
}
function shouldTakeUserControl(event) {
  if (event.kind === "mouse" && event.action === "move") {
    if (event.buttons !== void 0) return event.buttons !== 0;
    return event.button !== "none";
  }
  return true;
}
function parseClientMessage(value) {
  if (!isRecord(value)) fail(ERROR_CODES.INVALID_ARGUMENT, "Client message must be an object");
  switch (value.type) {
    case "hello":
      exactKeys(value, ["type", "sessionId"], ["receiveFrames"]);
      if (value.receiveFrames !== void 0 && typeof value.receiveFrames !== "boolean") {
        fail(ERROR_CODES.INVALID_ARGUMENT, "receiveFrames must be a boolean");
      }
      return { type: "hello", sessionId: string(value.sessionId, "sessionId", 1024), ...value.receiveFrames === void 0 ? {} : { receiveFrames: value.receiveFrames } };
    case "navigate":
      exactKeys(value, ["type", "url"]);
      return { type: "navigate", url: string(value.url, "url", 8192) };
    case "reload":
      exactKeys(value, ["type"]);
      return { type: "reload" };
    case "back":
    case "forward":
      exactKeys(value, ["type", "sessionId"]);
      return { type: value.type, sessionId: string(value.sessionId, "sessionId", 1024) };
    case "takeControl":
    case "resumeAgent":
      exactKeys(value, ["type", "sessionId"]);
      return { type: value.type, sessionId: string(value.sessionId, "sessionId", 1024) };
    case "input":
      exactKeys(value, ["type", "event"]);
      return { type: "input", event: validateInputEvent(value.event) };
    case "frameAck":
      exactKeys(value, ["type", "sessionId", "frameId"]);
      return {
        type: "frameAck",
        sessionId: string(value.sessionId, "sessionId", 1024),
        frameId: string(value.frameId, "frameId", 1024)
      };
    default:
      return fail(ERROR_CODES.INVALID_ARGUMENT, "Unknown client message type");
  }
}
function statusMessage(sessionId, status) {
  return {
    type: "status",
    sessionId,
    url: redactUrl(status.url),
    title: status.title,
    origin: status.origin,
    ready: status.ready,
    fence: status.fence,
    revision: status.revision,
    control: status.control,
    generation: status.generation,
    targetId: status.targetId,
    approvedOrigins: Array.isArray(status.approvedOrigins) ? [...status.approvedOrigins] : [],
    capabilities: { ...DEFAULT_CAPABILITIES, ...status.capabilities ?? {} }
  };
}
function frameMessage(sessionId, frame) {
  return {
    type: "frame",
    sessionId,
    frameId: frame.frameId,
    mime: "image/jpeg",
    data: frame.data,
    metadata: {
      ...frame.metadata,
      targetId: frame.targetId,
      generation: frame.generation,
      control: frame.control
    }
  };
}
function revealMessage(sessionId) {
  return { type: "reveal", sessionId };
}
function errorMessage(sessionId, error) {
  const normalized = error instanceof HostError ? error : new HostError(ERROR_CODES.INTERNAL, "Operation failed", { cause: error });
  return { type: "error", sessionId, code: normalized.code, message: publicErrorMessage(normalized.code) };
}

// packages/host/src/service.js
import { EventEmitter } from "node:events";
import { execFile as execFile2 } from "node:child_process";
import { createHash as createHash4 } from "node:crypto";
import { lookup as lookup2 } from "node:dns/promises";
import { isIP } from "node:net";
import { promisify as promisify3 } from "node:util";
import fs4 from "node:fs/promises";
import os4 from "node:os";
import path5 from "node:path";

// packages/host/src/assets.js
init_errors();
import { createHash as createHash2, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
var ALLOWED_MIME = /* @__PURE__ */ new Set(["image/jpeg", "image/png", "image/webp"]);
function safeName(name2) {
  const base = path.basename(String(name2 ?? "agent-browser.jpg")).replace(/[\u0000-\u001f\u007f/\\]/gu, "_").slice(0, 128);
  return base || "agent-browser.jpg";
}
function detectMime(bytes) {
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  return null;
}
function isInside(rootDir, filePath) {
  return path.dirname(path.resolve(filePath)) === path.resolve(rootDir);
}
var AssetStore = class {
  constructor({ rootDir, maxBytes = 32 * 1024 * 1024, ttlMs = 15 * 60 * 1e3 } = {}) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new TypeError("AssetStore maxBytes must be a positive safe integer");
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new TypeError("AssetStore ttlMs must be a positive safe integer");
    this.rootDir = rootDir;
    this.maxBytes = maxBytes;
    this.ttlMs = ttlMs;
    this.records = /* @__PURE__ */ new Map();
    this.totalBytes = 0;
    this.queue = Promise.resolve();
  }
  enqueue(operation) {
    const result = this.queue.then(operation, operation);
    this.queue = result.then(() => {
    }, () => {
    });
    return result;
  }
  async init() {
    if (!this.rootDir) throw new TypeError("AssetStore requires rootDir");
    await fs.mkdir(this.rootDir, { recursive: true, mode: 448 });
    await this.reconcile();
  }
  async reconcile() {
    this.records.clear();
    this.totalBytes = 0;
    const entries = await fs.readdir(this.rootDir, { withFileTypes: true });
    for (const entry of entries) {
      const filePath = path.join(this.rootDir, entry.name);
      if (entry.isSymbolicLink()) {
        await fs.rm(filePath, { force: true }).catch(() => {
        });
        continue;
      }
      if (!entry.isFile()) continue;
      let stat;
      try {
        stat = await fs.lstat(filePath);
      } catch {
        continue;
      }
      if (stat.size === 0 || stat.size > this.maxBytes || stat.mtimeMs + this.ttlMs <= Date.now()) {
        await fs.rm(filePath, { force: true }).catch(() => {
        });
        continue;
      }
      let bytes;
      try {
        bytes = await fs.readFile(filePath);
      } catch {
        await fs.rm(filePath, { force: true }).catch(() => {
        });
        continue;
      }
      const mime = detectMime(bytes);
      if (!mime || bytes.length !== stat.size) {
        await fs.rm(filePath, { force: true }).catch(() => {
        });
        continue;
      }
      await fs.chmod(filePath, 384).catch(() => {
      });
      const asset = {
        assetId: entry.name,
        name: entry.name,
        mime,
        bytes: bytes.length,
        sha256: createHash2("sha256").update(bytes).digest("hex"),
        createdAt: stat.mtimeMs,
        expiresAt: stat.mtimeMs + this.ttlMs,
        path: filePath
      };
      this.records.set(entry.name, { asset, filePath, lastAccessAt: stat.mtimeMs });
      this.totalBytes += bytes.length;
    }
    await this.sweepInternal(Date.now());
    await this.enforceBudget(0);
  }
  async sweepInternal(now) {
    for (const [assetId, record] of this.records) {
      if (record.asset.expiresAt <= now) await this.deleteInternal(assetId);
    }
  }
  async enforceBudget(incomingBytes = 0) {
    const candidates = [...this.records.values()].sort((left, right) => (left.lastAccessAt ?? left.asset.createdAt) - (right.lastAccessAt ?? right.asset.createdAt));
    for (const record of candidates) {
      if (this.totalBytes + incomingBytes <= this.maxBytes) break;
      await this.deleteInternal(record.asset.assetId);
    }
  }
  async deleteInternal(assetId) {
    const record = this.records.get(assetId);
    if (!record) return false;
    if (!isInside(this.rootDir, record.filePath)) fail(ERROR_CODES.INTERNAL, "Asset path escaped the asset directory");
    this.records.delete(assetId);
    this.totalBytes = Math.max(0, this.totalBytes - record.asset.bytes);
    await fs.rm(record.filePath, { force: true }).catch(() => {
    });
    return true;
  }
  put({ data, mime, name: name2, origin, sessionId }, signal) {
    return this.enqueue(async () => {
      throwIfAborted(signal);
      if (!Buffer.isBuffer(data) && !(data instanceof Uint8Array)) {
        fail(ERROR_CODES.INVALID_ARGUMENT, "Asset data must be bytes");
      }
      const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
      if (bytes.length === 0 || bytes.length > this.maxBytes) {
        fail(ERROR_CODES.INVALID_ARGUMENT, `Asset size must be in [1, ${this.maxBytes}]`);
      }
      if (!ALLOWED_MIME.has(mime)) fail(ERROR_CODES.INVALID_ARGUMENT, `Unsupported asset MIME: ${mime}`);
      await this.sweepInternal(Date.now());
      await this.enforceBudget(bytes.length);
      throwIfAborted(signal);
      const assetId = randomUUID();
      const filePath = path.join(this.rootDir, assetId);
      let handle;
      try {
        handle = await fs.open(filePath, "wx", 384);
        await handle.writeFile(bytes);
        await handle.sync();
        throwIfAborted(signal);
      } catch (error) {
        await handle?.close().catch(() => {
        });
        await fs.rm(filePath, { force: true }).catch(() => {
        });
        throw error;
      } finally {
        await handle?.close().catch(() => {
        });
      }
      const now = Date.now();
      const asset = {
        assetId,
        name: safeName(name2),
        mime,
        bytes: bytes.length,
        sha256: createHash2("sha256").update(bytes).digest("hex"),
        createdAt: now,
        expiresAt: now + this.ttlMs,
        path: filePath,
        ...origin ? { origin } : {},
        ...sessionId ? { sessionId } : {}
      };
      this.records.set(assetId, { asset, filePath, lastAccessAt: now });
      this.totalBytes += bytes.length;
      return { asset, bytes, path: filePath, mime, expiresAt: asset.expiresAt };
    });
  }
  async get(assetId, signal) {
    throwIfAborted(signal);
    const record = this.records.get(assetId);
    if (!record) fail(ERROR_CODES.INVALID_ARGUMENT, "Unknown asset");
    if (record.asset.expiresAt <= Date.now()) {
      await this.delete(assetId);
      fail(ERROR_CODES.INVALID_ARGUMENT, "Asset expired");
    }
    const bytes = await fs.readFile(record.filePath);
    throwIfAborted(signal);
    record.lastAccessAt = Date.now();
    return bytes;
  }
  delete(assetId) {
    return this.enqueue(() => this.deleteInternal(assetId));
  }
  sweep(now = Date.now()) {
    return this.enqueue(async () => {
      await this.sweepInternal(now);
      await this.enforceBudget(0);
    });
  }
  close() {
    return this.enqueue(async () => {
      for (const assetId of [...this.records.keys()]) await this.deleteInternal(assetId);
      const entries = await fs.readdir(this.rootDir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (entry.isFile() || entry.isSymbolicLink()) {
          await fs.rm(path.join(this.rootDir, entry.name), { force: true }).catch(() => {
          });
        }
      }
      this.totalBytes = 0;
    });
  }
};

// packages/host/src/chromium.js
import { spawn as spawn2 } from "node:child_process";
import fs3 from "node:fs/promises";
import os2 from "node:os";
import path3 from "node:path";

// packages/host/src/cdp-pipe.js
init_errors();
var CDP_METHOD_ALLOWLIST = /* @__PURE__ */ new Set([
  "Target.createTarget",
  "Target.createBrowserContext",
  "Target.disposeBrowserContext",
  "Target.attachToTarget",
  "Target.detachFromTarget",
  "Target.closeTarget",
  "Target.getTargetInfo",
  "Target.setAutoAttach",
  "Fetch.enable",
  "Fetch.continueRequest",
  "Fetch.continueResponse",
  "Fetch.failRequest",
  "Runtime.runIfWaitingForDebugger",
  "Runtime.evaluate",
  "Page.enable",
  "Page.disable",
  "Page.addScriptToEvaluateOnNewDocument",
  "Page.bringToFront",
  "Page.navigate",
  "Page.reload",
  "Page.getFrameTree",
  "Page.getNavigationHistory",
  "Page.navigateToHistoryEntry",
  "Page.captureScreenshot",
  "Page.startScreencast",
  "Page.stopScreencast",
  "Page.screencastFrameAck",
  "Page.setDownloadBehavior",
  "Page.setInterceptFileChooserDialog",
  "Page.handleJavaScriptDialog",
  "Runtime.enable",
  "DOM.enable",
  "DOM.getDocument",
  "DOM.querySelectorAll",
  "DOM.describeNode",
  "DOM.getBoxModel",
  "DOM.focus",
  "DOM.scrollIntoViewIfNeeded",
  "Accessibility.enable",
  "Accessibility.getFullAXTree",
  "Input.dispatchMouseEvent",
  "Input.dispatchKeyEvent",
  "Input.insertText",
  "Emulation.setDeviceMetricsOverride",
  "Emulation.setFocusEmulationEnabled",
  "Browser.close"
]);
function cdpError(method, error) {
  return new HostError(
    ERROR_CODES.CDP_ERROR,
    "The browser command failed",
    { method, cdpCode: error?.code, cdpData: error?.data, cause: error }
  );
}
function cancelledError(method) {
  return new HostError(ERROR_CODES.CANCELLED, "Operation cancelled", { method });
}
var CdpPipeClient = class {
  constructor({ input, output, onEvent, timeoutMs = 1e4, maxMessageBytes = 16 * 1024 * 1024, startupMethods = [], closeDetails = null }) {
    if (!input || !output || typeof input.write !== "function" || typeof output.on !== "function") {
      throw new TypeError("CdpPipeClient requires readable and writable streams");
    }
    this.input = input;
    this.output = output;
    this.onEvent = onEvent;
    this.timeoutMs = timeoutMs;
    this.maxMessageBytes = maxMessageBytes;
    this.startupMethods = new Set(startupMethods);
    this.startup = true;
    this.sequence = 0;
    this.pending = /* @__PURE__ */ new Map();
    this.buffer = Buffer.alloc(0);
    this.closed = false;
    this.attachmentGeneration = /* @__PURE__ */ new Map();
    this.detachedSessions = /* @__PURE__ */ new Set();
    this.closeDetails = closeDetails;
    this.onData = (chunk) => this.handleChunk(chunk);
    this.onError = (error) => this.closeWithError(error);
    this.onClose = () => this.closeWithError(new HostError(ERROR_CODES.CONNECTION_LOST, "CDP pipe closed"));
    output.on("data", this.onData);
    output.on("error", this.onError);
    output.on("close", this.onClose);
    input.on("error", this.onError);
  }
  /** 记下一次附着：同一 sessionId 再次附着 ⇒ 世代 +1（旧世代当场失效）。 */
  markSessionAttached(sessionId) {
    if (typeof sessionId !== "string" || !sessionId) return null;
    this.attachmentGeneration.set(sessionId, (this.attachmentGeneration.get(sessionId) ?? 0) + 1);
    this.detachedSessions.delete(sessionId);
    return this.attachmentGeneration.get(sessionId);
  }
  /** 记下一次 detach：此后打到该 sessionId 的命令一律 fail fast，不落字节。 */
  markSessionDetached(sessionId) {
    if (typeof sessionId !== "string" || !sessionId) return;
    this.detachedSessions.add(sessionId);
    if (!this.attachmentGeneration.has(sessionId)) this.attachmentGeneration.set(sessionId, 0);
    for (const entry of this.pending.values()) {
      if (entry.sessionId === sessionId) {
        this.pending.delete(entry.id);
        entry.reject(new HostError(ERROR_CODES.CDP_ERROR, "CDP session is no longer attached", { method: entry.method, sessionId }));
      }
    }
  }
  /** 世代是否仍是当初那一次附着（附着身份在异步 hop 之后的重验尺）。 */
  assertAttachmentCurrent(sessionId, generation) {
    if (typeof sessionId !== "string" || !sessionId) return true;
    if (this.detachedSessions.has(sessionId)) return false;
    return generation === void 0 || generation === null || this.attachmentGeneration.get(sessionId) === generation;
  }
  send(method, params = {}, sessionId, signal, { attachmentGeneration } = {}) {
    if (this.closed) return Promise.reject(this.withLaunchCause(new HostError(ERROR_CODES.CONNECTION_LOST, "CDP pipe is closed")));
    if (signal?.aborted) return Promise.reject(cancelledError(method));
    const startupAllowed = this.startup && this.startupMethods.has(method);
    if (!CDP_METHOD_ALLOWLIST.has(method) && !startupAllowed) {
      return Promise.reject(new HostError(ERROR_CODES.CDP_ERROR, "CDP method is not allowlisted", { method }));
    }
    if (typeof sessionId === "string" && sessionId && this.detachedSessions.has(sessionId)) {
      return Promise.reject(new HostError(ERROR_CODES.CDP_ERROR, "CDP session is no longer attached", { method, sessionId }));
    }
    if (attachmentGeneration !== void 0 && attachmentGeneration !== null && this.attachmentGeneration.get(sessionId) !== attachmentGeneration) {
      return Promise.reject(new HostError(ERROR_CODES.CDP_ERROR, "CDP session attachment changed", {
        method,
        sessionId,
        expected: attachmentGeneration,
        actual: this.attachmentGeneration.get(sessionId) ?? null
      }));
    }
    const id = ++this.sequence;
    const message = { id, method, params, ...sessionId ? { sessionId } : {} };
    const payload = Buffer.from(`${JSON.stringify(message)}\0`, "utf8");
    if (payload.length > this.maxMessageBytes) {
      return Promise.reject(new HostError(ERROR_CODES.CDP_ERROR, "CDP request exceeds the pipe budget", { method }));
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const settle = (callback, value) => {
        if (settled) return;
        settled = true;
        cleanup();
        callback(value);
      };
      const onAbort = () => settle(reject, cancelledError(method));
      const entry = {
        resolve: (value) => settle(resolve, value),
        reject: (error) => settle(reject, error),
        method,
        sessionId
      };
      timer = setTimeout(() => {
        this.pending.delete(id);
        entry.reject(this.withLaunchCause(new HostError(ERROR_CODES.CDP_ERROR, "CDP command timed out", { method })));
      }, this.timeoutMs);
      this.pending.set(id, entry);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) {
        onAbort();
        return;
      }
      try {
        this.input.write(payload, (error) => {
          if (error) {
            this.pending.delete(id);
            entry.reject(this.withLaunchCause(cdpError(method, error)));
          }
        });
      } catch (error) {
        this.pending.delete(id);
        entry.reject(this.withLaunchCause(cdpError(method, error)));
      }
    });
  }
  handleChunk(chunk) {
    if (this.closed) return;
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (this.buffer.length + bytes.length > this.maxMessageBytes + 4) {
      this.closeWithError(new HostError(ERROR_CODES.CDP_ERROR, "CDP pipe message exceeds the pipe budget"));
      return;
    }
    this.buffer = this.buffer.length === 0 ? bytes : Buffer.concat([this.buffer, bytes]);
    while (!this.closed) {
      const index = this.buffer.indexOf(0);
      if (index < 0) break;
      if (index > this.maxMessageBytes) {
        this.closeWithError(new HostError(ERROR_CODES.CDP_ERROR, "CDP pipe message exceeds the pipe budget"));
        return;
      }
      const body = this.buffer.subarray(0, index);
      this.buffer = this.buffer.subarray(index + 1);
      if (body.length === 0) continue;
      let message;
      try {
        message = JSON.parse(body.toString("utf8"));
      } catch (error) {
        this.closeWithError(new HostError(ERROR_CODES.CDP_ERROR, "CDP pipe returned invalid JSON", { cause: error }));
        return;
      }
      this.handleMessage(message);
    }
  }
  handleMessage(message) {
    if (!message || typeof message !== "object") return;
    if (message.id !== void 0) {
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      if (message.error) entry.reject(cdpError(entry.method, message.error));
      else {
        if (entry.method === "Target.attachToTarget" && typeof message.result?.sessionId === "string") {
          this.markSessionAttached(message.result.sessionId);
        }
        entry.resolve(message.result);
      }
      return;
    }
    if (typeof message.method === "string") {
      if (message.method === "Target.detachedFromTarget") {
        this.markSessionDetached(message.params?.sessionId);
      } else if (message.method === "Target.attachedToTarget") {
        this.markSessionAttached(message.params?.sessionId);
      }
      try {
        this.onEvent?.(message);
      } catch (error) {
        this.closeWithError(error);
      }
    }
  }
  /** Attach the launch snapshot to a transport error. Never throws, never
   *  replaces what is already there, and stays silent when no launcher context
   *  was supplied (so a plain pipe keeps its original error shape). */
  withLaunchCause(error) {
    if (!error || !this.closeDetails) return error;
    let startup;
    try {
      startup = typeof this.closeDetails === "function" ? this.closeDetails() : this.closeDetails;
    } catch {
      return error;
    }
    if (!startup) return error;
    if (error.details && error.details.startup === void 0) {
      try {
        error.details = { ...error.details, startup };
      } catch {
      }
    } else if (!error.details) {
      try {
        error.details = { startup };
      } catch {
      }
    }
    return error;
  }
  closeWithError(error) {
    if (this.closed) return;
    error = this.withLaunchCause(error);
    this.closed = true;
    this.output.off("data", this.onData);
    this.output.off("error", this.onError);
    this.output.off("close", this.onClose);
    this.input.off("error", this.onError);
    for (const entry of this.pending.values()) entry.reject(error);
    this.pending.clear();
    this.buffer = Buffer.alloc(0);
  }
  completeStartup() {
    this.startup = false;
    this.startupMethods.clear();
  }
  close() {
    this.closeWithError(new HostError(ERROR_CODES.CONNECTION_LOST, "CDP pipe closed"));
  }
};

// packages/host/src/chromium.js
init_errors();

// packages/host/helper/sandbox-launch.mjs
import fsSync from "node:fs";
import { spawn, execFile } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import fs2 from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path2 from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
var execFileAsync = promisify(execFile);
var sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
var PROTOCOL_VERSION = 1;
var FORBIDDEN_CHROMIUM_FLAGS = Object.freeze([
  "--no-sandbox",
  "--disable-setuid-sandbox",
  "--remote-debugging-port"
]);
var DEFAULT_HELPER_APP_CANDIDATES = [
  new URL("./build/SandboxChromiumHelper.app", import.meta.url),
  new URL("./helper/build/SandboxChromiumHelper.app", import.meta.url),
  new URL("../../host/helper/build/SandboxChromiumHelper.app", import.meta.url)
].map((candidate) => fileURLToPath(candidate));
var HANDSHAKE_MAX_BYTES = 4096;
var MAX_PUMP_BUFFER_BYTES = 32 * 1024 * 1024;
async function resolveDefaultHelperApp() {
  for (const candidate of DEFAULT_HELPER_APP_CANDIDATES) {
    try {
      await fs2.access(candidate);
      return candidate;
    } catch {
    }
  }
  fail2("UNSAFE_HELPER_APP", "Cannot locate the prebuilt SandboxChromiumHelper.app", { candidates: DEFAULT_HELPER_APP_CANDIDATES });
}
var SandboxLaunchError = class extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "SandboxLaunchError";
    this.code = code;
    this.details = details;
  }
};
function fail2(code, message, details) {
  throw new SandboxLaunchError(code, message, details);
}
function safeEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}
function shellQuote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
function isForbiddenArgument(argument) {
  return FORBIDDEN_CHROMIUM_FLAGS.some((flag) => argument === flag || argument.startsWith(`${flag}=`));
}
function assertSafeChromiumArgs(args) {
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string" || arg.includes("\0"))) {
    fail2("INVALID_CHROMIUM_ARGUMENT", "Chromium arguments must be an array of NUL-free strings");
  }
  for (const argument of args) {
    if (isForbiddenArgument(argument)) {
      fail2("UNSAFE_CHROMIUM_ARGUMENT", `Chromium argument is forbidden: ${argument}`, { argument });
    }
  }
}
async function lstat(filePath) {
  try {
    return await fs2.lstat(filePath);
  } catch (error) {
    if (error.code === "ENOENT") return void 0;
    throw error;
  }
}
async function assertRegularFile(filePath, { executable = false, mode, owner = process.getuid?.() } = {}) {
  const stat = await lstat(filePath);
  if (!stat || !stat.isFile() || stat.isSymbolicLink()) {
    fail2("UNSAFE_FILE", `Expected a regular non-symlink file: ${filePath}`, { path: filePath });
  }
  if (owner !== null && stat.uid !== owner) {
    fail2("UNSAFE_FILE", `File owner mismatch: ${filePath}`, { path: filePath, uid: stat.uid, expectedUid: owner });
  }
  if (mode !== void 0 && (stat.mode & 4095) !== mode) {
    fail2("UNSAFE_FILE_PERMISSIONS", `Unexpected mode on ${filePath}`, { path: filePath, mode: stat.mode & 4095 });
  }
  if (executable && (stat.mode & 73) === 0) {
    fail2("UNSAFE_FILE", `File is not executable: ${filePath}`, { path: filePath });
  }
  return stat;
}
async function assertDirectory(dirPath, { mode } = {}) {
  const stat = await lstat(dirPath);
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) {
    fail2("UNSAFE_DIRECTORY", `Expected a real directory: ${dirPath}`, { path: dirPath });
  }
  if (stat.uid !== process.getuid?.()) {
    fail2("UNSAFE_DIRECTORY", `Directory is not owned by the Host user: ${dirPath}`, { path: dirPath, uid: stat.uid });
  }
  if (mode !== void 0 && (stat.mode & 511) !== mode) {
    fail2("UNSAFE_DIRECTORY_PERMISSIONS", `Unexpected mode on ${dirPath}`, { path: dirPath, mode: stat.mode & 511 });
  }
  return stat;
}
async function assertRuntimeRoot(dirPath) {
  const stat = await lstat(dirPath);
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) {
    fail2("UNSAFE_RUNTIME_DIRECTORY", `Expected a real runtime root: ${dirPath}`, { path: dirPath });
  }
  if (stat.uid === process.getuid?.()) return stat;
  const mode = stat.mode & 4095;
  if (stat.uid === 0 && (mode & 512) !== 0 && (mode & 2) !== 0) return stat;
  fail2("UNSAFE_RUNTIME_DIRECTORY", `Runtime root is not safely owned: ${dirPath}`, { path: dirPath, uid: stat.uid, mode });
}
function runtimeSocketPathTooLong(runtimeRoot) {
  return Buffer.byteLength(path2.join(runtimeRoot, "dsh-ab-launch-XXXXXX", "helper.sock"), "utf8") >= 100;
}
async function selectRuntimeRoot(explicitRoot) {
  if (explicitRoot) return path2.resolve(explicitRoot);
  const preferred = path2.resolve(os.tmpdir());
  const candidate = runtimeSocketPathTooLong(preferred) ? "/tmp" : preferred;
  try {
    return await fs2.realpath(candidate);
  } catch (error) {
    fail2("UNSAFE_RUNTIME_DIRECTORY", "Temporary directory path is too long and /tmp is unavailable", { cause: error.message });
  }
}
async function writePrivateFile(filePath, value) {
  const data = Buffer.from(typeof value === "string" ? value : `${JSON.stringify(value)}
`, "utf8");
  const handle = await fs2.open(filePath, "wx", 384);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs2.chmod(filePath, 384);
}
async function readPrivateJson(filePath, code) {
  const stat = await assertRegularFile(filePath, { mode: 384 });
  let parsed;
  try {
    parsed = JSON.parse(await fs2.readFile(filePath, "utf8"));
  } catch (error) {
    fail2(code, `Invalid JSON in ${filePath}`, { path: filePath, cause: error.message });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    fail2(code, `Expected a JSON object in ${filePath}`, { path: filePath });
  }
  return { parsed, stat };
}
function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 1;
}
function validateReady(context, ready) {
  if (!ready || typeof ready !== "object") fail2("INVALID_READY", "Ready record is missing");
  if (ready.protocolVersion !== PROTOCOL_VERSION) fail2("INVALID_READY", "Unsupported helper protocol version");
  if (!safeEqual(ready.launchId, context.launchId)) fail2("READY_MISMATCH", "Ready launchId does not match this launch");
  if (!safeEqual(ready.token, context.token)) fail2("READY_MISMATCH", "Ready token does not match this launch");
  if (ready.hostPid !== context.hostPid) fail2("READY_PID_MISMATCH", "Ready Host PID does not match this launch");
  if (ready.socketPath !== context.socketPath) fail2("READY_MISMATCH", "Ready socket path does not match this launch");
  if (ready.chromiumPath !== context.chromiumPath) fail2("READY_MISMATCH", "Ready Chromium path does not match this launch");
  if (!positiveInteger(ready.helperPid) || !positiveInteger(ready.chromiumPid)) {
    fail2("INVALID_READY", "Ready record contains invalid process IDs");
  }
  if (ready.helperPid === ready.chromiumPid || ready.processGroupId !== ready.chromiumPid) {
    fail2("INVALID_READY", "Ready record contains an invalid process group");
  }
  if (!Number.isFinite(ready.readyAtMs)) fail2("INVALID_READY", "Ready record has no valid timestamp");
  const ageMs = Date.now() - ready.readyAtMs;
  if (ageMs > context.readyMaxAgeMs) fail2("STALE_READY", "Helper ready record is stale", { ageMs });
  if (ageMs < -5e3) fail2("INVALID_READY", "Helper ready record is too far in the future", { ageMs });
  return ready;
}
async function validateReadyProcesses(ready) {
  if (!await pidAlive(ready.helperPid)) {
    fail2("READY_PID_MISMATCH", "Helper PID from ready record is not alive", { pid: ready.helperPid });
  }
  if (!await pidAlive(ready.chromiumPid)) {
    fail2("READY_PID_MISMATCH", "Chromium PID from ready record is not alive", { pid: ready.chromiumPid });
  }
}
function validateCleanupRecord(context, record, kind) {
  const invalid = (message) => fail2("UNSAFE_CLEANUP_RECORD", `${message}: ${kind}`, { kind });
  if (!record || typeof record !== "object" || Array.isArray(record)) invalid("Malformed process record");
  if (record.protocolVersion !== PROTOCOL_VERSION) invalid("Unsupported protocol version");
  if (!safeEqual(record.launchId, context.launchId)) invalid("Launch ID mismatch");
  if (!safeEqual(record.token, context.token)) invalid("Token mismatch");
  if (record.hostPid !== context.hostPid) invalid("Host PID mismatch");
  if (record.chromiumPath !== context.chromiumPath) invalid("Chromium path mismatch");
  if (!positiveInteger(record.helperPid) || !positiveInteger(record.chromiumPid)) invalid("Invalid process IDs");
  if (record.helperPid === record.chromiumPid || record.processGroupId !== record.chromiumPid) invalid("Invalid process group");
  if (kind === "ready" && record.socketPath !== context.socketPath) invalid("Socket path mismatch");
  const timestamp = kind === "ready" ? record.readyAtMs : record.spawnedAtMs;
  if (!Number.isFinite(timestamp)) invalid("Invalid timestamp");
  return record;
}
async function readReadyForWait(context) {
  if (!await lstat(context.readyPath)) return void 0;
  const { parsed } = await readPrivateJson(context.readyPath, "INVALID_READY");
  return parsed;
}
async function readCleanupRecord(context, filePath, kind) {
  if (!await lstat(filePath)) return { status: "missing" };
  try {
    const { parsed } = await readPrivateJson(filePath, "INVALID_PROCESS_RECORD");
    return { status: "valid", record: validateCleanupRecord(context, parsed, kind) };
  } catch (error) {
    return { status: "invalid", error };
  }
}
async function validateSocket(context) {
  const stat = await lstat(context.socketPath);
  if (!stat || !stat.isSocket()) fail2("UNSAFE_SOCKET", "Helper socket is missing or is not a socket");
  if (stat.uid !== process.getuid?.()) fail2("UNSAFE_SOCKET", "Helper socket is not owned by the Host user");
  if ((stat.mode & 511) !== 384) {
    fail2("UNSAFE_SOCKET_PERMISSIONS", "Helper socket must have mode 0600", { mode: stat.mode & 511 });
  }
  return stat;
}
async function createLaunch(options = {}) {
  if (process.platform !== "darwin") fail2("UNSUPPORTED_PLATFORM", "Sandbox launch helper currently supports macOS only");
  const runtimeRoot = await selectRuntimeRoot(options.runtimeRoot);
  await assertRuntimeRoot(runtimeRoot);
  if (runtimeSocketPathTooLong(runtimeRoot)) {
    fail2("UNSAFE_RUNTIME_DIRECTORY", "Runtime socket path exceeds the macOS sockaddr_un limit", { runtimeRoot });
  }
  const helperAppPath = path2.resolve(options.helperAppPath ?? await resolveDefaultHelperApp());
  const helperExecutablePath = path2.join(helperAppPath, "Contents", "MacOS", "SandboxChromiumHelper");
  await assertDirectory(helperAppPath);
  await assertRegularFile(path2.join(helperAppPath, "Contents", "Info.plist"));
  const helperPlist = await fs2.readFile(path2.join(helperAppPath, "Contents", "Info.plist"), "utf8");
  if (!/<key>LSUIElement<\/key>\s*<true\s*\/>/.test(helperPlist)) {
    fail2("UNSAFE_HELPER_APP", "Helper app must declare LSUIElement=true");
  }
  await assertRegularFile(helperExecutablePath, { executable: true });
  const chromiumPath = path2.resolve(options.chromiumPath ?? "");
  await assertRegularFile(chromiumPath, { executable: true });
  const chromiumLauncherPath = options.chromiumLauncherPath ? path2.resolve(options.chromiumLauncherPath) : void 0;
  if (chromiumLauncherPath) await assertRegularFile(chromiumLauncherPath, { executable: true, owner: null });
  const profileDir = path2.resolve(options.profileDir ?? "");
  const profileStat = await lstat(profileDir);
  if (!profileStat || !profileStat.isDirectory() || profileStat.isSymbolicLink()) {
    fail2("UNSAFE_PROFILE_DIRECTORY", "Chromium profile must be a real directory, not a symlink", { path: profileDir });
  }
  if (profileStat.uid !== process.getuid?.()) {
    fail2("UNSAFE_PROFILE_DIRECTORY", "Chromium profile is not owned by the Host user", { path: profileDir, uid: profileStat.uid });
  }
  const requestedArgs = options.chromiumArgs ?? [];
  assertSafeChromiumArgs(requestedArgs);
  for (const argument of requestedArgs) {
    if (argument === "--headless" || argument.startsWith("--headless=")) {
      fail2("UNSAFE_CHROMIUM_ARGUMENT", "Headless mode is owned by the sandbox launcher", { argument });
    }
    if (argument === "--remote-debugging-pipe" || argument.startsWith("--remote-debugging-pipe=")) {
      fail2("UNSAFE_CHROMIUM_ARGUMENT", "Remote debugging pipe mode is owned by the sandbox launcher", { argument });
    }
    if (argument === "--user-data-dir" || argument.startsWith("--user-data-dir=")) {
      fail2("UNSAFE_CHROMIUM_ARGUMENT", "Profile selection is owned by the sandbox launcher", { argument });
    }
  }
  const chromiumArgs = [
    "--headless=new",
    "--remote-debugging-pipe",
    `--user-data-dir=${profileDir}`,
    ...requestedArgs
  ];
  assertSafeChromiumArgs(chromiumArgs);
  const runtimeDir = await fs2.mkdtemp(path2.join(runtimeRoot, "dsh-ab-launch-"));
  await fs2.chmod(runtimeDir, 448);
  const context = {
    runtimeRoot,
    runtimeDir,
    socketPath: path2.join(runtimeDir, "helper.sock"),
    readyPath: path2.join(runtimeDir, "ready.json"),
    spawnPath: path2.join(runtimeDir, "spawn.json"),
    configPath: path2.join(runtimeDir, "config.json"),
    logPath: path2.join(runtimeDir, "helper.log"),
    helperAppPath,
    helperExecutablePath,
    launcherAppPath: path2.join(runtimeDir, "Launcher.app"),
    launcherExecutablePath: path2.join(runtimeDir, "Launcher.app", "Contents", "MacOS", "Launcher"),
    launcherPlistPath: path2.join(runtimeDir, "Launcher.app", "Contents", "Info.plist"),
    chromiumPath,
    chromiumLauncherPath,
    chromiumCommandHint: path2.resolve(options.chromiumCommandHint ?? chromiumPath),
    profileDir,
    chromiumArgs,
    launchId: randomBytes(16).toString("hex"),
    token: randomBytes(32).toString("hex"),
    hostPid: process.pid,
    readyMaxAgeMs: Number.isFinite(options.readyMaxAgeMs) ? options.readyMaxAgeMs : 1e4
  };
  if (Buffer.byteLength(context.socketPath, "utf8") >= 100) {
    await fs2.rmdir(runtimeDir);
    fail2("UNSAFE_RUNTIME_DIRECTORY", "Runtime socket path exceeds the macOS sockaddr_un limit");
  }
  const config = {
    protocolVersion: PROTOCOL_VERSION,
    configPath: context.configPath,
    helperExecutablePath: context.helperExecutablePath,
    launchId: context.launchId,
    token: context.token,
    hostPid: context.hostPid,
    runtimeDir: context.runtimeDir,
    socketPath: context.socketPath,
    readyPath: context.readyPath,
    spawnPath: context.spawnPath,
    logPath: context.logPath,
    chromiumPath: context.chromiumPath,
    chromiumLauncherPath: context.chromiumLauncherPath,
    chromiumArgs: context.chromiumArgs,
    profileDir: context.profileDir,
    handshakeTimeoutMs: Number.isFinite(options.handshakeTimeoutMs) ? options.handshakeTimeoutMs : 5e3,
    acceptTimeoutMs: Number.isFinite(options.acceptTimeoutMs) ? options.acceptTimeoutMs : 1e4,
    launchTimeoutMs: Number.isFinite(options.launchTimeoutMs) ? options.launchTimeoutMs : 1e4
  };
  context.config = config;
  try {
    await writePrivateFile(context.configPath, config);
    await fs2.mkdir(path2.dirname(context.launcherExecutablePath), { recursive: true, mode: 448 });
    await writePrivateFile(context.launcherPlistPath, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key><string>Launcher</string>
  <key>CFBundleIdentifier</key><string>local.dsh.agent-browser.sandbox-helper.${context.launchId}</string>
  <key>CFBundleName</key><string>SandboxChromiumLauncher</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSBackgroundOnly</key><true/>
  <key>LSUIElement</key><true/>
</dict>
</plist>
`);
    await writePrivateFile(context.launcherExecutablePath, `#!/bin/sh
exec ${shellQuote(context.helperExecutablePath)} --config ${shellQuote(context.configPath)}
`);
    await fs2.chmod(context.launcherExecutablePath, 448);
  } catch (error) {
    await removeRuntimeDirectory(context).catch(() => {
    });
    throw error;
  }
  return context;
}
async function stopLaunchChild(child) {
  if (!child || child.exitCode != null || child.signalCode != null) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  try {
    child.kill("SIGKILL");
  } catch {
  }
  await Promise.race([exited, sleep(1e3)]);
}
async function launchHelper(context, { timeoutMs = context.config?.launchTimeoutMs ?? 1e4, spawnProcess = spawn } = {}) {
  await assertDirectory(context.runtimeDir, { mode: 448 });
  await assertRegularFile(context.configPath, { mode: 384 });
  await assertRegularFile(context.helperExecutablePath, { executable: true });
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    fail2("INVALID_LAUNCH_TIMEOUT", "Launch timeout must be a positive integer");
  }
  let child;
  try {
    child = spawnProcess("/usr/bin/open", [
      "-n",
      "-g",
      context.launcherAppPath
    ], { stdio: "ignore" });
  } catch (error) {
    throw new SandboxLaunchError("HELPER_LAUNCH_FAILED", `Could not spawn LaunchServices open: ${error.message}`, { cause: error.message });
  }
  try {
    await new Promise((resolve, reject) => {
      let settled = false;
      const cleanupListeners = () => {
        child.off("error", onError);
        child.off("exit", onExit);
      };
      const finish = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanupListeners();
        if (error) reject(error);
        else resolve();
      };
      const onError = (error) => finish(new SandboxLaunchError("HELPER_LAUNCH_FAILED", `LaunchServices open failed: ${error.message}`, { cause: error.message }));
      const onExit = (code, signal) => {
        if (code === 0) finish();
        else finish(new SandboxLaunchError("HELPER_LAUNCH_FAILED", `LaunchServices open exited with ${code ?? signal ?? "unknown"}`, { code, signal }));
      };
      const timer = setTimeout(async () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanupListeners();
        const error = new SandboxLaunchError("HELPER_LAUNCH_TIMEOUT", `LaunchServices open did not exit within ${timeoutMs}ms`, { timeoutMs });
        try {
          await stopLaunchChild(child);
        } catch (stopError) {
          error.stopError = stopError;
        } finally {
          reject(error);
        }
      }, timeoutMs);
      child.once("error", onError);
      child.once("exit", onExit);
    });
  } catch (error) {
    if (error.code === "HELPER_LAUNCH_TIMEOUT") {
      try {
        await cleanupLaunch(context);
      } catch (cleanupError) {
        error.cleanupError = cleanupError;
      }
    }
    throw error;
  }
}
async function waitForReady(context, { timeoutMs = 1e4 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ready = await readReadyForWait(context);
    if (ready) {
      validateReady(context, ready);
      await validateReadyProcesses(ready);
      await validateSocket(context);
      return ready;
    }
    await sleep(25);
  }
  fail2("HELPER_LAUNCH_TIMEOUT", "Timed out waiting for a valid helper ready record", { runtimeDir: context.runtimeDir });
}
function handshake(socket, context, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let buffer = Buffer.alloc(0);
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
      if (error) {
        socket.destroy();
        reject(error);
      } else {
        resolve(value);
      }
    };
    const onClose = () => finish(new SandboxLaunchError("HELPER_HANDSHAKE_FAILED", "Helper closed before handshake completed"));
    const onError = (error) => finish(new SandboxLaunchError("HELPER_HANDSHAKE_FAILED", `Helper handshake failed: ${error.message}`, { cause: error.message }));
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > HANDSHAKE_MAX_BYTES) {
        finish(new SandboxLaunchError("HELPER_HANDSHAKE_FAILED", "Helper handshake exceeded the byte budget"));
        return;
      }
      const newline = buffer.indexOf(10);
      if (newline < 0) return;
      let response;
      try {
        response = JSON.parse(buffer.subarray(0, newline).toString("utf8"));
      } catch (error) {
        finish(new SandboxLaunchError("HELPER_HANDSHAKE_FAILED", "Helper returned invalid handshake JSON", { cause: error.message }));
        return;
      }
      if (response?.protocolVersion !== PROTOCOL_VERSION || response?.ok !== true) {
        finish(new SandboxLaunchError("HELPER_HANDSHAKE_FAILED", "Helper rejected the handshake"));
        return;
      }
      const remainder = buffer.subarray(newline + 1);
      socket.pause();
      if (remainder.length > 0) socket.unshift(remainder);
      finish(void 0, socket);
      queueMicrotask(() => socket.resume());
    };
    const timer = setTimeout(() => {
      finish(new SandboxLaunchError("HELPER_HANDSHAKE_TIMEOUT", "Timed out waiting for helper handshake response"));
    }, timeoutMs);
    socket.on("data", onData);
    socket.once("error", onError);
    socket.once("close", onClose);
    socket.write(`${JSON.stringify({
      protocolVersion: PROTOCOL_VERSION,
      launchId: context.launchId,
      token: context.token,
      hostPid: context.hostPid
    })}
`);
  });
}
async function connectToHelper(context, ready, { timeoutMs = context.config?.handshakeTimeoutMs ?? 5e3 } = {}) {
  await assertDirectory(context.runtimeDir, { mode: 448 });
  let record;
  try {
    record = await readPrivateJson(context.readyPath, "INVALID_READY");
  } catch (error) {
    if (error.code === "UNSAFE_FILE_PERMISSIONS") {
      fail2("UNSAFE_READY_PERMISSIONS", "Helper ready record must have mode 0600", { cause: error.message });
    }
    throw error;
  }
  validateReady(context, record.parsed);
  if (ready) validateReady(context, ready);
  await validateReadyProcesses(record.parsed);
  await validateSocket(context);
  const socket = net.createConnection(context.socketPath);
  socket.setNoDelay(true);
  socket.on("error", () => {
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      socket.destroy();
      reject(new SandboxLaunchError("HELPER_CONNECT_TIMEOUT", "Timed out connecting to helper socket"));
    }, timeoutMs);
    const onConnect = () => {
      cleanup();
      resolve();
    };
    const onError = (error) => {
      cleanup();
      reject(new SandboxLaunchError("HELPER_CONNECT_FAILED", `Could not connect to helper socket: ${error.message}`, { cause: error.message }));
    };
    const cleanup = () => {
      clearTimeout(timer);
      socket.off("connect", onConnect);
      socket.off("error", onError);
    };
    socket.once("connect", onConnect);
    socket.once("error", onError);
  });
  return handshake(socket, context, timeoutMs);
}
function psResult(stdout) {
  const line = String(stdout).split("\n", 1)[0];
  const match = line.match(/^\s*(\d+)\s+(.*\S)\s*$/);
  if (!match) return void 0;
  return { pgid: Number(match[1]), command: match[2] };
}
var PROCESS_INFO_ATTEMPTS = 3;
var PROCESS_INFO_RETRY_MS = 60;
function createProcessInfo({ exec = execFileAsync, attempts = PROCESS_INFO_ATTEMPTS, retryMs = PROCESS_INFO_RETRY_MS } = {}) {
  return async function processInfo2(pid) {
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        const { stdout } = await exec("/bin/ps", ["-o", "pgid=", "-o", "command=", "-p", String(pid)], { timeout: 2e3 });
        return psResult(stdout);
      } catch (error) {
        if (error.code === "EPERM") return { unverifiable: true };
        if (attempt < attempts) await sleep(retryMs * attempt);
      }
    }
    return void 0;
  };
}
var processInfo = createProcessInfo();
async function pidAlive(pid) {
  if (!positiveInteger(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}
async function processGroupAlive(pgid) {
  if (!positiveInteger(pgid)) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}
async function verifiedProcess(pid, expectedPaths, inspect = processInfo) {
  if (!await pidAlive(pid)) return void 0;
  const info = await inspect(pid);
  if (!info || info.unverifiable) return info;
  if (!expectedPaths.some((expectedPath) => info.command.includes(expectedPath))) return void 0;
  return info;
}
async function residentIsOurs(pid, expectedPaths, inspect = processInfo) {
  if (!positiveInteger(pid)) return false;
  if (!await pidAlive(pid)) return false;
  const info = await inspect(pid);
  if (!info || info.unverifiable) return true;
  return expectedPaths.some((expectedPath) => info.command.includes(expectedPath));
}
async function processGroupHasOurs(pgid, expectedPaths, inspect = processInfo) {
  if (!positiveInteger(pgid)) return false;
  if (!await processGroupAlive(pgid)) return false;
  if (await pidAlive(pgid)) {
    const info = await inspect(pgid);
    if (!info || info.unverifiable) return true;
    if (info.pgid !== pgid) return await groupHasMatchingMember(pgid, expectedPaths);
    return expectedPaths.some((expectedPath) => info.command.includes(expectedPath));
  }
  return true;
}
async function groupHasMatchingMember(pgid, expectedPaths) {
  try {
    const { stdout } = await execFileAsync("/bin/ps", ["-o", "pid=,pgid=,command=", "-A"], { timeout: 2e3 });
    const rows = stdout.split("\n").map((row) => row.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/u));
    for (const row of rows) {
      if (!row) continue;
      if (Number(row[2]) === pgid && expectedPaths.some((expectedPath) => row[3].includes(expectedPath))) return true;
    }
    return false;
  } catch {
    return true;
  }
}
async function terminateProcessGroup(pgid, expectedPaths, graceMs, inspect = processInfo) {
  if (!await processGroupAlive(pgid)) return true;
  if (await pidAlive(pgid)) {
    const info = await inspect(pgid);
    if (!info) return false;
    if (!info.unverifiable) {
      if (info.pgid !== pgid || !expectedPaths.some((expectedPath) => info.command.includes(expectedPath))) return false;
    }
  }
  try {
    process.kill(-pgid, "SIGTERM");
  } catch (error) {
    if (error.code === "ESRCH") return true;
    return false;
  }
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!await processGroupAlive(pgid)) return true;
    await sleep(25);
  }
  try {
    process.kill(-pgid, "SIGKILL");
  } catch (error) {
    if (error.code === "ESRCH") return true;
    return false;
  }
  const killDeadline = Date.now() + 3e3;
  while (Date.now() < killDeadline && await processGroupAlive(pgid)) await sleep(10);
  return !await processGroupAlive(pgid);
}
async function terminateHelper(context, ready, graceMs, inspect = processInfo) {
  if (!ready?.helperPid) return true;
  if (!await pidAlive(ready.helperPid)) return true;
  const info = await verifiedProcess(ready.helperPid, [context.helperExecutablePath], inspect);
  if (!info) return false;
  try {
    process.kill(ready.helperPid, "SIGTERM");
  } catch (error) {
    if (error.code === "ESRCH") return true;
    return false;
  }
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline && await pidAlive(ready.helperPid)) await sleep(25);
  if (await pidAlive(ready.helperPid)) {
    const current = await verifiedProcess(ready.helperPid, [context.helperExecutablePath], inspect);
    if (!current) return false;
    try {
      process.kill(ready.helperPid, "SIGKILL");
    } catch (error) {
      if (error.code === "ESRCH") return true;
      return false;
    }
  }
  const killDeadline = Date.now() + 3e3;
  while (Date.now() < killDeadline && await pidAlive(ready.helperPid)) await sleep(10);
  return !await pidAlive(ready.helperPid);
}
function readLaunchDiagnosticsSync(context, { ready = null, maxBytes = 8192 } = {}) {
  const diagnostics = {
    runtimeDir: context?.runtimeDir ?? null,
    logPath: context?.logPath ?? null,
    helperPid: ready?.helperPid ?? null,
    chromiumPid: ready?.chromiumPid ?? null,
    logSeen: false,
    logBytes: 0,
    logTail: null,
    readySeen: false,
    spawnSeen: false,
    helperAlive: null,
    chromiumAlive: null,
    error: null
  };
  const probe = (pid) => {
    if (!Number.isInteger(pid) || pid <= 0) return null;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return error.code === "EPERM";
    }
  };
  try {
    if (diagnostics.logPath) {
      try {
        const body = fsSync.readFileSync(diagnostics.logPath, "utf8");
        diagnostics.logSeen = true;
        diagnostics.logBytes = Buffer.byteLength(body, "utf8");
        diagnostics.logTail = diagnostics.logBytes > maxBytes ? body.slice(-maxBytes) : body;
      } catch (error) {
        if (!["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(error.code)) throw error;
        diagnostics.logSeen = false;
        diagnostics.logError = error.code;
      }
    }
    for (const [key, fileKey] of [["readySeen", "readyPath"], ["spawnSeen", "spawnPath"]]) {
      const file = context?.[fileKey];
      if (!file) continue;
      try {
        fsSync.accessSync(file, fsSync.constants.R_OK);
        diagnostics[key] = true;
      } catch {
        diagnostics[key] = false;
      }
    }
    if (diagnostics.helperPid == null && diagnostics.readySeen) {
      try {
        diagnostics.helperPid = JSON.parse(fsSync.readFileSync(context.readyPath, "utf8")).helperPid ?? null;
      } catch {
      }
    }
    diagnostics.helperAlive = probe(diagnostics.helperPid);
    diagnostics.chromiumAlive = probe(diagnostics.chromiumPid);
  } catch (error) {
    diagnostics.error = `${error.code ?? error.name ?? "Error"}: ${error.message}`;
  }
  return diagnostics;
}
async function removeRuntimeDirectory(context) {
  const runtimeDir = path2.resolve(context.runtimeDir);
  const parent = path2.dirname(runtimeDir);
  if (parent !== path2.resolve(context.runtimeRoot) || !path2.basename(runtimeDir).startsWith("dsh-ab-launch-")) {
    fail2("UNSAFE_RUNTIME_DIRECTORY", "Refusing to clean a runtime directory outside the allocated prefix", { runtimeDir });
  }
  let stat;
  try {
    stat = await fs2.lstat(runtimeDir);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.()) {
    fail2("UNSAFE_RUNTIME_DIRECTORY", "Refusing to clean an unsafe runtime directory", { runtimeDir });
  }
  for (const filePath of [
    context.socketPath,
    context.readyPath,
    context.spawnPath,
    context.logPath,
    context.configPath,
    context.launcherExecutablePath,
    context.launcherPlistPath
  ]) {
    try {
      await fs2.unlink(filePath);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  for (const dirPath of [
    path2.dirname(context.launcherExecutablePath),
    path2.dirname(context.launcherPlistPath),
    context.launcherAppPath
  ]) {
    try {
      await fs2.rmdir(dirPath);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  await fs2.rmdir(runtimeDir);
}
async function cleanupLaunch(context, ready, { helperGraceMs = 1200, chromiumGraceMs = 3e3, inspectProcess = processInfo } = {}) {
  if (!context) return;
  let record;
  if (ready) {
    record = validateCleanupRecord(context, ready, "ready");
  } else {
    const readyState = await readCleanupRecord(context, context.readyPath, "ready");
    const spawnState = await readCleanupRecord(context, context.spawnPath, "spawn");
    if (readyState.status === "valid") record = readyState.record;
    else if (spawnState.status === "valid") record = spawnState.record;
    else if (readyState.status === "invalid" || spawnState.status === "invalid") {
      fail2("UNSAFE_CLEANUP_RECORD", "Refusing to delete runtime data while process records are invalid", {
        ready: readyState.status,
        spawn: spawnState.status
      });
    }
  }
  if (record) {
    const helperStopped = await terminateHelper(context, record, helperGraceMs, inspectProcess);
    const chromiumStopped = await terminateProcessGroup(
      record.chromiumPid,
      [context.chromiumPath, context.chromiumCommandHint].filter(Boolean),
      chromiumGraceMs,
      inspectProcess
    );
    const helperAlive = await residentIsOurs(record.helperPid, [context.helperExecutablePath], inspectProcess);
    const chromiumAlive = await processGroupHasOurs(record.chromiumPid, [context.chromiumPath, context.chromiumCommandHint].filter(Boolean), inspectProcess);
    if (helperAlive || chromiumAlive) {
      fail2("CLEANUP_INCOMPLETE", "Helper or Chromium process is still alive; runtime data was retained", {
        helperPid: record.helperPid,
        chromiumPid: record.chromiumPid,
        helperStopped,
        chromiumStopped,
        helperAlive,
        chromiumAlive
      });
    }
  }
  await removeRuntimeDirectory(context);
}
function makeLaunch(context, ready, socket) {
  let disposed = false;
  let disposePromise;
  let disposeError;
  let startupDiagnostics;
  const snapshotStartupDiagnostics = () => {
    if (startupDiagnostics) return startupDiagnostics;
    startupDiagnostics = readLaunchDiagnosticsSync(context, { ready });
    return startupDiagnostics;
  };
  const dispose = () => {
    if (disposePromise) return disposePromise;
    disposed = true;
    socket.destroy();
    disposePromise = cleanupLaunch(context, ready);
    return disposePromise;
  };
  socket.once("close", () => {
    snapshotStartupDiagnostics();
    dispose().catch((error) => {
      disposeError = error;
    });
  });
  socket.once("error", () => {
    snapshotStartupDiagnostics();
    dispose().catch((error) => {
      disposeError = error;
    });
  });
  return {
    context,
    ready,
    socket,
    get disposed() {
      return disposed;
    },
    get disposeError() {
      return disposeError;
    },
    // undefined until the pipe dies: a healthy launch must not look "diagnosed".
    get startupDiagnostics() {
      return startupDiagnostics;
    },
    snapshotStartupDiagnostics,
    dispose,
    close: dispose
  };
}
async function launchSandboxChromium(options = {}) {
  const context = await createLaunch(options);
  let ready;
  try {
    await launchHelper(context);
    ready = await waitForReady(context, { timeoutMs: options.launchTimeoutMs ?? 1e4 });
    const socket = await connectToHelper(context, ready, { timeoutMs: options.handshakeTimeoutMs ?? 5e3 });
    return makeLaunch(context, ready, socket);
  } catch (error) {
    if (error && !error.startupDiagnostics) {
      error.startupDiagnostics = readLaunchDiagnosticsSync(context, { ready });
    }
    try {
      await cleanupLaunch(context, ready);
    } catch (cleanupError) {
      error.cleanupError = cleanupError;
    }
    throw error;
  }
}

// packages/host/src/chromium.js
var MAC_CANDIDATES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"
];
async function exists(file) {
  try {
    await fs3.access(file);
    return true;
  } catch {
    return false;
  }
}
async function cachedPlaywrightChromiums() {
  const roots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    // The per-OS default Playwright cache. macOS uses ~/Library/Caches; Linux
    // and Windows use ~/.cache and %LOCALAPPDATA%. Only the macOS one was
    // listed, so on a Linux host (or a CI leg with PLAYWRIGHT_BROWSERS_PATH
    // unset) the default cache was never even opened.
    path3.join(os2.homedir(), "Library", "Caches", "ms-playwright"),
    process.env.XDG_CACHE_HOME && path3.join(process.env.XDG_CACHE_HOME, "ms-playwright"),
    path3.join(os2.homedir(), ".cache", "ms-playwright"),
    process.env.LOCALAPPDATA && path3.join(process.env.LOCALAPPDATA, "ms-playwright")
  ].filter(Boolean);
  const candidates = [];
  for (const root of roots) {
    let entries;
    try {
      entries = await fs3.readdir(root);
    } catch {
      continue;
    }
    for (const entry of entries.sort().reverse()) {
      if (!entry.startsWith("chromium-")) continue;
      candidates.push(
        path3.join(root, entry, "chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"),
        // Playwright ships Linux browsers as `chrome-linux64/` (verified against
        // the real chromium-linux.zip for build v1200: the archive contains
        // `chrome-linux64/chrome`, not `chrome-linux/chrome`). The old
        // `chrome-linux` guess never resolved, so on Linux this function always
        // threw BROWSER_UNAVAILABLE and every "real Chromium" suite silently
        // self-skipped — a fake green, not an environment absence.
        path3.join(root, entry, "chrome-linux64", "chrome"),
        path3.join(root, entry, "chrome-linux", "chrome"),
        path3.join(root, entry, "chrome-win", "chrome.exe")
      );
    }
  }
  return candidates;
}
async function discoverChromium(explicitPath) {
  const candidates = [
    explicitPath,
    process.env.DSH_AGENT_BROWSER_CHROMIUM,
    process.env.CHROME_PATH,
    ...await cachedPlaywrightChromiums(),
    ...MAC_CANDIDATES
  ].filter(Boolean);
  for (const candidate of candidates) {
    const resolved = path3.resolve(candidate);
    if (await exists(resolved)) return resolved;
  }
  throw new HostError(
    ERROR_CODES.BROWSER_UNAVAILABLE,
    "No Chromium executable found; set executablePath or DSH_AGENT_BROWSER_CHROMIUM"
  );
}
function verifyCommandLine(args, profileDir, proxyServer) {
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string")) {
    throw new HostError(ERROR_CODES.CDP_ERROR, "Browser.getBrowserCommandLine returned invalid arguments");
  }
  if (!args.includes("--headless=new") || !args.includes("--remote-debugging-pipe")) {
    throw new HostError(ERROR_CODES.CDP_ERROR, "Chromium did not start in headless pipe mode");
  }
  if (!args.includes(`--user-data-dir=${profileDir}`)) {
    throw new HostError(ERROR_CODES.CDP_ERROR, "Chromium command line does not contain the selected profile");
  }
  for (const required of ["--password-store=basic", "--use-mock-keychain"]) {
    if (!args.includes(required)) {
      throw new HostError(ERROR_CODES.CDP_ERROR, `Chromium command line is missing keychain isolation flag: ${required}`);
    }
  }
  if (proxyServer) {
    for (const required of [
      `--proxy-server=${proxyServer}`,
      "--proxy-bypass-list=<-loopback>",
      "--disable-quic",
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"
    ]) {
      if (!args.includes(required)) {
        throw new HostError(ERROR_CODES.CDP_ERROR, `Chromium command line is missing egress proxy flag: ${required}`);
      }
    }
  }
  for (const forbidden of ["--no-sandbox", "--disable-setuid-sandbox", "--remote-debugging-port"]) {
    if (args.some((arg) => arg === forbidden || arg.startsWith(`${forbidden}=`))) {
      throw new HostError(ERROR_CODES.CDP_ERROR, `Chromium command line contains forbidden flag: ${forbidden}`);
    }
  }
}
function buildChromiumArgs(options = {}) {
  const { proxyServer } = typeof options === "string" ? { proxyServer: options } : options;
  const proxyMatch = typeof proxyServer === "string" ? /^127\.0\.0\.1:(\d+)$/u.exec(proxyServer) : null;
  const proxyPort = proxyMatch ? Number(proxyMatch[1]) : void 0;
  if (proxyServer !== void 0 && (!proxyMatch || !Number.isInteger(proxyPort) || proxyPort < 1 || proxyPort > 65535)) {
    throw new HostError(ERROR_CODES.INVALID_ARGUMENT, "proxyServer must be a 127.0.0.1 TCP address with a valid port");
  }
  const proxyArgs = proxyServer ? [
    `--proxy-server=${proxyServer}`,
    "--proxy-bypass-list=<-loopback>",
    "--disable-quic",
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"
  ] : [];
  return [
    "--enable-automation",
    "--no-first-run",
    "--disable-default-apps",
    "--disable-background-networking",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-component-update",
    "--disable-sync",
    "--disable-extensions",
    "--metrics-recording-only",
    "--no-default-browser-check",
    "--password-store=basic",
    "--use-mock-keychain",
    ...proxyArgs,
    "about:blank"
  ];
}
var ChromiumProcess = class {
  constructor(config = {}) {
    this.config = config;
    this.child = void 0;
    this.cdp = void 0;
    this.launch = void 0;
    this.socket = void 0;
    this.profileDir = config.profileDir;
    this.ownsProfileDir = false;
    this.stderrTail = "";
    this.browserCommandLine = void 0;
    this.closing = void 0;
    this.isClosing = false;
    this.crashReported = false;
  }
  async start() {
    if (this.cdp) return this.cdp;
    if (this.config.noSandbox) {
      throw new HostError(ERROR_CODES.INVALID_ARGUMENT, "noSandbox is not supported; use the LaunchServices sandbox helper");
    }
    const executablePath = await discoverChromium(this.config.executablePath);
    if (this.config.launcherPath && process.platform !== "darwin") {
      throw new HostError(ERROR_CODES.INVALID_ARGUMENT, "firewall launcher is only supported on macOS");
    }
    if (!this.profileDir && this.config.ephemeralProfile) {
      this.profileDir = await fs3.mkdtemp(path3.join(os2.tmpdir(), "dsh-agent-browser-"));
      this.ownsProfileDir = true;
    } else {
      if (!this.profileDir) this.profileDir = path3.join(os2.homedir(), ".dsh", "agent-browser", "profile");
      await fs3.mkdir(this.profileDir, { recursive: true, mode: 448 });
    }
    const extraArgs = buildChromiumArgs({ proxyServer: this.config.proxyServer });
    try {
      if (process.platform === "darwin") {
        this.launch = await launchSandboxChromium({
          chromiumPath: executablePath,
          chromiumLauncherPath: this.config.launcherPath,
          profileDir: this.profileDir,
          chromiumArgs: extraArgs,
          helperAppPath: this.config.helperAppPath,
          runtimeRoot: this.config.runtimeRoot,
          launchTimeoutMs: this.config.launchTimeoutMs ?? 1e4,
          handshakeTimeoutMs: this.config.handshakeTimeoutMs ?? 5e3
        });
        this.socket = this.launch.socket;
        this.child = {
          pid: this.launch.ready.chromiumPid,
          exitCode: null,
          signalCode: null,
          kill: (signal) => {
            this.crash(new HostError(ERROR_CODES.BROWSER_CRASHED, `Chromium terminated (${signal ?? "unknown"})`));
            return true;
          }
        };
        this.cdp = new CdpPipeClient({
          input: this.socket,
          output: this.socket,
          onEvent: (message) => this.config.onEvent?.(message),
          timeoutMs: this.config.cdpTimeoutMs ?? 1e4,
          startupMethods: ["Browser.getVersion", "Browser.getBrowserCommandLine"],
          // The Linux leg reports WHY Chromium died through stderrTail; the
          // macOS leg has no stderr, so hand it the helper's own stage log.
          closeDetails: () => this.launch?.startupDiagnostics
        });
        this.socket.on("close", () => {
          if (!this.isClosing) this.crash(new HostError(ERROR_CODES.BROWSER_CRASHED, "Chromium helper connection closed"));
        });
        this.socket.on("error", (error) => {
          if (!this.isClosing) this.crash(error);
        });
      } else {
        const args = [
          "--headless=new",
          "--remote-debugging-pipe",
          `--user-data-dir=${this.profileDir}`,
          ...extraArgs
        ];
        this.child = spawn2(executablePath, args, {
          stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
          windowsHide: true
        });
        this.child.stderr?.on("data", (chunk) => {
          this.stderrTail = `${this.stderrTail}${chunk.toString("utf8")}`.slice(-8192);
        });
        this.cdp = new CdpPipeClient({
          input: this.child.stdio[3],
          output: this.child.stdio[4],
          onEvent: (message) => this.config.onEvent?.(message),
          timeoutMs: this.config.cdpTimeoutMs ?? 1e4,
          startupMethods: ["Browser.getVersion", "Browser.getBrowserCommandLine"]
        });
        this.child.on("error", (error) => this.crash(error));
        this.child.on("exit", (code, signal) => {
          this.crash(new HostError(
            ERROR_CODES.BROWSER_CRASHED,
            `Chromium exited (${code ?? signal ?? "unknown"})`,
            { code, signal, stderrTail: this.stderrTail }
          ));
        });
        this.launch = {
          ready: {
            chromiumPid: this.child.pid,
            processGroupId: this.child.pid,
            chromiumPath: executablePath
          }
        };
      }
      const version = await this.cdp.send("Browser.getVersion");
      if (!version?.product) throw new HostError(ERROR_CODES.CDP_ERROR, "Browser.getVersion returned no product");
      const command = await this.cdp.send("Browser.getBrowserCommandLine");
      this.browserCommandLine = command?.arguments;
      verifyCommandLine(this.browserCommandLine, this.profileDir, this.config.proxyServer);
      this.cdp.completeStartup();
      return this.cdp;
    } catch (error) {
      await this.close().catch(() => {
      });
      if (this.stderrTail && !error.details?.stderrTail) {
        const raw = this.stderrTail;
        const head = raw.slice(0, 2e3).replace(/\s+/gu, " ").trim().slice(0, 600);
        error.details = { ...error.details ?? {}, stderrTail: raw.slice(-4e3), stderrHead: raw.slice(0, 2e3) };
        error.message = `${error.message} \u2014 Chromium stderr (first lines): ${head}`;
      }
      const startup = error.startupDiagnostics ?? this.launch?.startupDiagnostics;
      if (startup && !error.details?.startup) {
        error.details = { ...error.details ?? {}, startup };
        const tail = String(startup.logTail ?? "").trim().split("\n").filter(Boolean).slice(-3).join(" | ");
        if (tail) error.message = `${error.message} \u2014 helper log (last lines): ${tail}`;
      }
      throw error;
    }
  }
  crash(error) {
    if (this.crashReported || this.isClosing) return;
    this.crashReported = true;
    this.cdp?.closeWithError(error);
    this.config.onCrash?.(error);
    void this.close().catch(() => {
    });
  }
  async close() {
    if (this.closing) return this.closing;
    this.isClosing = true;
    this.closing = (async () => {
      if (this.cdp && !this.cdp.closed) {
        await this.cdp.send("Browser.close").catch(() => {
        });
      }
      const helperLaunched = typeof this.launch?.dispose === "function";
      if (helperLaunched) {
        const socket = this.socket;
        if (socket && !socket.destroyed) {
          await Promise.race([
            new Promise((resolve) => socket.once("close", resolve)),
            new Promise((resolve) => setTimeout(resolve, 1e3))
          ]);
        }
        await this.launch.dispose().catch((error) => {
          if (this.launch.disposeError) throw this.launch.disposeError;
          throw error;
        });
      } else if (this.child) {
        const child = this.child;
        if (child.exitCode === null || child.signalCode === null) {
          await new Promise((resolve) => {
            if (child.exitCode !== null || child.signalCode !== null) {
              resolve();
              return;
            }
            const timer = setTimeout(() => child.kill("SIGKILL"), 3e3);
            timer.unref?.();
            child.once("exit", () => {
              clearTimeout(timer);
              resolve();
            });
            child.kill("SIGTERM");
          });
        }
      }
      this.cdp?.close();
      this.cdp = void 0;
      this.socket = void 0;
      this.launch = void 0;
      this.child = void 0;
      if (this.ownsProfileDir && this.profileDir) {
        const quarantine = await fs3.mkdtemp(path3.join(os2.tmpdir(), "dsh-agent-browser-quarantine-"));
        const moved = path3.join(quarantine, "profile");
        await fs3.rename(this.profileDir, moved).catch(async () => {
          await fs3.rm(this.profileDir, { recursive: true, force: true }).catch(() => {
          });
        });
        await fs3.rm(quarantine, { recursive: true, force: true }).catch(() => {
        });
      }
    })();
    return this.closing;
  }
};

// packages/host/src/service.js
init_errors();

// packages/host/src/input.js
init_errors();
var VIRTUAL_KEY_CODES = {
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  Shift: 16,
  Control: 17,
  Alt: 18,
  Pause: 19,
  CapsLock: 20,
  Escape: 27,
  Space: 32,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Insert: 45,
  Delete: 46,
  Digit0: 48,
  Digit1: 49,
  Digit2: 50,
  Digit3: 51,
  Digit4: 52,
  Digit5: 53,
  Digit6: 54,
  Digit7: 55,
  Digit8: 56,
  Digit9: 57,
  KeyA: 65,
  KeyB: 66,
  KeyC: 67,
  KeyD: 68,
  KeyE: 69,
  KeyF: 70,
  KeyG: 71,
  KeyH: 72,
  KeyI: 73,
  KeyJ: 74,
  KeyK: 75,
  KeyL: 76,
  KeyM: 77,
  KeyN: 78,
  KeyO: 79,
  KeyP: 80,
  KeyQ: 81,
  KeyR: 82,
  KeyS: 83,
  KeyT: 84,
  KeyU: 85,
  KeyV: 86,
  KeyW: 87,
  KeyX: 88,
  KeyY: 89,
  KeyZ: 90,
  Meta: 91,
  ContextMenu: 93,
  F1: 112,
  F2: 113,
  F3: 114,
  F4: 115,
  F5: 116,
  F6: 117,
  F7: 118,
  F8: 119,
  F9: 120,
  F10: 121,
  F11: 122,
  F12: 123,
  Semicolon: 186,
  Equal: 187,
  Comma: 188,
  Minus: 189,
  Period: 190,
  Slash: 191,
  Backquote: 192,
  BracketLeft: 219,
  Backslash: 220,
  BracketRight: 221,
  Quote: 222
};
var HeldInputTracker = class {
  constructor() {
    this.keys = /* @__PURE__ */ new Map();
    this.mouseButtons = /* @__PURE__ */ new Map();
  }
  apply(command) {
    const params = command.params ?? {};
    if (command.method === "Input.dispatchKeyEvent") {
      const key = `${params.code ?? ""}:${params.key}`;
      if (params.type === "keyDown") this.keys.set(key, { key: params.key, code: params.code, modifiers: params.modifiers ?? 0 });
      if (params.type === "keyUp") this.keys.delete(key);
    }
    if (command.method === "Input.dispatchMouseEvent") {
      if (params.type === "mousePressed") {
        this.mouseButtons.set(params.button, { x: params.x, y: params.y, modifiers: params.modifiers ?? 0, clickCount: params.clickCount ?? 1 });
      }
      if (params.type === "mouseReleased") this.mouseButtons.delete(params.button);
    }
  }
  releaseCommands() {
    const commands = [];
    for (const held of this.keys.values()) {
      commands.push({ method: "Input.dispatchKeyEvent", params: { ...held, type: "keyUp" } });
    }
    for (const held of this.mouseButtons.values()) {
      commands.push({ method: "Input.dispatchMouseEvent", params: { ...held, type: "mouseReleased" } });
    }
    this.keys.clear();
    this.mouseButtons.clear();
    return commands;
  }
  clear() {
    this.keys.clear();
    this.mouseButtons.clear();
  }
};
var InputQueue = class {
  constructor() {
    this.tail = Promise.resolve();
    this.held = new HeldInputTracker();
  }
  run(operation) {
    const result = this.tail.then(operation, operation);
    this.tail = result.then(() => {
    }, () => {
    });
    return result;
  }
  track(command) {
    this.held.apply(command);
  }
  releaseCommands() {
    return this.held.releaseCommands();
  }
  clearHeld() {
    this.held.clear();
  }
};
function mouseParams(event) {
  return {
    x: event.x,
    y: event.y,
    button: event.button,
    clickCount: event.clickCount,
    modifiers: event.modifiers
  };
}
function mouseEventCommands(event) {
  const base = mouseParams(event);
  switch (event.action) {
    case "move":
      return [{ method: "Input.dispatchMouseEvent", params: { ...base, type: "mouseMoved" } }];
    case "down":
      return [{ method: "Input.dispatchMouseEvent", params: { ...base, type: "mousePressed" } }];
    case "up":
      return [{ method: "Input.dispatchMouseEvent", params: { ...base, type: "mouseReleased" } }];
    case "press":
      return [{ method: "Input.dispatchMouseEvent", params: { ...base, type: "mousePressed" } }];
    case "release":
      return [{ method: "Input.dispatchMouseEvent", params: { ...base, type: "mouseReleased" } }];
    case "click":
      return [
        { method: "Input.dispatchMouseEvent", params: { ...base, type: "mousePressed" } },
        { method: "Input.dispatchMouseEvent", params: { ...base, type: "mouseReleased" } }
      ];
    default:
      return fail(ERROR_CODES.INVALID_ARGUMENT, "Unsupported mouse action");
  }
}
function wheelEventCommands(event) {
  return [{
    method: "Input.dispatchMouseEvent",
    params: {
      type: "mouseWheel",
      x: event.x,
      y: event.y,
      deltaX: event.deltaX,
      deltaY: event.deltaY,
      modifiers: event.modifiers
    }
  }];
}
function keyEventCommands(event) {
  const windowsVirtualKeyCode = VIRTUAL_KEY_CODES[event.code] ?? VIRTUAL_KEY_CODES[event.key];
  const params = {
    key: event.key,
    code: event.code,
    modifiers: event.modifiers,
    ...windowsVirtualKeyCode ? { windowsVirtualKeyCode } : {}
  };
  switch (event.action) {
    case "down":
      return [{ method: "Input.dispatchKeyEvent", params: { ...params, type: "keyDown" } }];
    case "up":
      return [{ method: "Input.dispatchKeyEvent", params: { ...params, type: "keyUp" } }];
    case "press":
      return [
        { method: "Input.dispatchKeyEvent", params: { ...params, type: "keyDown" } },
        { method: "Input.dispatchKeyEvent", params: { ...params, type: "keyUp" } }
      ];
    default:
      return fail(ERROR_CODES.INVALID_ARGUMENT, "Unsupported key action");
  }
}
function textEventCommands(event) {
  return [{ method: "Input.insertText", params: { text: event.text } }];
}
function inputEventCommands(event) {
  switch (event.kind) {
    case "mouse":
      return mouseEventCommands(event);
    case "wheel":
      return wheelEventCommands(event);
    case "key":
      return keyEventCommands(event);
    case "text":
      return textEventCommands(event);
    default:
      return fail(ERROR_CODES.INVALID_ARGUMENT, "Unsupported input event kind");
  }
}
function pointFromBoxModel(model) {
  const quad = model?.content;
  if (!Array.isArray(quad) || quad.length !== 8 || quad.some((value) => !Number.isFinite(value))) {
    throw new HostError(ERROR_CODES.NODE_NOT_FOUND, "Node has no usable bounding box");
  }
  const xs = [quad[0], quad[2], quad[4], quad[6]];
  const ys = [quad[1], quad[3], quad[5], quad[7]];
  const left = Math.min(...xs);
  const top = Math.min(...ys);
  const right = Math.max(...xs);
  const bottom = Math.max(...ys);
  return {
    x: left + (right - left) / 2,
    y: top + (bottom - top) / 2,
    width: right - left,
    height: bottom - top
  };
}

// packages/host/src/network-proxy.js
import { lookup } from "node:dns/promises";
import net2 from "node:net";
var MAX_HEADER_BYTES = 64 * 1024;
var DEFAULT_IDLE_TIMEOUT_MS = 3e4;
var DEFAULT_MAX_CONNECTIONS = 256;
var DEFAULT_PORTS = Object.freeze({ "http:": 80, "https:": 443, "ws:": 80, "wss:": 443 });
var METADATA_HOSTNAMES2 = /* @__PURE__ */ new Set([
  "metadata.google.internal",
  "metadata.google",
  "instance-data",
  "metadata.azure.internal"
]);
function isMetadataHostname(hostname) {
  return METADATA_HOSTNAMES2.has(canonicalHostname(hostname));
}
var STATUS_TEXT = /* @__PURE__ */ new Map([
  [400, "Bad Request"],
  [403, "Forbidden"],
  [431, "Request Header Fields Too Large"],
  [502, "Bad Gateway"],
  [503, "Service Unavailable"]
]);
var ProxyRequestError = class extends Error {
  constructor(status, message) {
    super(message);
    this.name = "ProxyRequestError";
    this.status = status;
  }
};
function canonicalHostname(hostname) {
  return String(hostname ?? "").toLowerCase().replace(/^\[|\]$/gu, "").replace(/\.$/u, "");
}
function formatHostname(hostname) {
  return hostname.includes(":") ? `[${hostname}]` : hostname;
}
function policyProtocol(protocol) {
  if (protocol === "ws:") return "http:";
  if (protocol === "wss:") return "https:";
  return protocol;
}
function originFor(protocol, hostname, port) {
  const normalizedProtocol = policyProtocol(protocol);
  const effectivePort = port ?? DEFAULT_PORTS[protocol];
  const defaultPort = DEFAULT_PORTS[normalizedProtocol];
  const suffix = effectivePort === defaultPort ? "" : `:${effectivePort}`;
  return `${normalizedProtocol}//${formatHostname(hostname)}${suffix}`;
}
function normalizeConfiguredOrigins(values) {
  const entries = typeof values === "function" ? values() : values;
  if (!Array.isArray(entries)) return [];
  const origins = /* @__PURE__ */ new Set();
  for (const entry of entries) {
    try {
      const url = new URL(entry);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) continue;
      const hostname = canonicalHostname(url.hostname);
      if (!hostname) continue;
      const port = url.port ? Number(url.port) : DEFAULT_PORTS[url.protocol];
      origins.add(originFor(url.protocol, hostname, port));
    } catch {
    }
  }
  return origins;
}
function parseAbsoluteTarget(target) {
  let url;
  try {
    url = new URL(target);
  } catch {
    throw new ProxyRequestError(400, "Invalid absolute-form request target");
  }
  if (!Object.hasOwn(DEFAULT_PORTS, url.protocol)) {
    throw new ProxyRequestError(400, "Only HTTP(S) and WS(S) targets are supported");
  }
  if (url.username || url.password) throw new ProxyRequestError(403, "URL credentials are not allowed");
  const hostname = canonicalHostname(url.hostname);
  if (!hostname) throw new ProxyRequestError(400, "Request target has no hostname");
  const port = url.port ? Number(url.port) : DEFAULT_PORTS[url.protocol];
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ProxyRequestError(400, "Request target port is invalid");
  }
  const origin = originFor(url.protocol, hostname, port);
  return {
    hostname,
    port,
    origin,
    origins: [origin],
    connect: false,
    protocol: url.protocol,
    policyProtocol: policyProtocol(url.protocol),
    policyUrl: `${origin}/`,
    requestPath: `${url.pathname}${url.search}`
  };
}
function parseConnectAuthority(authority) {
  if (!authority || /[\s/?#@]/u.test(authority)) {
    throw new ProxyRequestError(400, "Invalid CONNECT authority");
  }
  let url;
  try {
    url = new URL(`https://${authority}`);
  } catch {
    throw new ProxyRequestError(400, "Invalid CONNECT authority");
  }
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new ProxyRequestError(400, "Invalid CONNECT authority");
  }
  const hostname = canonicalHostname(url.hostname);
  if (!hostname) throw new ProxyRequestError(400, "CONNECT authority has no hostname");
  const port = url.port ? Number(url.port) : 443;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ProxyRequestError(400, "CONNECT port is invalid");
  }
  const origin = originFor("https:", hostname, port);
  return {
    hostname,
    port,
    origin,
    origins: [origin, originFor("http:", hostname, port)],
    connect: true,
    protocol: "https:",
    policyProtocol: "https:",
    policyUrl: `${origin}/`,
    requestPath: void 0
  };
}
function parseHead(head) {
  const text = head.subarray(0, head.length - 4).toString("latin1");
  const lines = text.split("\r\n");
  const requestLine = lines.shift();
  if (!requestLine || requestLine.length > 8192) throw new ProxyRequestError(400, "Invalid request line");
  const headers = [];
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon <= 0) throw new ProxyRequestError(400, "Invalid request header");
    const name2 = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (!/^[!#$%&'*+\-.^_`|~0-9a-z]+$/u.test(name2)) throw new ProxyRequestError(400, "Invalid request header");
    headers.push({ name: name2, value, raw: line });
  }
  return { requestLine, headers };
}
function headerValues(headers, name2) {
  return headers.filter((header) => header.name === name2).map((header) => header.value);
}
function assertHostHeader(headers, target) {
  const hosts = headerValues(headers, "host");
  if (target.protocol === "https:" && hosts.length === 0) return;
  if (hosts.length !== 1) throw new ProxyRequestError(400, "Exactly one Host header is required");
  let url;
  try {
    url = new URL(`${target.policyProtocol}//${hosts[0]}`);
  } catch {
    throw new ProxyRequestError(400, "Invalid Host header");
  }
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new ProxyRequestError(400, "Invalid Host header");
  }
  const hostname = canonicalHostname(url.hostname);
  const port = url.port ? Number(url.port) : DEFAULT_PORTS[target.policyProtocol];
  if (hostname !== target.hostname || port !== target.port) {
    throw new ProxyRequestError(400, "Host header does not match the request target");
  }
}
function isUpgradeRequest(headers) {
  const upgrade = headerValues(headers, "upgrade").some((value) => value.toLowerCase().includes("websocket"));
  const connection = headerValues(headers, "connection").some((value) => value.split(",").some((token) => token.trim().toLowerCase() === "upgrade"));
  return upgrade && connection;
}
function rewriteHttpHead(head, target, upgrade) {
  const { requestLine, headers } = parseHead(head);
  const match = /^([!#$%&'*+\-.^_`|~0-9A-Za-z]+) (\S+) HTTP\/(1\.[01])$/u.exec(requestLine);
  if (!match) throw new ProxyRequestError(400, "Invalid HTTP request line");
  const [, method, , version] = match;
  const lines = [`${method} ${target.requestPath} HTTP/${version}`];
  for (const header of headers) {
    if (header.name === "proxy-authorization" || header.name === "proxy-connection") continue;
    if (!upgrade && (header.name === "connection" || header.name === "keep-alive")) continue;
    lines.push(header.raw);
  }
  if (!upgrade) lines.push("Connection: close");
  return Buffer.from(`${lines.join("\r\n")}\r
\r
`, "latin1");
}
function normalizeAddresses(records) {
  const entries = Array.isArray(records) ? records : [records];
  const addresses = [];
  const seen = /* @__PURE__ */ new Set();
  for (const record of entries) {
    const address = typeof record === "string" ? record : record?.address;
    if (typeof address !== "string") continue;
    const family = typeof record === "object" && Number.isInteger(record?.family) ? record.family : net2.isIP(address);
    if (!family) throw new Error("DNS lookup returned an invalid address");
    if (seen.has(address)) continue;
    seen.add(address);
    addresses.push({ address, family });
  }
  if (addresses.length === 0) throw new Error("DNS lookup returned no addresses");
  return addresses;
}
var EgressProxy = class {
  constructor(options = {}) {
    this.allowedPrivateOrigins = options.allowedPrivateOrigins ?? [];
    this.blockedOrigins = options.blockedOrigins ?? [];
    this.blockPrivateNetwork = options.blockPrivateNetwork !== false;
    this.dnsLookup = options.dnsLookup ?? lookup;
    this.resolveTarget = options.resolveTarget;
    this.onClose = options.onClose;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.maxConnections = options.maxConnections ?? DEFAULT_MAX_CONNECTIONS;
    this.logger = options.logger ?? console;
    this.requestedPort = options.port ?? 0;
    if (!Number.isInteger(this.idleTimeoutMs) || this.idleTimeoutMs < 1 || this.idleTimeoutMs > 6e5) {
      throw new TypeError("idleTimeoutMs must be an integer in [1, 600000]");
    }
    if (!Number.isInteger(this.maxConnections) || this.maxConnections < 1 || this.maxConnections > 65536) {
      throw new TypeError("maxConnections must be an integer in [1, 65536]");
    }
    this.server = net2.createServer((socket) => this.handleConnection(socket));
    this.server.on("error", (error) => this.handleServerError(error));
    this.sockets = /* @__PURE__ */ new Set();
    this.states = /* @__PURE__ */ new Set();
    this.closing = false;
    this.failed = false;
    this.closePromise = void 0;
    this.stats = {
      connections: 0,
      activeConnections: 0,
      closedConnections: 0,
      rejections: 0,
      errors: 0,
      timeouts: 0
    };
  }
  get listening() {
    return Boolean(this.server?.listening);
  }
  get port() {
    const address = this.server?.address();
    return address && typeof address === "object" ? address.port : void 0;
  }
  get proxyServer() {
    return this.listening ? `127.0.0.1:${this.port}` : void 0;
  }
  get rejectionCount() {
    return this.stats.rejections;
  }
  get errorCount() {
    return this.stats.errors;
  }
  handleServerError(error) {
    this.failed = true;
    this.stats.errors += 1;
    this.logger.warn?.("agent-browser: egress proxy server error", error);
    if (!this.closePromise) void this.close().catch(() => {
    });
  }
  async start() {
    if (this.listening) return this;
    if (this.closing) throw new Error("EgressProxy is closed");
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        this.server.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        this.server.off("error", onError);
        resolve();
      };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(this.requestedPort, "127.0.0.1");
    });
    return this;
  }
  close() {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.closePromise = (async () => {
      try {
        for (const state of [...this.states]) this.destroyState(state);
        if (!this.server.listening) return;
        await new Promise((resolve, reject) => {
          this.server.close((error) => error ? reject(error) : resolve());
        });
      } finally {
        try {
          this.onClose?.();
        } catch (error) {
          this.logger.warn?.("agent-browser: egress proxy close callback failed", error);
        }
      }
    })();
    return this.closePromise;
  }
  touch(state) {
    if (state.released || this.closing) return;
    clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      if (state.released) return;
      state.timedOut = true;
      this.stats.timeouts += 1;
      this.destroyState(state);
    }, this.idleTimeoutMs);
    state.timer.unref?.();
  }
  destroyState(state) {
    if (state.released) return;
    clearTimeout(state.timer);
    state.client.destroy();
    state.upstream?.destroy();
    this.releaseState(state);
  }
  releaseState(state) {
    if (state.released) return;
    state.released = true;
    clearTimeout(state.timer);
    this.states.delete(state);
    this.sockets.delete(state.client);
    if (state.upstream) {
      this.sockets.delete(state.upstream);
      state.upstream.destroy();
    }
    this.stats.activeConnections = Math.max(0, this.stats.activeConnections - 1);
    this.stats.closedConnections += 1;
  }
  sendError(socket, status, message = "") {
    if (socket.destroyed) return;
    const reason = STATUS_TEXT.get(status) ?? "Bad Request";
    const body = message ? `${message}
` : "";
    socket.resume();
    socket.end(
      `HTTP/1.1 ${status} ${reason}\r
Connection: close\r
Content-Length: ${Buffer.byteLength(body)}\r
\r
` + body
    );
  }
  readHead(client, state) {
    return new Promise((resolve, reject) => {
      let buffer = Buffer.alloc(0);
      let settled = false;
      const cleanup = () => {
        client.off("data", onData);
        client.off("error", onError);
        client.off("end", onEnd);
        client.off("close", onClose);
      };
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) reject(error);
        else resolve(value);
      };
      const onData = (chunk) => {
        this.touch(state);
        buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
        const index = buffer.indexOf("\r\n\r\n");
        if (index >= 0) {
          client.pause();
          finish(void 0, { head: buffer.subarray(0, index + 4), remainder: buffer.subarray(index + 4) });
          return;
        }
        if (buffer.length > MAX_HEADER_BYTES) finish(new ProxyRequestError(431, "Request headers are too large"));
      };
      const onError = (error) => finish(error);
      const onEnd = () => finish(new ProxyRequestError(400, "Request ended before headers were complete"));
      const onClose = () => finish(new Error("ERR_CLOSED"));
      client.on("data", onData);
      client.once("error", onError);
      client.once("end", onEnd);
      client.once("close", onClose);
    });
  }
  async resolveForTarget(target) {
    if (this.resolveTarget) {
      const result = await this.resolveTarget(target);
      if (result?.denial) return result;
      return { addresses: normalizeAddresses(result?.addresses) };
    }
    const origins = target.origins ?? [target.origin];
    if (origins.some((origin) => normalizeConfiguredOrigins(this.blockedOrigins).has(origin))) {
      return { denial: { status: 403, message: "Blocked origin" } };
    }
    const allowed = origins.some((origin) => normalizeConfiguredOrigins(this.allowedPrivateOrigins).has(origin));
    if (!allowed && isMetadataHostname(target.hostname)) {
      return { denial: { status: 403, message: "Metadata origin is blocked" } };
    }
    const family = net2.isIP(target.hostname);
    const records = family ? [{ address: target.hostname, family }] : await this.dnsLookup(target.hostname, { all: true });
    const addresses = normalizeAddresses(records);
    if (this.blockPrivateNetwork && !allowed && addresses.some((record) => isPrivateAddress(record.address))) {
      return { denial: { status: 403, message: "Private origin is blocked" } };
    }
    return { addresses };
  }
  async connectPinned(addresses, port, state) {
    let lastError;
    for (const record of addresses) {
      if (state.released || this.closing) throw new Error("ERR_CLOSED");
      const socket = net2.createConnection({ host: record.address, port, family: record.family });
      state.upstream = socket;
      this.sockets.add(socket);
      socket.setNoDelay(true);
      try {
        await new Promise((resolve, reject) => {
          const onConnect = () => {
            socket.off("error", onError);
            resolve();
          };
          const onError = (error) => {
            socket.off("connect", onConnect);
            reject(error);
          };
          socket.once("connect", onConnect);
          socket.once("error", onError);
        });
        this.touch(state);
        return socket;
      } catch (error) {
        lastError = error;
        this.sockets.delete(socket);
        socket.destroy();
        if (state.upstream === socket) state.upstream = void 0;
      }
    }
    throw lastError ?? new Error("No verified upstream address is available");
  }
  setupTunnel(client, upstream, state) {
    const touch = () => this.touch(state);
    client.on("data", touch);
    upstream.on("data", touch);
    upstream.on("error", () => this.destroyState(state));
    upstream.once("close", () => {
      if (!state.released) client.destroy();
    });
    client.resume();
    client.pipe(upstream);
    upstream.pipe(client);
  }
  async handleConnection(client) {
    if (this.closing) {
      client.destroy();
      return;
    }
    if (this.stats.activeConnections >= this.maxConnections) {
      this.stats.rejections += 1;
      this.sendError(client, 503, "Too many active connections");
      return;
    }
    const state = { client, upstream: void 0, timer: void 0, released: false, timedOut: false };
    this.states.add(state);
    this.sockets.add(client);
    this.stats.connections += 1;
    this.stats.activeConnections += 1;
    client.on("error", () => this.destroyState(state));
    client.once("close", () => this.releaseState(state));
    this.touch(state);
    try {
      const { head, remainder } = await this.readHead(client, state);
      if (state.released || this.closing) return;
      const { requestLine, headers } = parseHead(head);
      const connectMatch = /^CONNECT (\S+) HTTP\/1\.[01]$/u.exec(requestLine);
      if (connectMatch) {
        const target2 = parseConnectAuthority(connectMatch[1]);
        assertHostHeader(headers, target2);
        const resolved2 = await this.resolveForTarget(target2);
        if (state.released || this.closing) return;
        if (resolved2.denial) {
          this.stats.rejections += 1;
          this.sendError(client, resolved2.denial.status ?? 403, resolved2.denial.message);
          return;
        }
        const upstream2 = await this.connectPinned(resolved2.addresses, target2.port, state);
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (remainder.length > 0) upstream2.write(remainder);
        this.setupTunnel(client, upstream2, state);
        return;
      }
      const requestMatch = /^([!#$%&'*+\-.^_`|~0-9A-Za-z]+) (\S+) HTTP\/1\.[01]$/u.exec(requestLine);
      if (!requestMatch) throw new ProxyRequestError(400, "Invalid HTTP request line");
      const target = parseAbsoluteTarget(requestMatch[2]);
      assertHostHeader(headers, target);
      const upgrade = isUpgradeRequest(headers);
      const resolved = await this.resolveForTarget(target);
      if (state.released || this.closing) return;
      if (resolved.denial) {
        this.stats.rejections += 1;
        this.sendError(client, resolved.denial.status ?? 403, resolved.denial.message);
        return;
      }
      const upstream = await this.connectPinned(resolved.addresses, target.port, state);
      upstream.write(rewriteHttpHead(head, target, upgrade));
      if (remainder.length > 0) upstream.write(remainder);
      this.setupTunnel(client, upstream, state);
    } catch (error) {
      if (state.released || state.timedOut || error?.message === "ERR_CLOSED" || this.closing) return;
      if (error instanceof ProxyRequestError) {
        this.stats.rejections += 1;
        this.sendError(client, error.status, error.message);
        return;
      }
      this.stats.errors += 1;
      this.logger.warn?.("agent-browser: egress proxy connection failed", error);
      this.sendError(client, 502, "Upstream connection failed");
    }
  }
};

// packages/host/src/webrtc-guard.js
var WEBRTC_GUARD_SCRIPT = String.raw`(() => {
  'use strict';
  const marker = '__dshAgentBrowserWebRtcBlocked';
  const root = globalThis;
  if (root[marker] === true) return;
  const block = name => {
    const blocked = function AgentBrowserBlockedWebRtcConstructor() {
      const message = name + ' is disabled by Agent Browser script policy';
      if (typeof DOMException === 'function') throw new DOMException(message, 'NotAllowedError');
      throw new Error(message);
    };
    Object.defineProperty(root, name, {
      value: blocked,
      writable: false,
      configurable: false,
      enumerable: false,
    });
  };
  block('RTCPeerConnection');
  block('webkitRTCPeerConnection');
  block('WebTransport');
  Object.defineProperty(root, marker, {
    value: true,
    writable: false,
    configurable: false,
    enumerable: false,
  });
})();`;
async function installWebRtcGuardForPage(cdp, sessionId, signal) {
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: WEBRTC_GUARD_SCRIPT
  }, sessionId, signal);
  return true;
}
async function installWebRtcGuardForWorker(cdp, sessionId, signal) {
  const result = await cdp.send("Runtime.evaluate", {
    expression: WEBRTC_GUARD_SCRIPT,
    returnByValue: true,
    awaitPromise: false,
    userGesture: false
  }, sessionId, signal);
  if (result?.exceptionDetails || result?.result?.subtype === "error") {
    throw new Error("WebRTC guard evaluation failed");
  }
  return true;
}
async function installWebRtcGuardForServiceWorker() {
  throw new Error("ServiceWorker guard cannot be installed before business code resumes");
}
async function installWebRtcGuard(cdp, sessionId, targetType, signal) {
  if (targetType === "page" || targetType === "iframe") {
    return installWebRtcGuardForPage(cdp, sessionId, signal);
  }
  if (targetType === "worker" || targetType === "shared_worker") {
    return installWebRtcGuardForWorker(cdp, sessionId, signal);
  }
  if (targetType === "service_worker") {
    return installWebRtcGuardForServiceWorker(cdp, sessionId, signal);
  }
  return false;
}

// packages/host/src/snapshot.js
init_errors();
import { randomUUID as randomUUID2 } from "node:crypto";

// packages/host/src/sweep.js
var SNAPSHOT_PIPELINE = Object.freeze([
  {
    name: "associateTitleUIElements",
    active: false,
    note: "Codex \u89C4\u52190 \u505A\u6807\u9898\u2192\u63A7\u4EF6\u5173\u8054\u3002DSH \u7684 name \u7531 CDP \u81EA\u5DF1\u7B97\uFF08AXName \u5DF2\u542B labelledby \u5408\u6210\uFF09\uFF0C\u65E0\u72EC\u7ACB\u6807\u9898\u817F\uFF0C\u6284\u4E86\u662F\u7A7A\u8F6C\u3002"
  },
  {
    name: "flattenIntoSelectableAncestor",
    active: false,
    note: 'Codex \u89C4\u52191 \u7684 promote \u817F\u4F9D\u8D56"\u540E\u4EE3 AX value \u53EF\u7528\u4E14 typeCode!=2"\uFF0C\u800C typeCode \u8BED\u4E49\u4EC5 \u9AD8\u7F6E\u4FE1\uFF08\u4E0A\u6E38\u7814\u7A76\u7EC8\u7A3F \xA7\u2462 \u672A\u5173\uFF09\uFF1B\u4E24\u4E2A abort guard \u5C5E\u6027\u540D\u5C5E\u53D6\u8BC1\u672A\u8DB3\u3002\u4E0D\u731C\u3002'
  },
  {
    name: "pruneNonDescriptiveSubtrees",
    active: false,
    note: "Codex \u89C4\u52192 \u5224\u5B9A\u5F0F\u7B2C\u4E00\u5F0F\u662F `contextType != 0`\uFF1Braw 0 \u6781\u53EF\u80FD = fullTree \u21D2 **\u8FD9\u9053\u5728 fullTree \u4E0A\u4E0B\u6587\u672C\u6765\u5C31\u4E0D\u526A**\uFF08\u4E0A\u6E38\u7814\u7A76\u62A5\u544A \u4EA7\u54C1\u7ED3\u8BBA\uFF09\u3002DSH \u5FEB\u7167\u8BED\u4E49\u7B49\u4EF7 fullTree \u21D2 \u6284\u6210\u526A\u679D\u5C31\u662F\u62FF\u6CA1\u7834\u8BD1\u7684\u5F00\u5173\u5F53\u5DF2\u77E5\uFF0C\u4F1A\u5220\u6389\u4E00\u5207\u65E0\u540D\u65E0\u503C\u7684\u53EF\u70B9\u76EE\u6807\u3002"
  },
  { name: "pruneEmptyDisabledElements", active: true, note: '\u56DB\u6761\u95F8\u95E8\u5168\u662F O \u7EA7\u5C5E\u6027\u540D\uFF08isEnabled / isFocused / children / hasDescriptiveAttributes\uFF09\u3002DSH \u4FA7\u6539\u6210"\u6807\u8BB0 + \u5C5E\u6027\u786E\u8BA4\u540E\u5220"\u3002' },
  { name: "mergeSingleItemGroups", active: true, note: '\u51FA\u53E3 \u51FA\u53E3 `.replaced` \u21D2 \u7167\u6284"\u91CD\u542F\u904D\u5386"\uFF08\u6709\u754C\uFF09\u3002\u9644\u52A0\u95F8"\u72EC\u5B50 kind<2"\u7684\u5B57\u6BB5\u540D\u672A\u5173\u8D26 \u21D2 **\u4E0D\u6284\u8BE5\u95F8**\uFF08\u5B81\u5C11\u5E76\u4E00\u5C42\uFF09\u3002' },
  { name: "flattenRedundantHierarchy", active: true, note: "\u540C\u578B\u6BD4\u8F83 + splice\uFF1B\u51FA\u53E3 \u51FA\u53E3 `.transformed`\uFF08\u539F\u5730\uFF0C\u4E0D\u91CD\u542F\uFF09\u2014\u2014\u4E0E \u89C4\u52194 \u7684\u5206\u754C\u5C31\u5728\u8FD9\u4E24\u4E2A tag \u4E0A\u3002" },
  {
    name: "flattenRepetitiveStaticText",
    active: false,
    note: 'Codex \u89C4\u52196 \u7684\u5339\u914D\u65B9\u5411\u662F"\u5B50\u6587\u672C\u5305\u542B\u7236\u6587\u672C"\uFF08\u4E0E \u89C4\u52198 \u7684"\u76F8\u90BB\u540C\u578B\u6BB5"\u76F8\u53CD\uFF09\u3002\u65B9\u5411\u4E0D\u540C\u7684\u4E24\u9053\u540C\u65F6\u5F00\u4F1A\u4E92\u76F8\u5403\u8282\u70B9\uFF0C\u9700\u771F\u5B9E\u9875\u9762\u6837\u672C\u5355\u9A8C\uFF0C\u672C\u8F6E\u4E0D\u5F00\u3002'
  },
  {
    name: "flattenLinksIntoMarkdownText",
    active: false,
    note: "Codex \u89C4\u52197 \u628A link \u964D\u7EA7\u6210 staticText + markdown \u4E32\u3002DSH \u7684 nodeId \u662F\u52A8\u4F5C\u53E5\u67C4\uFF1A\u6539 role \u4F1A\u8BA9 click \u76EE\u6807\u4ECE link \u6F02\u5230\u5408\u6210\u8282\u70B9\u4E0A\uFF0C\u5C5E**\u884C\u4E3A\u53D8\u66F4**\u4E0D\u662F\u964D\u8F7D\uFF0C\u9700\u7EF4\u62A4\u8005\u62CD\u677F\u3002"
  },
  {
    name: "mergeTextOnlySiblings",
    active: true,
    note: "guard B \u7528 \u89C4\u52198 \u81EA\u5DF1\u7684 isFocusable\uFF08\u65E9\u671F\u7A3F\u66FE\u8BEF\u7167\u6284 \u89C4\u52193 \u7684 isFocused\uFF0C\u540E\u6309\u590D\u6838\u7ED3\u8BBA\u6539\u56DE isFocusable\uFF09\u3002\u5408\u5E76**\u53EF\u88AB\u5C5E\u6027\u5426\u51B3**\uFF1A\u4EFB\u4E00\u5E76\u5165\u6210\u5458\u662F\u9690\u85CF/\u51ED\u636E\u9762 \u21D2 \u6574\u6BB5\u4E0D\u5E76\uFF08\u4E0D\u8BB8\u628A\u9690\u85CF\u6587\u5B57\u642C\u8FDB\u53EF\u89C1\u5FEB\u7167\uFF09\u3002"
  }
]);
var ACTIVE_PIPELINE_ORDER = Object.freeze(
  SNAPSHOT_PIPELINE.filter((stage) => stage.active).map((stage) => stage.name)
);
var INTERACTIVE_ROLES = /* @__PURE__ */ new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "checkbox",
  "radio",
  "switch",
  "slider",
  "spinbutton",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "tab",
  "listbox",
  "treeitem",
  "row",
  "columnheader",
  "rowheader",
  "webarea"
]);
var TEXT_SURFACE_ROLES = /* @__PURE__ */ new Set(["textbox", "searchbox", "textarea", "spinbutton", "combobox"]);
var TEXT_ROLES = /* @__PURE__ */ new Set(["statext", "statictext"]);
var DESCRIPTIVE_ROLES = /* @__PURE__ */ new Set(["image"]);
var MAX_ANCESTOR_HOPS = 64;
var MAX_REPLACED_PASSES = 8;
var TEXT_SEGMENT_CHARS = 160;
function trimmedText(value) {
  if (value === void 0 || value === null) return "";
  return String(value).replace(/\s+/gu, " ").trim();
}
function roleOf(ax) {
  return String(ax?.role?.value ?? "generic").toLowerCase();
}
function ownText(ax) {
  return trimmedText(ax?.name?.value);
}
function propertyValue(ax, name2) {
  const properties = ax?.properties;
  if (!Array.isArray(properties)) return void 0;
  for (const property of properties) {
    if (property?.name === name2) return property?.value?.value;
  }
  return void 0;
}
function truthyProperty(ax, name2) {
  const value = propertyValue(ax, name2);
  return value === true || value === "true" || value === 1;
}
function isEditableSurface(ax) {
  const value = propertyValue(ax, "editable");
  if (value === void 0 || value === null) return false;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  const text = String(value).trim().toLowerCase();
  return text.length > 0 && text !== "false" && text !== "undefined" && text !== "0";
}
function hasDescriptiveAttributes(ax) {
  if (ownText(ax)) return true;
  if (trimmedText(ax?.description?.value)) return true;
  if (trimmedText(ax?.value?.value)) return true;
  if (DESCRIPTIVE_ROLES.has(roleOf(ax))) return true;
  return false;
}
function isActionHandle(ax) {
  if (INTERACTIVE_ROLES.has(roleOf(ax))) return true;
  if (TEXT_SURFACE_ROLES.has(roleOf(ax))) return true;
  if (truthyProperty(ax, "focusable")) return true;
  if (isEditableSurface(ax)) return true;
  if (truthyProperty(ax, "settable")) return true;
  if (truthyProperty(ax, "multiline")) return true;
  return false;
}
function rawRole(ax) {
  return String(ax?.role?.value ?? "generic");
}
function isEligible(ax, skipRoles) {
  return !ax?.ignored && ax?.backendDOMNodeId !== void 0 && !skipRoles.has(rawRole(ax));
}
function projectAXTree(axNodes, { skipRoles }) {
  const nodes = Array.isArray(axNodes) ? axNodes : [];
  const byId = /* @__PURE__ */ new Map();
  for (const ax of nodes) {
    if (typeof ax?.nodeId === "string" && ax.nodeId.length > 0) byId.set(ax.nodeId, ax);
  }
  if (nodes.length === 0 || byId.size !== nodes.length) return { projected: false };
  const parentOf = /* @__PURE__ */ new Map();
  for (const ax of nodes) {
    if (!Array.isArray(ax.childIds)) continue;
    for (const childId of ax.childIds) {
      if (childId === ax.nodeId) continue;
      if (!parentOf.has(childId)) parentOf.set(childId, ax.nodeId);
    }
  }
  const items = /* @__PURE__ */ new Map();
  let index = 0;
  for (const ax of nodes) {
    if (!isEligible(ax, skipRoles)) continue;
    items.set(ax.nodeId, { id: ax.nodeId, ax, children: [], parent: null, index: index++ });
  }
  const nearestEligibleAncestor = (ax) => {
    const seen = /* @__PURE__ */ new Set([ax.nodeId]);
    let cursorId = typeof ax.parentId === "string" ? ax.parentId : parentOf.get(ax.nodeId);
    for (let hop = 0; hop < MAX_ANCESTOR_HOPS && cursorId !== void 0; hop += 1) {
      if (seen.has(cursorId)) return null;
      seen.add(cursorId);
      if (items.has(cursorId)) return cursorId;
      const next = byId.get(cursorId);
      cursorId = typeof next?.parentId === "string" ? next.parentId : parentOf.get(cursorId);
    }
    return null;
  };
  const roots = [];
  for (const item of items.values()) {
    const ancestorId = nearestEligibleAncestor(item.ax);
    const parent = ancestorId === null || ancestorId === void 0 ? null : items.get(ancestorId);
    if (parent === null || parent === void 0 || parent === item) {
      item.parent = null;
      roots.push(item);
      continue;
    }
    item.parent = parent;
    parent.children.push(item);
  }
  for (const item of items.values()) item.children.sort((a, b) => a.index - b.index);
  roots.sort((a, b) => a.index - b.index);
  return { projected: true, items, roots };
}
function detach(item) {
  const parent = item.parent;
  if (parent === null || parent === void 0) return;
  const at = parent.children.indexOf(item);
  if (at >= 0) parent.children.splice(at, 1);
  item.parent = null;
}
function removeItem(root, item) {
  detach(item);
  item.children = [];
  item.removed = true;
  root.items.delete(item.id);
}
function walkTree(root, visit) {
  const walk = (item) => {
    for (const child of [...item.children]) {
      if (child.removed === true) continue;
      walk(child);
    }
    if (item.removed === true) return;
    visit(item);
  };
  for (const item of [...root.roots]) {
    if (item.removed === true) continue;
    walk(item);
  }
}
function markEmptyDisabledCandidates(root) {
  let marked = 0;
  walkTree(root, (item) => {
    if (TEXT_SURFACE_ROLES.has(roleOf(item.ax))) return;
    if (roleOf(item.ax) === "link") return;
    if (truthyProperty(item.ax, "disabled") === false) return;
    if (truthyProperty(item.ax, "focused")) return;
    if (item.children.length !== 0) return;
    if (hasDescriptiveAttributes(item.ax)) return;
    item.pruneEmptyDisabled = true;
    marked += 1;
  });
  return marked;
}
function mergeSingleItemGroups(root) {
  let replaced = 0;
  let restarts = 0;
  for (let pass = 0; pass < MAX_REPLACED_PASSES; pass += 1) {
    let hitThisPass = 0;
    for (const item of [...root.items.values()]) {
      if (item.removed === true) continue;
      if (roleOf(item.ax) !== "group") continue;
      if (isActionHandle(item.ax)) continue;
      if (truthyProperty(item.ax, "focused")) continue;
      if (hasDescriptiveAttributes(item.ax)) continue;
      if (item.children.length !== 1) continue;
      const only = item.children[0];
      if (only === void 0 || only.removed === true) continue;
      const parent = item.parent;
      if (parent === null || parent === void 0) {
        const at = root.roots.indexOf(item);
        only.parent = null;
        if (at >= 0) root.roots[at] = only;
        else root.roots.push(only);
      } else {
        const at = parent.children.indexOf(item);
        if (at >= 0) parent.children[at] = only;
        else parent.children.push(only);
        only.parent = parent;
      }
      item.children = [];
      item.removed = true;
      root.items.delete(item.id);
      replaced += 1;
      hitThisPass += 1;
    }
    if (hitThisPass === 0) break;
    if (pass > 0) restarts += 1;
  }
  return { replaced, restarts };
}
function flattenRedundantHierarchy(root) {
  let flattened = 0;
  walkTree(root, (item) => {
    if (isActionHandle(item.ax)) return;
    if (truthyProperty(item.ax, "focused")) return;
    if (hasDescriptiveAttributes(item.ax)) return;
    if (item.children.length === 0) return;
    const role = roleOf(item.ax);
    for (const child of [...item.children]) {
      if (child.removed === true) continue;
      if (roleOf(child.ax) !== role) continue;
      if (isActionHandle(child.ax)) continue;
      if (hasDescriptiveAttributes(child.ax)) continue;
      if (truthyProperty(child.ax, "focused")) continue;
      if (truthyProperty(child.ax, "focusable")) continue;
      if (child.pruneEmptyDisabled === true) continue;
      const at = item.children.indexOf(child);
      if (at < 0) continue;
      const grandchildren = [...child.children];
      item.children.splice(at, 1, ...grandchildren);
      for (const grandchild of grandchildren) grandchild.parent = item;
      child.children = [];
      child.removed = true;
      root.items.delete(child.id);
      flattened += 1;
    }
  });
  return flattened;
}
function mergeTextOnlySiblings(root, { sensitiveText } = {}) {
  let runs = 0;
  let mergedMembers = 0;
  const isText = (child) => TEXT_ROLES.has(roleOf(child.ax)) && ownText(child.ax).length > 0 && !isActionHandle(child.ax) && child.children.length === 0 && (sensitiveText === void 0 || !sensitiveText(ownText(child.ax)));
  walkTree(root, (item) => {
    if (isActionHandle(item.ax)) return;
    if (truthyProperty(item.ax, "focusable")) return;
    if (item.children.length < 2) return;
    let index = 0;
    while (index < item.children.length) {
      let end = index;
      while (end < item.children.length && isText(item.children[end])) end += 1;
      const length = end - index;
      if (length <= 1) {
        index = end > index ? end : index + 1;
        continue;
      }
      runs += 1;
      const run = item.children.slice(index, end);
      const chunks = [];
      let current = [];
      let currentLength = 0;
      for (const child of run) {
        const text = ownText(child.ax);
        const addition = current.length === 0 ? text.length : text.length + 1;
        if (currentLength + addition > TEXT_SEGMENT_CHARS && current.length > 0) {
          chunks.push(current);
          current = [child];
          currentLength = text.length;
          continue;
        }
        current.push(child);
        currentLength += addition;
      }
      if (current.length > 0) chunks.push(current);
      const spliced = [];
      for (const chunk of chunks) {
        const [carrier, ...absorbed] = chunk;
        carrier.ax = {
          ...carrier.ax,
          name: { value: chunk.map((child) => ownText(child.ax)).join(" ") },
          dshMergedMembers: chunk.map((child) => ({
            axNodeId: child.id,
            backendNodeId: child.ax.backendDOMNodeId,
            text: ownText(child.ax),
            // F-05 修复轮补：否决路径（snapshot.js）要把成员放回独立可见面，需要原 role
            //（丢了这个字段，恢复出来的节点会全部冒充 StaticText）。
            role: rawRole(child.ax)
          }))
        };
        for (const absorbedItem of absorbed) removeItem(root, absorbedItem);
        mergedMembers += absorbed.length;
        spliced.push(carrier);
      }
      item.children.splice(index, length, ...spliced);
      for (const survivor of spliced) survivor.parent = item;
      index += spliced.length;
    }
  });
  return { runs, mergedMembers };
}
function sweepAXTree(axNodes, { skipRoles, sensitiveText }) {
  const source = Array.isArray(axNodes) ? axNodes : [];
  const eligibleCount = source.filter((ax) => isEligible(ax, skipRoles)).length;
  const stats = {
    applied: false,
    reason: "unprojectable-tree",
    eligibleBefore: eligibleCount,
    eligibleAfter: eligibleCount,
    markedEmptyDisabled: 0,
    // 规则3 候选（真删点延后）
    removedEmptyDisabled: 0,
    // 规则3 已确认删除（属性核过：非凭据、非文件、非隐藏）
    rescuedEmptyDisabled: 0,
    // 规则3 候选被 DOM 属性救回（凭据/文件/隐藏面 ⇒ 不删）
    replacedSingleItemGroups: 0,
    // 规则4（出口 .replaced）
    replacedRestarts: 0,
    // `.replaced` 重启轮数（重启是否真的在跑，这一计数就是可观测面）
    flattenedRedundantHierarchy: 0,
    // 规则5（出口 .transformed）
    mergedTextSiblingRuns: 0,
    // 规则8（出口 .transformed）
    mergedTextMembers: 0,
    unmergedTextRuns: 0,
    // 规则8 被属性否决的段数（安全优先，宁可不并）
    runOrder: []
  };
  const projected = projectAXTree(source, { skipRoles });
  if (projected.projected !== true) return { swept: null, stats };
  if (projected.roots.length === 0 && projected.items.size > 0) return { swept: null, stats };
  const root = { items: projected.items, roots: projected.roots };
  const stages = {
    pruneEmptyDisabledElements: () => {
      stats.markedEmptyDisabled = markEmptyDisabledCandidates(root);
    },
    mergeSingleItemGroups: () => {
      const { replaced, restarts } = mergeSingleItemGroups(root);
      stats.replacedSingleItemGroups = replaced;
      stats.replacedRestarts = restarts;
    },
    flattenRedundantHierarchy: () => {
      stats.flattenedRedundantHierarchy = flattenRedundantHierarchy(root);
    },
    mergeTextOnlySiblings: () => {
      const { runs, mergedMembers } = mergeTextOnlySiblings(root, { sensitiveText });
      stats.mergedTextSiblingRuns = runs;
      stats.mergedTextMembers = mergedMembers;
    }
  };
  for (const name2 of ACTIVE_PIPELINE_ORDER) {
    const stage = stages[name2];
    if (stage === void 0) continue;
    stats.runOrder.push(name2);
    stage();
  }
  const survivors = [];
  const collect = (item) => {
    if (item.removed === true) return;
    survivors.push({
      ax: { ...item.ax },
      pruneEmptyDisabled: item.pruneEmptyDisabled === true
    });
    for (const child of item.children) collect(child);
  };
  for (const item of root.roots) collect(item);
  stats.applied = true;
  stats.reason = "swept";
  stats.eligibleAfter = survivors.length;
  return { swept: survivors, stats };
}
var CHANGE_KINDS = Object.freeze(["none", "insert", "update", "remove"]);
var DIFFERENCE_LINE_BUDGET = 32;
function projectDeltaNodes(nodes, difference) {
  const keep = /* @__PURE__ */ new Set([...difference?.added ?? [], ...difference?.updated ?? []]);
  const list = Array.isArray(nodes) ? nodes : [];
  return list.map((node) => {
    if (keep.has(node?.nodeId)) return node;
    return {
      nodeId: node.nodeId,
      credential: node.credential === true,
      ...node.blocked === true ? { blocked: true } : {}
    };
  });
}
function measureDeltaBytes(fullNodes, deltaNodes, lines) {
  const full = Buffer.byteLength(JSON.stringify(Array.isArray(fullNodes) ? fullNodes : []), "utf8");
  const diff = Buffer.byteLength(JSON.stringify(Array.isArray(deltaNodes) ? deltaNodes : []), "utf8") + Buffer.byteLength(JSON.stringify(Array.isArray(lines) ? lines : []), "utf8");
  return {
    full,
    diff,
    saved: full - diff,
    ratioMilli: full > 0 ? Math.round(diff * 1e3 / full) : 1e3
  };
}
function byteGateVerdict(bytes, options = {}) {
  const floorBytes = Number.isInteger(options.floorBytes) && options.floorBytes > 0 ? options.floorBytes : DIFFERENCE_BYTE_GATE.floorBytes;
  const ratioNumerator = Number.isInteger(options.ratioNumerator) && options.ratioNumerator >= 0 ? options.ratioNumerator : DIFFERENCE_BYTE_GATE.ratioNumerator;
  const ratioDenominator = Number.isInteger(options.ratioDenominator) && options.ratioDenominator > 0 ? options.ratioDenominator : DIFFERENCE_BYTE_GATE.ratioDenominator;
  const gate = { mode: "byte", floorBytes, ratioNumerator, ratioDenominator };
  if (bytes.saved < floorBytes) return { available: false, reason: "below-byte-floor", gate };
  if (bytes.diff * ratioDenominator > bytes.full * ratioNumerator) {
    return { available: false, reason: "over-byte-ratio", gate };
  }
  return { available: true, reason: "changed", gate };
}
function renderSnapshotLine(node) {
  const bounds = node?.bounds;
  const geometry = bounds ? `${bounds.x},${bounds.y} ${bounds.width}x${bounds.height}` : "";
  return [
    String(node?.nodeId ?? ""),
    String(node?.role ?? "generic"),
    String(node?.name ?? ""),
    String(node?.value ?? ""),
    geometry
  ].join("\0");
}
function renderSnapshot(nodes) {
  const list = Array.isArray(nodes) ? nodes : [];
  return {
    keys: list.map((node) => String(node?.key ?? node?.nodeId ?? "")),
    nodeIds: list.map((node) => String(node?.nodeId ?? "")),
    lines: list.map((node) => renderSnapshotLine(node))
  };
}
function differenceLines(prior, current, options = {}) {
  const lineBudget = Number.isInteger(options.lineBudget) && options.lineBudget > 0 ? options.lineBudget : DIFFERENCE_LINE_BUDGET;
  const ignoreBudget = options.ignoreBudget === true;
  const gateMode = options.gateMode === "byte" || options.gateMode === "shadow" ? options.gateMode : "count";
  const verbose = gateMode !== "count";
  const blank = (reason, extra = {}) => ({
    available: false,
    reason,
    lines: [],
    added: [],
    removed: [],
    addedCount: 0,
    removedCount: 0,
    updatedCount: 0,
    baseSnapshotId: null,
    ...verbose ? { updated: [] } : {},
    ...extra
  });
  if (options.disabled === true) return blank("disabled");
  if (prior === void 0 || prior === null) return blank("no-base");
  if (options.currentGeneration !== void 0 && prior.generation !== options.currentGeneration) {
    return blank("generation-changed", { baseSnapshotId: prior.snapshotId ?? null });
  }
  if (options.currentDocumentKey !== void 0 && prior.documentKey !== void 0 && prior.documentKey !== options.currentDocumentKey) {
    return blank("document-changed", { baseSnapshotId: prior.snapshotId ?? null });
  }
  if (options.currentSnapshotId !== void 0 && prior.snapshotId !== void 0 && prior.snapshotId !== options.currentSnapshotId) {
    return blank("no-base", { baseSnapshotId: prior.snapshotId ?? null });
  }
  const priorKeys = prior.keys ?? [];
  const priorIndex = new Map(priorKeys.map((key, position) => [key, position]));
  const nextKeys = current.keys ?? [];
  const nextSet = new Set(nextKeys);
  const added = [];
  const removed = [];
  const updated = [];
  const lines = [];
  let updatedCount = 0;
  for (let position = 0; position < nextKeys.length; position += 1) {
    const key = nextKeys[position];
    const at = priorIndex.get(key);
    if (at === void 0) {
      const currentId = (current.nodeIds ?? [])[position] ?? "";
      added.push(currentId);
      lines.push(`+ ${currentId} ${renderForLine(current.lines?.[position])}`.trimEnd());
      continue;
    }
    if ((prior.lines ?? [])[at] !== (current.lines ?? [])[position]) {
      updatedCount += 1;
      const currentId = (current.nodeIds ?? [])[position] ?? "";
      updated.push(currentId);
      lines.push(`~ ${currentId} ${renderForLine(prior.lines?.[at])} -> ${renderForLine(current.lines?.[position])}`.trimEnd());
    }
  }
  for (let position = 0; position < priorKeys.length; position += 1) {
    if (nextSet.has(priorKeys[position])) continue;
    const identity = renderForLine(prior.lines?.[position]);
    const priorId = options.stableNodeIds === true ? String((prior.nodeIds ?? [])[position] ?? "") : "";
    const head = priorId ? `${priorId} ${identity}` : identity;
    removed.push(head);
    lines.push(`- ${head}`);
  }
  const used = added.length + removed.length + updatedCount;
  if (used === 0) {
    return {
      available: true,
      reason: "unchanged",
      lines: [],
      added: [],
      removed: [],
      addedCount: 0,
      removedCount: 0,
      updatedCount: 0,
      baseSnapshotId: prior.snapshotId ?? null,
      ...verbose ? { updated: [], budget: { limit: lineBudget, used: 0 } } : {}
    };
  }
  if (gateMode !== "byte" && !ignoreBudget && used > lineBudget) {
    if (verbose) {
      return {
        available: false,
        reason: "budget-exceeded",
        lines,
        added,
        removed,
        updated,
        addedCount: added.length,
        removedCount: removed.length,
        updatedCount,
        baseSnapshotId: prior.snapshotId ?? null,
        budget: { limit: lineBudget, used }
      };
    }
    return blank("budget-exceeded", {
      baseSnapshotId: prior.snapshotId ?? null,
      updatedCount,
      budget: { limit: lineBudget, used }
    });
  }
  return {
    available: true,
    reason: "changed",
    lines,
    added,
    removed,
    addedCount: added.length,
    removedCount: removed.length,
    updatedCount,
    baseSnapshotId: prior.snapshotId ?? null,
    budget: { limit: lineBudget, used },
    ...verbose ? { updated } : {}
  };
}
function renderForLine(line) {
  if (typeof line !== "string") return "?";
  const [, role = "", name2 = "", value = "", geometry = ""] = line.split("\0");
  const label = name2 || value;
  const head = label ? `${role} "${label}"` : role;
  return geometry ? `${head} @${geometry}` : head;
}

// packages/host/src/snapshot.js
var CREDENTIAL_PATTERN = /(?:password|passwd|pwd|otp|one[-_ ]?time|mfa|2fa|two[-_ ]?factor|verification|recovery|backup code|(?:api|access|private|client|auth)[-_ ]?key|ssn|social security|passport|payment|credit card|card number|cvv|cvc|card expiry|expiration date|bank account|routing number|account number|token|secret|username|user name|email|e-mail|phone|mobile|passcode|(?<![\w-])tel(?![\w-])|credential)/iu;
var STRONG_SECRET_PATTERN = /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:otp|one[- ]time (?:password|code)|verification code|recovery code|backup code|api[- ]?key|private key|ssn|social security number|passport number|payment card number|cvv|cvc)\b|\b(?:sk|pk|rk|ghp|github_pat)_[A-Za-z0-9_-]{16,}\b|\bsk-[A-Za-z0-9_-]{8,}\b|\bAKIA[0-9A-Z]{16}\b|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b|\b\d{3}-\d{2}-\d{4}\b)/iu;
var EDITABLE_ROLES = /* @__PURE__ */ new Set(["textbox", "searchbox", "combobox", "spinbutton", "textarea"]);
var SKIP_ROLES = /* @__PURE__ */ new Set(["root", "generic", "none", "ignored", "InlineTextBox"]);
function textOf(value, max = 160) {
  if (value === void 0 || value === null) return void 0;
  const text = String(value).replace(/\s+/gu, " ").trim();
  if (!text) return void 0;
  return text.length > max ? `${text.slice(0, max - 1)}\u2026` : text;
}
var IDENTITY_MAP_LIMIT = MAX_SNAPSHOT_NODES * 20;
function stableNodeId(session, backendNodeId, documentKey, { enabled = true } = {}) {
  if (!enabled) return { id: null, reset: false };
  const cap = Number.isInteger(session.snapshotIdentityCap) && session.snapshotIdentityCap > 0 ? session.snapshotIdentityCap : IDENTITY_MAP_LIMIT;
  let identity = session.snapshotIdentity;
  if (identity === void 0 || identity.generation !== session.generation || identity.targetId !== session.targetId) {
    identity = { generation: session.generation, targetId: session.targetId, byNode: /* @__PURE__ */ new Map(), sequence: 0 };
    session.snapshotIdentity = identity;
  }
  const key = `${documentKey ?? "null"}#${backendNodeId}`;
  const existing = identity.byNode.get(key);
  if (existing !== void 0) return { id: existing, reset: false };
  let reset = false;
  if (identity.byNode.size >= cap) {
    identity.byNode = /* @__PURE__ */ new Map();
    identity.sequence = 0;
    reset = true;
  }
  const allocated = `n${identity.sequence + 1}`;
  identity.sequence += 1;
  identity.byNode.set(key, allocated);
  return { id: allocated, reset };
}
function disabledReductionStats(axNodes) {
  const eligibleCount = (Array.isArray(axNodes) ? axNodes : []).filter((node) => !node.ignored && node.backendDOMNodeId !== void 0 && !SKIP_ROLES.has(node.role?.value)).length;
  return {
    applied: false,
    reason: "disabled-by-config",
    eligibleBefore: eligibleCount,
    eligibleAfter: eligibleCount,
    markedEmptyDisabled: 0,
    removedEmptyDisabled: 0,
    rescuedEmptyDisabled: 0,
    replacedSingleItemGroups: 0,
    replacedRestarts: 0,
    flattenedRedundantHierarchy: 0,
    mergedTextSiblingRuns: 0,
    mergedTextMembers: 0,
    unmergedTextRuns: 0,
    runOrder: []
  };
}
function attributesOf(description) {
  const attributes = description?.node?.attributes;
  if (!Array.isArray(attributes)) return /* @__PURE__ */ new Map();
  const result = /* @__PURE__ */ new Map();
  for (let index = 0; index + 1 < attributes.length; index += 2) {
    result.set(String(attributes[index]), String(attributes[index + 1]));
  }
  return result;
}
function isHidden(attributes) {
  if (attributes.get("hidden") !== void 0) return true;
  if (attributes.get("aria-hidden") === "true") return true;
  const type = (attributes.get("type") ?? "").toLowerCase();
  if (type === "hidden") return true;
  const style = (attributes.get("style") ?? "").toLowerCase().replace(/\s+/gu, "");
  if (style.includes("display:none") || style.includes("visibility:hidden")) return true;
  return false;
}
function isFileInput(attributes) {
  return (attributes.get("type") ?? "").toLowerCase() === "file";
}
function isEditableField(role, attributes) {
  if (EDITABLE_ROLES.has(role)) return true;
  if ((attributes.get("contenteditable") ?? "").toLowerCase() === "true") return true;
  return ["text", "search", "password", "email", "tel", "number", "url", "textarea"].includes((attributes.get("type") ?? "").toLowerCase());
}
function isCredentialField(role, name2, attributes) {
  if (!isEditableField(role, attributes)) return false;
  const haystack = [
    role,
    name2,
    attributes.get("type"),
    attributes.get("autocomplete"),
    attributes.get("name"),
    attributes.get("id"),
    attributes.get("placeholder"),
    attributes.get("aria-label"),
    attributes.get("title")
  ].filter(Boolean).join(" ");
  return CREDENTIAL_PATTERN.test(haystack);
}
function isStrongSecretText(value) {
  return value !== void 0 && value !== null && STRONG_SECRET_PATTERN.test(String(value));
}
async function captureSnapshot(cdp, session, { signal, now = Date.now(), store = true, strict = false, includeUrlDetails = false, snapshotDiff = {}, reduce = true, delta = {} } = {}) {
  throwIfAborted(signal);
  const cdpSessionId = session.cdpSessionId;
  const [axTree] = await Promise.all([
    cdp.send("Accessibility.getFullAXTree", {}, cdpSessionId, signal)
  ]);
  throwIfAborted(signal);
  const rawNodes = axTree?.nodes ?? [];
  const { swept, stats: reduction } = reduce ? sweepAXTree(rawNodes, {
    skipRoles: SKIP_ROLES,
    sensitiveText: (value) => STRONG_SECRET_PATTERN.test(String(value))
  }) : { swept: null, stats: disabledReductionStats(rawNodes) };
  const unprojected = rawNodes.filter((node) => !node.ignored && node.backendDOMNodeId !== void 0 && !SKIP_ROLES.has(node.role?.value)).map((ax) => ({ ax }));
  const eligible = swept ?? unprojected;
  const candidates = eligible.slice(0, MAX_SNAPSHOT_CANDIDATES);
  const eligibleLength = eligible.length;
  const rawEligibleLength = swept ? reduction.eligibleBefore : unprojected.length;
  const nodes = [];
  const nodeMap = /* @__PURE__ */ new Map();
  const stableIdsEnabled = snapshotDiff.stableNodeIds !== false;
  const documentKey = stableIdsEnabled ? [session.mainFrameId, session.mainLoaderId].filter((value) => value !== void 0 && value !== null).join(":") || null : session.mainFrameId === void 0 ? null : String(session.mainFrameId);
  let identityResetThisTick = false;
  let characters = 0;
  const truncation = {
    reason: null,
    limits: { candidates: MAX_SNAPSHOT_CANDIDATES, nodes: MAX_SNAPSHOT_NODES, characters: MAX_SNAPSHOT_CHARS },
    candidatesTotal: eligibleLength,
    considered: candidates.length,
    preSweepTotal: rawEligibleLength,
    dropped: {
      hidden: 0,
      geometry: 0,
      candidateWindow: Math.max(0, eligibleLength - candidates.length),
      nodeCap: 0,
      charCap: 0,
      prunedBySweep: 0,
      // 不可寻址（bnd 非整数 / 同拍重复认领同一 bnd）：这样的节点即使进了画面也是死句柄，
      // 稳定身份换代后一律挡在门外并**记账**（不许静默）。
      unaddressable: 0
    }
  };
  let truncated = truncation.dropped.candidateWindow > 0;
  if (truncated) truncation.reason = "candidates";
  const describeAttributes = async (backendNodeId) => {
    const description = await cdp.send("DOM.describeNode", { backendNodeId, depth: 0 }, cdpSessionId, signal);
    return attributesOf(description);
  };
  for (const candidate of candidates) {
    if (nodes.length >= MAX_SNAPSHOT_NODES) {
      truncated = true;
      truncation.reason = truncation.reason ?? "nodes";
      truncation.dropped.nodeCap = candidates.length - nodes.length;
      break;
    }
    throwIfAborted(signal);
    const ax = candidate.ax;
    if (candidate.pruneEmptyDisabled === true) {
      let pruneAttributes;
      try {
        pruneAttributes = await describeAttributes(ax.backendDOMNodeId);
      } catch (error) {
        throwIfAborted(signal);
        if (strict) throw error;
        pruneAttributes = null;
      }
      if (pruneAttributes !== void 0 && pruneAttributes !== null) {
        const sensitive = isFileInput(pruneAttributes) || isCredentialField(textOf(ax.role?.value, 64) ?? "generic", ax.name?.value, pruneAttributes) || isStrongSecretText(ax.name?.value) || isStrongSecretText(ax.value?.value);
        const advisoryClickable = pruneAttributes.has("href") || pruneAttributes.has("aria-disabled") && !pruneAttributes.has("disabled");
        if (sensitive) {
          reduction.rescuedEmptyDisabled += 1;
        } else if (advisoryClickable) {
          reduction.rescuedEmptyDisabled += 1;
        } else if (isHidden(pruneAttributes)) {
          truncation.dropped.hidden += 1;
          reduction.removedEmptyDisabled += 1;
          continue;
        } else {
          truncation.dropped.prunedBySweep += 1;
          reduction.removedEmptyDisabled += 1;
          continue;
        }
      }
    }
    const members = Array.isArray(ax.dshMergedMembers) ? ax.dshMergedMembers : null;
    let mergedName;
    if (members !== null && members.length > 1) {
      let vetoed = false;
      try {
        for (const member of members) {
          const memberAttributes = await describeAttributes(member.backendNodeId);
          if (memberAttributes === null || memberAttributes === void 0 || memberAttributes.size === 0) {
            vetoed = true;
            break;
          }
          if (isHidden(memberAttributes)) {
            vetoed = true;
            break;
          }
        }
      } catch (error) {
        throwIfAborted(signal);
        if (strict) throw error;
        vetoed = true;
      }
      if (vetoed) {
        reduction.unmergedTextRuns += 1;
        const at = candidates.indexOf(candidate);
        const restored = members.slice(1).map((member) => ({
          ax: {
            role: { value: member.role ?? "StaticText" },
            name: { value: member.text },
            backendDOMNodeId: member.backendNodeId
          }
        }));
        if (at >= 0) candidates.splice(at + 1, 0, ...restored);
        ax.name = { value: members[0].text };
        ax.dshMergedMembers = void 0;
      } else {
        mergedName = members.map((member) => member.text).join(" ");
      }
    }
    let description;
    let box;
    try {
      ;
      [description, box] = await Promise.all([
        cdp.send("DOM.describeNode", { backendNodeId: ax.backendDOMNodeId, depth: 0 }, cdpSessionId, signal),
        cdp.send("DOM.getBoxModel", { backendNodeId: ax.backendDOMNodeId }, cdpSessionId, signal)
      ]);
    } catch (error) {
      throwIfAborted(signal);
      if (strict) throw error;
      truncation.dropped.geometry += 1;
      continue;
    }
    const attributes = attributesOf(description);
    if (isHidden(attributes)) {
      truncation.dropped.hidden += 1;
      continue;
    }
    let point;
    try {
      point = pointFromBoxModel(box?.model);
    } catch (error) {
      throwIfAborted(signal);
      if (strict) fail(ERROR_CODES.NODE_NOT_FOUND, "Visible node has no usable bounding box");
      truncation.dropped.geometry += 1;
      continue;
    }
    if (point.width <= 0 || point.height <= 0) {
      truncation.dropped.geometry += 1;
      continue;
    }
    const role = textOf(ax.role?.value, 64) ?? "generic";
    const rawName = mergedName === void 0 ? textOf(ax.name?.value) : textOf(mergedName);
    const blocked = isFileInput(attributes);
    const fullName = mergedName !== void 0 ? mergedName : ax.name?.value === void 0 ? void 0 : String(ax.name.value);
    const fullValue = ax.value?.value === void 0 ? void 0 : String(ax.value.value);
    const credential = blocked || isCredentialField(role, fullName, attributes) || isStrongSecretText(fullName) || isStrongSecretText(fullValue);
    const rawValue = credential ? void 0 : textOf(ax.value?.value);
    const name2 = credential ? "<redacted>" : rawName;
    const value = credential ? void 0 : rawValue;
    const addedCharacters = (name2?.length ?? 0) + (value?.length ?? 0);
    if (characters + addedCharacters > MAX_SNAPSHOT_CHARS) {
      truncated = true;
      truncation.reason = truncation.reason ?? "characters";
      truncation.dropped.charCap = candidates.length - nodes.length;
      break;
    }
    characters += addedCharacters;
    if (stableIdsEnabled && !Number.isInteger(ax.backendDOMNodeId)) {
      truncation.dropped.unaddressable += 1;
      continue;
    }
    const identity = stableNodeId(session, ax.backendDOMNodeId, documentKey, { enabled: stableIdsEnabled });
    if (identity.reset) identityResetThisTick = true;
    const nodeId = identity.id ?? `n${nodes.length + 1}`;
    if (stableIdsEnabled && nodeMap.has(nodeId)) {
      truncation.dropped.unaddressable += 1;
      continue;
    }
    const publicNode = {
      nodeId,
      role,
      ...name2 ? { name: name2 } : {},
      ...value ? { value } : {},
      bounds: {
        x: Math.round(point.x * 100) / 100,
        y: Math.round(point.y * 100) / 100,
        width: Math.round(point.width * 100) / 100,
        height: Math.round(point.height * 100) / 100
      },
      credential,
      blocked
    };
    nodes.push(publicNode);
    nodeMap.set(nodeId, {
      backendNodeId: ax.backendDOMNodeId,
      role,
      name: name2,
      credential,
      blocked,
      bounds: publicNode.bounds
    });
  }
  throwIfAborted(signal);
  const snapshotId = randomUUID2();
  const rendered = renderSnapshot(nodes.map((node) => ({ ...node, key: nodeMap.get(node.nodeId)?.backendNodeId })));
  const fullNodes = nodes;
  const baselineForDiff = identityResetThisTick ? void 0 : session.snapshotRender;
  let difference = differenceLines(baselineForDiff, rendered, {
    currentGeneration: session.generation,
    currentDocumentKey: documentKey,
    stableNodeIds: stableIdsEnabled,
    // 基线若不是"当前这张快照"（被别的路径换掉/失效过），弃用它、当没有基线。
    currentSnapshotId: session.snapshot?.snapshotId,
    ...snapshotDiff
  });
  let deliveredNodes = fullNodes;
  const gateMode = snapshotDiff.gateMode === "byte" || snapshotDiff.gateMode === "shadow" ? snapshotDiff.gateMode : "count";
  if (gateMode !== "count" && ["changed", "unchanged", "budget-exceeded"].includes(difference.reason)) {
    const projected = projectDeltaNodes(fullNodes, difference);
    const bytes = measureDeltaBytes(fullNodes, projected, difference.lines);
    const verdict = byteGateVerdict(bytes, snapshotDiff);
    difference = {
      ...difference,
      bytes: { full: bytes.full, diff: bytes.diff, saved: bytes.saved, ratioMilli: bytes.ratioMilli },
      gate: verdict.gate
    };
    if (gateMode === "shadow") {
      difference = {
        ...difference,
        shadow: { mode: "shadow", wouldDeliver: verdict.available, wouldReason: verdict.reason }
      };
    } else if (!verdict.available) {
      difference = {
        ...difference,
        available: false,
        reason: verdict.reason,
        lines: [],
        added: [],
        removed: [],
        updated: [],
        addedCount: 0,
        removedCount: 0,
        updatedCount: 0
      };
    } else if (delta.enabled === true) {
      difference = {
        ...difference,
        available: true,
        reason: difference.reason === "unchanged" ? "unchanged" : "changed",
        delivered: true
      };
      deliveredNodes = projected;
    }
  }
  const emitObservability = !(reduce === false && snapshotDiff.disabled === true);
  const snapshot = {
    snapshotId,
    sessionId: session.sessionId,
    targetId: session.targetId,
    generation: session.generation,
    revision: session.revision,
    fence: session.fence,
    origin: session.status.origin,
    url: includeUrlDetails ? session.status.url : redactUrl(session.status.url),
    title: session.status.title,
    nodes: deliveredNodes,
    truncated,
    ...emitObservability ? { truncation, reduction, difference } : {},
    createdAt: now,
    expiresAt: now + SNAPSHOT_TTL_MS
  };
  if (store) {
    session.snapshot = { ...snapshot, nodes: fullNodes, nodeMap };
    session.snapshotRender = { ...rendered, snapshotId, generation: session.generation, documentKey };
    session.snapshotCounter += 1;
  }
  return snapshot;
}
function credentialFailure(error) {
  if (error instanceof HostError && error.code === ERROR_CODES.CANCELLED) throw error;
  throw new HostError(
    ERROR_CODES.CREDENTIAL_VISIBLE,
    "Screenshot blocked because sensitive fields could not be ruled out",
    { cause: error }
  );
}
async function scanFrame(cdp, cdpSessionId, signal) {
  const axTree = await cdp.send("Accessibility.getFullAXTree", {}, cdpSessionId, signal);
  if (!axTree || !Array.isArray(axTree.nodes)) {
    fail(ERROR_CODES.CREDENTIAL_VISIBLE, "Screenshot blocked because the accessibility scan was incomplete");
  }
  for (const ax of axTree.nodes) {
    throwIfAborted(signal);
    if (ax?.ignored || SKIP_ROLES.has(ax?.role?.value)) continue;
    const role = String(ax?.role?.value ?? "");
    const name2 = ax?.name?.value === void 0 ? "" : String(ax.name.value);
    const value = ax?.value?.value === void 0 ? "" : String(ax.value.value);
    const editable = EDITABLE_ROLES.has(role);
    const strongSecret = isStrongSecretText(name2) || isStrongSecretText(value);
    const inspectDom = editable || role === "button" || strongSecret;
    if (!inspectDom) continue;
    if (ax?.backendDOMNodeId === void 0) {
      if (editable && CREDENTIAL_PATTERN.test(`${role} ${name2}`) || strongSecret) {
        fail(ERROR_CODES.CREDENTIAL_VISIBLE, "Screenshot blocked because a sensitive field could not be inspected");
      }
      continue;
    }
    const description = await cdp.send("DOM.describeNode", { backendNodeId: ax.backendDOMNodeId, depth: 0 }, cdpSessionId, signal);
    if (!description?.node || !Array.isArray(description.node.attributes)) {
      if (editable || strongSecret || /file|upload|choose/iu.test(name2)) {
        fail(ERROR_CODES.CREDENTIAL_VISIBLE, "Screenshot blocked because a field could not be inspected");
      }
      continue;
    }
    const attributes = attributesOf(description);
    if (isHidden(attributes)) continue;
    const sensitive = isFileInput(attributes) || isCredentialField(role, name2, attributes) || isStrongSecretText(name2) || isStrongSecretText(value);
    if (!sensitive) continue;
    const box = await cdp.send("DOM.getBoxModel", { backendNodeId: ax.backendDOMNodeId }, cdpSessionId, signal);
    const point = pointFromBoxModel(box?.model);
    if (point.width > 0 && point.height > 0) {
      fail(ERROR_CODES.CREDENTIAL_VISIBLE, "Screenshot blocked because the visible page contains credential, payment, or file fields");
    }
  }
}
async function assertNoVisibleCredentials(cdp, session, { signal } = {}) {
  const revision = session.revision;
  const fence = session.fence;
  const generation = session.generation;
  const targetId = session.targetId;
  const url = session.status.url;
  const childSessionIds = [...session.childCdpSessions];
  try {
    throwIfAborted(signal);
    await scanFrame(cdp, session.cdpSessionId, signal);
    for (const childSessionId of childSessionIds) {
      const targetType = session.childTargetTypes?.get(childSessionId);
      if (targetType && targetType !== "page" && targetType !== "iframe") continue;
      await scanFrame(cdp, childSessionId, signal);
    }
    throwIfAborted(signal);
    if (session.revision !== revision || session.fence !== fence || session.generation !== generation || session.targetId !== targetId || session.status.url !== url || session.childCdpSessions.size !== childSessionIds.length || childSessionIds.some((childSessionId) => !session.childCdpSessions.has(childSessionId))) {
      fail(ERROR_CODES.CREDENTIAL_VISIBLE, "Screenshot blocked because the page changed during the sensitive-field scan");
    }
  } catch (error) {
    credentialFailure(error);
  }
}
function requireSnapshot(session, args, now = Date.now()) {
  const snapshot = session.snapshot;
  if (!snapshot) fail(ERROR_CODES.STALE_SNAPSHOT, "No snapshot exists for this session");
  if (args?.snapshotId !== snapshot.snapshotId || args?.revision !== snapshot.revision || args?.fence !== snapshot.fence || args?.sessionId !== snapshot.sessionId || args?.targetId !== snapshot.targetId || args?.generation !== snapshot.generation) {
    fail(ERROR_CODES.STALE_SNAPSHOT, "Snapshot identity, revision, fence, target, or generation is stale");
  }
  if (snapshot.sessionId !== session.sessionId || snapshot.targetId !== session.targetId || snapshot.generation !== session.generation) {
    fail(ERROR_CODES.STALE_SNAPSHOT, "Snapshot belongs to an older Session target or generation");
  }
  if (snapshot.expiresAt <= now) fail(ERROR_CODES.STALE_SNAPSHOT, "Snapshot has expired");
  return snapshot;
}
function requireSnapshotNode(snapshot, nodeId) {
  const node = snapshot.nodeMap.get(nodeId);
  if (!node) throw new HostError(ERROR_CODES.NODE_NOT_FOUND, `Snapshot node not found: ${nodeId}`);
  return node;
}

// packages/host/src/service.js
var TARGET_FILTER = [
  { type: "page", exclude: false },
  { type: "iframe", exclude: false },
  { type: "worker", exclude: false },
  { type: "service_worker", exclude: false }
];
var execFileAsync3 = promisify3(execFile2);
var LIVE_FRAME_POLL_MS = 20;
function emptyStatus(sessionId) {
  return {
    sessionId,
    url: "about:blank",
    title: "",
    origin: "about:blank",
    ready: false,
    fence: 0,
    revision: 0,
    control: "agent",
    generation: 0,
    targetId: null,
    approvedOrigins: [],
    capabilities: { ...DEFAULT_CAPABILITIES }
  };
}
function publicStatus(status, { includeUrlDetails = false } = {}) {
  return {
    ...status,
    url: includeUrlDetails ? status.url : redactUrl(status.url),
    approvedOrigins: Array.isArray(status.approvedOrigins) ? [...status.approvedOrigins] : [],
    capabilities: { ...DEFAULT_CAPABILITIES, ...status.capabilities ?? {} }
  };
}
function isAbortSignal(value) {
  return Boolean(value && typeof value === "object" && "aborted" in value && typeof value.addEventListener === "function");
}
function observationArgs(signal, options) {
  if (isAbortSignal(signal)) return { signal, options: options ?? {} };
  return { signal: void 0, options: signal ?? options ?? {} };
}
function parseFirewallJson(result, label) {
  let report;
  try {
    report = JSON.parse(String(result?.stdout ?? ""));
  } catch (error) {
    throw new HostError(ERROR_CODES.FIREWALL_UNAVAILABLE, `${label} returned invalid JSON`, { cause: error });
  }
  if (!report || typeof report !== "object" || Array.isArray(report)) {
    throw new HostError(ERROR_CODES.FIREWALL_UNAVAILABLE, `${label} returned a non-object report`);
  }
  return report;
}
function assertClearGidReport(result, gid) {
  const report = parseFirewallJson(result, "gidcheck --gid");
  if (report.ok !== true || report.expected_gid !== gid || !Array.isArray(report.processes) || report.processes.length !== 0 || report.unverifiable_pids !== 0) {
    throw new HostError(ERROR_CODES.FIREWALL_UNAVAILABLE, "gidcheck --gid did not prove the slot gid is clear", {
      expectedGid: gid,
      report
    });
  }
}
function assertProcessTreeGidReport(result, rootPid, gid) {
  const report = parseFirewallJson(result, "gidcheck process-tree check");
  if (report.ok !== true || report.root_pid !== rootPid || report.expected_gid !== gid || !Array.isArray(report.processes) || report.processes.length === 0 || report.unverifiable_pids !== void 0 && report.unverifiable_pids !== 0) {
    throw new HostError(ERROR_CODES.FIREWALL_UNAVAILABLE, "gidcheck did not return a valid process-tree verdict", {
      rootPid,
      expectedGid: gid,
      report
    });
  }
  if (!report.processes.some((entry) => entry?.pid === rootPid)) {
    throw new HostError(ERROR_CODES.FIREWALL_UNAVAILABLE, "gidcheck process-tree report omitted the Chromium root PID");
  }
  for (const entry of report.processes) {
    if (!entry || typeof entry !== "object" || !Number.isSafeInteger(entry.pid) || entry.pid <= 1) {
      throw new HostError(ERROR_CODES.FIREWALL_UNAVAILABLE, "gidcheck process-tree report contains an invalid process entry");
    }
    const gidFields = ["gid", "rgid", "svgid"];
    if (gidFields.some((field) => !Object.hasOwn(entry, field) || entry[field] !== gid)) {
      throw new HostError(ERROR_CODES.FIREWALL_UNAVAILABLE, "gidcheck process-tree report contains a non-slot gid", {
        pid: entry.pid,
        expectedGid: gid
      });
    }
  }
}
function finiteNumber(value, name2, min = -1e5, max = 1e5) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    fail(ERROR_CODES.INVALID_ARGUMENT, `${name2} must be a finite number in [${min}, ${max}]`);
  }
  return value;
}
function optionalSnapshotArgs(args) {
  if (args === void 0) return {};
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    fail(ERROR_CODES.INVALID_ARGUMENT, "Expected an argument object");
  }
  return args;
}
async function withAbort(promise, signal) {
  throwIfAborted(signal);
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new HostError(ERROR_CODES.CANCELLED, "Operation cancelled"));
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}
function browserCdp(browser) {
  return browser?.cdp ?? browser;
}
function isLiveFrameFresh(live, session, maxAgeMs) {
  return Boolean(
    live && live.generation === session.generation && typeof live.data === "string" && live.data.length > 0 && Date.now() - live.at <= maxAgeMs
  );
}
function waitTerminalTarget(waiter, attribution, eventEpoch, hasEventIdentity = false) {
  const expectedFrame = waiter.waiterFrame ?? null;
  const expectedLoader = waiter.waiterLoaderId ?? null;
  if (hasEventIdentity && (expectedFrame !== null || expectedLoader !== null)) {
    const frameOk = expectedFrame === null || attribution.frame === expectedFrame;
    const loaderOk = expectedLoader === null || attribution.loaderId === expectedLoader || attribution.loaderId === void 0 || attribution.loaderId === null;
    return frameOk && loaderOk ? "target" : "other";
  }
  const waiterEpoch = waiter.waiterEpoch ?? null;
  if (waiterEpoch === null || eventEpoch === null || eventEpoch === void 0) return "unknown";
  return waiterEpoch === eventEpoch ? "target" : "other";
}
var AgentBrowserHost = class extends EventEmitter {
  constructor({ agents, webServer, connection, approval, config = {}, browser, assetStore, dnsLookup = lookup2, logger = console }) {
    super();
    this.agents = agents;
    this.webServer = webServer;
    this.connection = connection;
    this.approval = approval;
    this.config = {
      width: 1024,
      height: 768,
      deviceScaleFactor: 1,
      screencastQuality: 80,
      screencastMaxFps: 60,
      // R1：live 截图可接受的**最旧帧龄**。取 1 秒 = screencastMaxFps 下限档位（1 fps）的
      // 两个周期，既不让"半秒前的帧"被当成实时态，也不至于因为一帧之差就大面积拒绝。
      liveFrameMaxAgeMs: 1e3,
      // 0.2.13：live 预览在**帧还没到**时最多等多久。250ms ≈ 60fps 下 15 帧，
      // 足够覆盖"刚 start 流、第一帧还在路上"的正常场景；等不到才按无帧拒绝。
      // 设 0 = 不等待（旧 0.2.12 行为，留给需要严格零延迟的嵌入方）。
      liveFrameWaitMs: 250,
      // 0.2.14 · Swift 清扫九道的适配（见 src/sweep.js 与 docs/SWIFT-PORT-20261213.md）。
      // 降载是**行为变更**（会少发节点），所以给维护者留一键回退：false = 逐字回到 0.2.13 的线性清洗。
      snapshotReduction: true,
      // 差分行相对**上一拍**给出；这条预算是 DSH 侧自定的工程值，**不是 Codex 的数**
      // （Codex 的行预算阈值在本盘证据里是未关账项：上游研究终稿的阈值一节 已把“600 行”这一猜测值打回）。
      differenceLineBudget: 32,
      differenceLines: true,
      // 差量闸 · 差量闸的来源：'count'（默认，既有行为）| 'byte'（渲染字节双闸）| 'shadow'（只记账）。
      // 默认必须是 count —— 换判据属行为变更，先由 shadow 采够 OP-03 的账，再由维护者择期切。
      differenceGate: "count",
      // 地板与比率帽借自**本仓逆向台账**的实测标定（protocol.js 的 internal-ledger 常数，
      // 账在本仓逆向台账 §S4·M-401；参照件侧阈值未关账，见同处的不贴 reference-calibrated 的理由）；
      // 这里给的是**可配置入口**，DSH 自己的真页分布未标定前不许写死成结论。
      differenceFloorBytes: DIFFERENCE_BYTE_GATE.floorBytes,
      differenceRatioNumerator: DIFFERENCE_BYTE_GATE.ratioNumerator,
      differenceRatioDenominator: DIFFERENCE_BYTE_GATE.ratioDenominator,
      // 差量闸 · 差分化交付（消费端只回骨架+差分行）。默认关：先量，别先改。
      deltaDelivery: false,
      // SYNC-ID-20261214 · 跨拍稳定 nodeId（画面句柄仍是 n<seq>，由 (documentKey, backendNodeId)
      // 别名表给连续性）。这是**行为变更**（号不再随插入位移），按惯例留一键回退：false = 逐字回位置号。
      stableNodeIds: true,
      cdpTimeoutMs: 1e4,
      navigationTimeoutMs: NAVIGATION_TIMEOUT_MS,
      browserProcessScope: "session",
      firewallMode: "best-effort",
      firewallManifest: "/usr/local/libexec/dsh-agent-browser/manifest.json",
      proxyIdleTimeoutMs: 3e4,
      proxyMaxConnections: 256,
      ephemeralAssets: true,
      allowObservationDuringUserControl: false,
      // origin 每动作前置·影子记账（只记账不拦截）：originShadowRecord=true 时每动作重判 origin，
      // 落在未批 origin ⇒ 只发一条结构化记账（origin/动作/批准集/wouldBlock/时刻），动作照旧放行。
      // 缺省关：不配置 = 与未贴补丁逐字节同行为；打开也**永不拦截**（纯旁路）。生产启用需维护者另行授权。
      originShadowRecord: false,
      blockPrivateNetwork: true,
      allowedPrivateOrigins: [],
      blockPopups: true,
      blockWebRtcScripts: true,
      serviceWorkerPolicy: "auto",
      subresourcePolicy: "block-sensitive",
      ...config
    };
    if (this.config.egressProxy === void 0) {
      this.config.egressProxy = this.config.browserProcessScope === "session";
    }
    if (!["shared", "session"].includes(this.config.browserProcessScope)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, "browserProcessScope must be shared or session");
    }
    if (!["required", "best-effort", "off"].includes(this.config.firewallMode)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, "firewallMode must be required, best-effort, or off");
    }
    if (this.config.firewallMode !== "off" && (typeof this.config.firewallManifest !== "string" || this.config.firewallManifest.length === 0)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, "firewallManifest must be a non-empty path when firewallMode is enabled");
    }
    if (typeof this.config.egressProxy !== "boolean") {
      fail(ERROR_CODES.INVALID_ARGUMENT, "egressProxy must be a boolean");
    }
    if (typeof this.config.blockWebRtcScripts !== "boolean") {
      fail(ERROR_CODES.INVALID_ARGUMENT, "blockWebRtcScripts must be a boolean");
    }
    if (!["auto", "block", "allow"].includes(this.config.serviceWorkerPolicy)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, "serviceWorkerPolicy must be auto, block, or allow");
    }
    if (!Number.isInteger(this.config.proxyIdleTimeoutMs) || this.config.proxyIdleTimeoutMs < 1 || this.config.proxyIdleTimeoutMs > 6e5) {
      fail(ERROR_CODES.INVALID_ARGUMENT, "proxyIdleTimeoutMs must be an integer in [1, 600000]");
    }
    if (!Number.isInteger(this.config.proxyMaxConnections) || this.config.proxyMaxConnections < 1 || this.config.proxyMaxConnections > 65536) {
      fail(ERROR_CODES.INVALID_ARGUMENT, "proxyMaxConnections must be an integer in [1, 65536]");
    }
    if (!Number.isInteger(this.config.screencastMaxFps) || this.config.screencastMaxFps < 1 || this.config.screencastMaxFps > 60) {
      fail(ERROR_CODES.INVALID_ARGUMENT, "screencastMaxFps must be an integer in [1, 60]");
    }
    if (!Number.isInteger(this.config.liveFrameMaxAgeMs) || this.config.liveFrameMaxAgeMs < 100 || this.config.liveFrameMaxAgeMs > 6e4) {
      fail(ERROR_CODES.INVALID_ARGUMENT, "liveFrameMaxAgeMs must be an integer in [100, 60000]");
    }
    if (!Number.isInteger(this.config.liveFrameWaitMs) || this.config.liveFrameWaitMs < 0 || this.config.liveFrameWaitMs > 5e3) {
      fail(ERROR_CODES.INVALID_ARGUMENT, "liveFrameWaitMs must be an integer in [0, 5000]");
    }
    if (!Number.isInteger(this.config.differenceLineBudget) || this.config.differenceLineBudget < 1 || this.config.differenceLineBudget > MAX_SNAPSHOT_NODES) {
      fail(ERROR_CODES.INVALID_ARGUMENT, `differenceLineBudget must be an integer in [1, ${MAX_SNAPSHOT_NODES}]`);
    }
    if (typeof this.config.snapshotReduction !== "boolean") {
      fail(ERROR_CODES.INVALID_ARGUMENT, "snapshotReduction must be a boolean");
    }
    if (typeof this.config.differenceLines !== "boolean") {
      fail(ERROR_CODES.INVALID_ARGUMENT, "differenceLines must be a boolean");
    }
    if (!DIFFERENCE_GATE_MODES.includes(this.config.differenceGate)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, `differenceGate must be one of ${DIFFERENCE_GATE_MODES.join(", ")}`);
    }
    if (!Number.isInteger(this.config.differenceFloorBytes) || this.config.differenceFloorBytes < 1) {
      fail(ERROR_CODES.INVALID_ARGUMENT, "differenceFloorBytes must be a positive integer");
    }
    if (!Number.isInteger(this.config.differenceRatioNumerator) || this.config.differenceRatioNumerator < 0 || !Number.isInteger(this.config.differenceRatioDenominator) || this.config.differenceRatioDenominator < 1 || this.config.differenceRatioNumerator > this.config.differenceRatioDenominator) {
      fail(ERROR_CODES.INVALID_ARGUMENT, "differenceRatio must be an integer fraction in [0, 1]");
    }
    if (typeof this.config.deltaDelivery !== "boolean") {
      fail(ERROR_CODES.INVALID_ARGUMENT, "deltaDelivery must be a boolean");
    }
    if (typeof this.config.stableNodeIds !== "boolean") {
      fail(ERROR_CODES.INVALID_ARGUMENT, "stableNodeIds must be a boolean");
    }
    if (!["block-sensitive", "same-origin", "allow"].includes(this.config.subresourcePolicy)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, "subresourcePolicy is invalid");
    }
    if (!Array.isArray(this.config.allowedPrivateOrigins)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, "allowedPrivateOrigins must be an array");
    }
    this.config.allowedPrivateOrigins = this.config.allowedPrivateOrigins.map((value) => {
      const origin = originOf(value);
      if (!origin) fail(ERROR_CODES.INVALID_ARGUMENT, "allowedPrivateOrigins entries must be HTTP(S) origins");
      return origin;
    });
    this.logger = logger;
    this.dnsLookup = dnsLookup;
    this.dnsCache = /* @__PURE__ */ new Map();
    this.injectedBrowser = browser;
    this.injectedBrowserClaimed = false;
    this.browser = browser;
    this.assetStore = assetStore;
    this.sessions = /* @__PURE__ */ new Map();
    this.sessionsByCdp = /* @__PURE__ */ new Map();
    this.sessionsByContext = /* @__PURE__ */ new Map();
    this.orphanCdpSessions = /* @__PURE__ */ new Set();
    this.notificationClients = /* @__PURE__ */ new Map();
    this.revealPending = /* @__PURE__ */ new Set();
    this.sessionPromises = /* @__PURE__ */ new Map();
    this.approvedOrigins = /* @__PURE__ */ new Map();
    this.consumedApprovalIds = /* @__PURE__ */ new Set();
    this.consumedApprovalNonces = /* @__PURE__ */ new Set();
    this.browserPromise = void 0;
    this.browserStarting = void 0;
    this.browserClosing = void 0;
    this.browserGeneration = 0;
    this.browserStartError = void 0;
    this.sessionBrowsers = /* @__PURE__ */ new Map();
    this.sessionBrowserPromises = /* @__PURE__ */ new Map();
    this.egressProxies = /* @__PURE__ */ new Set();
    this.firewallAllocator = void 0;
    this.firewallAllocatorPromise = void 0;
    this.handledProxyFailures = /* @__PURE__ */ new WeakSet();
    this.pendingTargets = /* @__PURE__ */ new Map();
    this.startingBrowsers = /* @__PURE__ */ new Set();
    this.closingBrowsers = /* @__PURE__ */ new WeakSet();
    this.browserClosePromises = /* @__PURE__ */ new Map();
    this.retainedFirewallBrowsers = /* @__PURE__ */ new Set();
    this.retainedFirewallSlots = /* @__PURE__ */ new Set();
    this.removedWebSockets = /* @__PURE__ */ new WeakSet();
    this.frameSequence = 0;
    this.disposed = false;
    this.disposePromise = void 0;
    this.assetSweeper = void 0;
    this.assertFirewallConfiguration();
  }
  assertFirewallConfiguration() {
    if (this.config.firewallMode !== "required") return;
    if (this.config.browserProcessScope !== "session") {
      fail(ERROR_CODES.INVALID_ARGUMENT, "firewallMode=required requires browserProcessScope=session");
    }
    if (this.injectedBrowser) {
      fail(ERROR_CODES.INVALID_ARGUMENT, "firewallMode=required cannot use an injected browser");
    }
  }
  async init() {
    if (this.disposed) return;
    this.assertFirewallConfiguration();
    if (this.config.egressProxy && this.config.browserProcessScope !== "session") {
      fail(ERROR_CODES.INVALID_ARGUMENT, "egressProxy requires browserProcessScope=session");
    }
    if (!this.assetStore) {
      let assetRootDir = this.config.assetRootDir;
      if (!assetRootDir && this.config.ephemeralAssets) {
        assetRootDir = await fs4.mkdtemp(path5.join(os4.tmpdir(), "dsh-agent-browser-assets-"));
        this.ownsAssetRootDir = true;
      }
      if (!assetRootDir) assetRootDir = path5.join(os4.homedir(), ".dsh", "agent-browser", "assets");
      this.assetStore = new AssetStore({ rootDir: assetRootDir, maxBytes: this.config.maxAssetBytes, ttlMs: this.config.assetTtlMs });
      await this.assetStore.init();
    }
    this.assetSweeper = setInterval(() => {
      void this.assetStore.sweep().catch((error) => this.logger.warn?.("agent-browser: asset sweep failed", error));
    }, 6e4);
    this.assetSweeper.unref?.();
  }
  assertLiveAgent(agent) {
    if (!agent || typeof agent.id !== "string") fail(ERROR_CODES.SESSION_NOT_LIVE, "A live Agent is required");
    if (this.agents?.get(agent.id) !== agent) {
      fail(ERROR_CODES.SESSION_NOT_LIVE, `Session is not a live Agent: ${agent.id}`);
    }
  }
  blockedOrigins() {
    const values = [...this.config.blockedOrigins ?? []];
    if (this.config.appOrigin) values.push(this.config.appOrigin);
    try {
      values.push(this.webServer.getOrigin());
    } catch {
    }
    return values.filter(Boolean);
  }
  firewallEnforced(session, browser = session?.browser) {
    return browser?.firewallActive === true && Boolean(browser?.firewallSlot);
  }
  serviceWorkerPolicyState(session, browser = session?.browser) {
    if (this.config.serviceWorkerPolicy === "block") return "blocked";
    if (browser?.firewallRetained === true) return "blocked";
    const firewallEnforced = this.firewallEnforced(session, browser);
    if (this.config.serviceWorkerPolicy === "auto" && !firewallEnforced) return "blocked";
    if (session?.serviceWorkerGuardSessions?.size > 0) return "script-blocked";
    if (firewallEnforced) return "firewall-enforced";
    if (!this.config.blockWebRtcScripts) return "allowed";
    return "blocked";
  }
  serviceWorkerAdmission(session, waitingForDebugger, browser = session?.browser) {
    if (this.config.serviceWorkerPolicy === "block") {
      return { allowed: false, message: "Service workers are blocked by Agent Browser policy" };
    }
    if (browser?.firewallRetained === true) {
      return { allowed: false, message: "Service workers are blocked while a firewall slot is retained" };
    }
    const firewallEnforced = this.firewallEnforced(session, browser);
    if (this.config.serviceWorkerPolicy === "auto" && !firewallEnforced) {
      return { allowed: false, message: "Service workers require an enforced firewall under auto policy" };
    }
    if (!firewallEnforced && this.config.blockWebRtcScripts && waitingForDebugger !== true) {
      return { allowed: false, message: "ServiceWorker guard could not be installed before business code resumed" };
    }
    return { allowed: true, firewallEnforced };
  }
  proxyCapabilities(browser, session) {
    const active = this.config.browserProcessScope === "session" && Boolean(browser?.egressProxy?.listening) && !this.closingBrowsers.has(browser);
    const firewallEnforced = this.firewallEnforced(session, browser);
    return {
      websocketPolicy: active ? "proxy-enforced" : "UNVER",
      webrtcPolicy: session?.webrtcGuardActive ? "script-blocked" : "UNVER",
      firewallPolicy: browser?.firewallRetained === true ? "retained" : firewallEnforced ? "enforced" : "UNVER",
      serviceWorkerPolicy: this.serviceWorkerPolicyState(session, browser)
    };
  }
  updateProxyCapabilities(session) {
    const next = { ...session.status.capabilities ?? {}, ...this.proxyCapabilities(session.browser, session) };
    if (JSON.stringify(next) === JSON.stringify(session.status.capabilities)) return;
    session.status.capabilities = next;
    this.broadcastStatus(session);
  }
  async egressPolicy(target) {
    const origins = target.origins ?? [target.origin];
    const blocked = this.blockedOrigins().map((origin) => originOf(origin)).filter(Boolean);
    if (origins.some((origin) => blocked.includes(origin))) {
      return { denial: { status: 403, message: "Blocked origin" } };
    }
    const allowedOrigins = new Set(this.config.allowedPrivateOrigins.map((value) => originOf(value)).filter(Boolean));
    const allowed = origins.some((origin) => allowedOrigins.has(origin));
    if (!allowed && isMetadataHostname(target.hostname)) {
      return { denial: { status: 403, message: "Metadata origin is blocked" } };
    }
    const dnsSignal = AbortSignal.timeout(5e3);
    if (!allowed) {
      const denial = await this.networkPolicyDenial(target.policyUrl, dnsSignal);
      if (denial) return { denial: { status: 403, message: "Blocked origin" } };
    }
    const addresses = isIP(target.hostname) ? [target.hostname] : await this.resolveHostname(target.hostname, dnsSignal);
    if (this.config.blockPrivateNetwork && !allowed && addresses.some((address) => isPrivateAddress(address))) {
      return { denial: { status: 403, message: "Private origin is blocked" } };
    }
    return { addresses };
  }
  handleEgressProxyClosed(proxy) {
    if (!proxy) return;
    this.egressProxies.delete(proxy);
    if (proxy.failed && !this.handledProxyFailures.has(proxy)) {
      this.handledProxyFailures.add(proxy);
      const affected = [...this.sessions.values()].filter((session) => session.browser?.egressProxy === proxy);
      const browsers = new Set([
        ...this.sessionBrowsers.values(),
        ...this.startingBrowsers,
        this.browserStarting,
        this.browser,
        this.injectedBrowser
      ].filter(Boolean));
      const browser = [...browsers].find((candidate) => candidate.egressProxy === proxy) ?? affected[0]?.browser;
      const error = new HostError(ERROR_CODES.BROWSER_CRASHED, "Per-Session egress proxy failed");
      if (browser) {
        this.handleCrash(error, browser);
      } else {
        for (const session of affected) {
          void this.disposeSession(session.sessionId).catch((cleanupError) => {
            this.logger.warn?.("agent-browser: failed egress proxy session cleanup failed", cleanupError);
          });
        }
        this.emit("crash", error, affected.length === 1 ? affected[0].sessionId : void 0);
      }
    }
    for (const session of this.sessions.values()) {
      if (session.browser?.egressProxy === proxy) this.updateProxyCapabilities(session);
    }
  }
  async closeEgressProxy(proxy) {
    if (!proxy) return;
    try {
      await proxy.close();
    } finally {
      this.handleEgressProxyClosed(proxy);
    }
  }
  assertAgentControl(session, { observation = false } = {}) {
    if (session.control !== "agent" && !(observation && this.config.allowObservationDuringUserControl)) {
      fail(ERROR_CODES.USER_CONTROL, "The user currently controls this page; resume the agent first");
    }
  }
  recordOriginChangeShadow(session, action) {
    if (this.config.originShadowRecord !== true) return;
    try {
      if (session.control !== "agent") return;
      const origin = session.status?.origin;
      if (!origin || origin === "about:blank" || origin === "unknown" || origin === "about:srcdoc") return;
      const approved = this.approvedOrigins.get(session.sessionId) ?? /* @__PURE__ */ new Set();
      if (approved.has(origin)) return;
      this.originShadowHits = (this.originShadowHits ?? 0) + 1;
      const record = {
        schema: "origin-shadow-record/v1",
        at: (/* @__PURE__ */ new Date()).toISOString(),
        epochMs: Date.now(),
        sessionId: session.sessionId,
        action,
        origin,
        approved: [...approved].sort(),
        wouldBlock: true,
        enforced: false
      };
      this.emit("origin-shadow-record", session.sessionId, record);
      this.logger?.warn?.("agent-browser: origin-shadow-record", record);
    } catch {
    }
  }
  bumpGeneration(session) {
    session.generation += 1;
    session.status.generation = session.generation;
  }
  setApprovedOrigins(session, origins) {
    const normalized = [...new Set(origins.map((origin) => originOf(origin)).filter(Boolean))].sort();
    this.approvedOrigins.set(session.sessionId, new Set(normalized));
    session.status.approvedOrigins = normalized;
  }
  clearApprovedOrigins(session) {
    this.setApprovedOrigins(session, []);
  }
  async releaseHeldInputs(session) {
    const commands = session.inputQueue.releaseCommands();
    if (commands.length === 0) return;
    const cdp = browserCdp(session.browser) ?? (this.config.browserProcessScope === "shared" ? browserCdp(this.browser) : void 0);
    if (!cdp) {
      session.inputQueue.clearHeld();
      return;
    }
    await session.inputQueue.run(async () => {
      for (const command of commands) {
        await cdp.send(command.method, command.params, session.cdpSessionId).catch(() => {
        });
      }
    });
  }
  async releaseSessionInputs(sessionId, signal) {
    const session = this.sessions.get(sessionId);
    if (session) await this.releaseHeldInputs(session);
    throwIfAborted(signal);
  }
  async runInputCommands(session, commands, signal) {
    const cdp = browserCdp(session.browser);
    if (!cdp) fail(ERROR_CODES.BROWSER_UNAVAILABLE, "The Session browser is unavailable");
    return session.inputQueue.run(async () => {
      for (const command of commands) {
        throwIfAborted(signal);
        await cdp.send(command.method, command.params, session.cdpSessionId, signal);
        session.inputQueue.track(command);
      }
    });
  }
  async switchToUser(session, reason = "user_requested") {
    if (session.control !== "user") {
      await this.releaseHeldInputs(session);
      session.control = "user";
      session.status.control = "user";
      this.bumpGeneration(session);
      this.invalidateSnapshot(session);
      this.clearApprovedOrigins(session);
      this.emit("control", session.sessionId, session.control, reason);
    }
  }
  async resumeAgentControl(session) {
    if (session.control === "agent") return publicStatus(session.status);
    await this.releaseHeldInputs(session);
    session.control = "agent";
    session.status.control = "agent";
    this.bumpGeneration(session);
    this.invalidateSnapshot(session);
    this.clearApprovedOrigins(session);
    this.emit("control", session.sessionId, session.control, "resumeAgent");
    return publicStatus(session.status);
  }
  async requestUserTakeover(agent, args = {}, signal) {
    throwIfAborted(signal);
    this.assertLiveAgent(agent);
    const reason = args.reason ?? "user_requested";
    if (!["authentication", "captcha", "user_requested", "other"].includes(reason)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, "Invalid takeover reason");
    }
    const session = await this.ensureSession(agent, signal);
    await this.switchToUser(session, reason);
    return { ok: true, control: "user", revision: session.revision, fence: session.fence };
  }
  async resumeAgent(agent, signal) {
    throwIfAborted(signal);
    const session = await this.ensureSession(agent, signal);
    return this.resumeAgentControl(session);
  }
  async loadFirewallAllocator() {
    if (this.firewallAllocator) return this.firewallAllocator;
    if (!this.firewallAllocatorPromise) {
      this.firewallAllocatorPromise = (async () => {
        const {
          cleanupStaleFirewallReclaimGuards: cleanupStaleFirewallReclaimGuards2,
          FirewallSlotAllocator: FirewallSlotAllocator2,
          loadFirewallManifest: loadFirewallManifest2,
          validateFirewallManifest: validateFirewallManifest2
        } = await Promise.resolve().then(() => (init_firewall_slots(), firewall_slots_exports));
        const manifest = await loadFirewallManifest2(this.config.firewallManifest);
        const hostGids = /* @__PURE__ */ new Set([process.getgid(), process.getegid()]);
        const installationAllocator = new FirewallSlotAllocator2(manifest, { hostGids });
        await installationAllocator.verifyInstallation();
        try {
          await cleanupStaleFirewallReclaimGuards2({ manifest });
        } catch (error) {
          if (this.config.firewallMode === "required") {
            throw new HostError(ERROR_CODES.FIREWALL_UNAVAILABLE, "Could not clean stale firewall reclaim guards", { cause: error });
          }
          this.logger.warn?.("agent-browser: stale firewall reclaim guard cleanup failed; continuing best-effort", error);
        }
        try {
          const { stdout } = await execFileAsync3(manifest.gidcheck, ["--self", "--json"], { timeout: 5e3, maxBuffer: 64 * 1024 });
          const identity = JSON.parse(stdout);
          if (identity.ok !== true) throw new Error("gidcheck --self did not report a valid identity");
          for (const [canonical, native] of [["realGid", "rgid"], ["effectiveGid", "egid"], ["savedGid", "svgid"]]) {
            const value = identity[canonical] ?? identity[native];
            if (!Number.isInteger(value)) throw new Error(`gidcheck --self missing ${canonical}`);
            hostGids.add(value);
          }
        } catch (error) {
          if (this.config.firewallMode === "required") {
            throw new HostError(ERROR_CODES.FIREWALL_UNAVAILABLE, "Could not read Host real/effective/saved gid", { cause: error });
          }
          this.logger.warn?.("agent-browser: saved gid probe unavailable; using real/effective gid only", error);
        }
        validateFirewallManifest2(manifest, hostGids);
        const allocator = new FirewallSlotAllocator2(manifest, { hostGids });
        this.firewallManifest = manifest;
        this.firewallAllocator = allocator;
        return allocator;
      })().catch((error) => {
        this.firewallAllocatorPromise = void 0;
        throw error;
      });
    }
    return this.firewallAllocatorPromise;
  }
  async acquireFirewallSlot(agent) {
    if (this.config.firewallMode === "off") return void 0;
    try {
      const allocator = await this.loadFirewallAllocator();
      const slot = await allocator.acquire(agent.id);
      return slot;
    } catch (error) {
      if (this.config.firewallMode === "best-effort") {
        this.logger.warn?.("agent-browser: firewall unavailable; continuing without enforcement", error);
        return void 0;
      }
      throw new HostError(ERROR_CODES.FIREWALL_UNAVAILABLE, "Required process firewall could not acquire a verified slot", { cause: error });
    }
  }
  async preflightFirewallSlot(slot) {
    if (!slot) return;
    const allocator = await this.loadFirewallAllocator();
    await allocator.verifySlot(slot);
    await this.runFirewallTool("fwctl", ["check-slot", slot.id], { sudo: true });
  }
  async runFirewallTool(tool, args, { sudo = false } = {}) {
    await this.loadFirewallAllocator();
    const toolPath = tool === "gidcheck" ? this.firewallManifest?.gidcheck : this.firewallManifest?.fwctl;
    if (typeof toolPath !== "string" || !path5.isAbsolute(toolPath)) {
      throw new HostError(ERROR_CODES.FIREWALL_UNAVAILABLE, `Firewall manifest has no absolute ${tool} path`);
    }
    const command = sudo ? "/usr/bin/sudo" : toolPath;
    const commandArgs = sudo ? ["-n", toolPath, ...args] : args;
    return execFileAsync3(command, commandArgs, { timeout: 1e4, maxBuffer: 1024 * 1024 });
  }
  async verifyFirewallSlot(slot, browser) {
    if (!slot) return;
    const allocator = await this.loadFirewallAllocator();
    await allocator.verifySlot(slot);
    const chromiumPid = browser.launch?.ready?.chromiumPid;
    if (!Number.isInteger(chromiumPid) || chromiumPid <= 0) {
      throw new HostError(ERROR_CODES.FIREWALL_UNAVAILABLE, "Chromium PID is unavailable for firewall verification");
    }
    const gidcheck = await this.runFirewallTool("gidcheck", ["--root-pid", String(chromiumPid), "--expected-gid", String(slot.gid), "--json"], {});
    assertProcessTreeGidReport(gidcheck, chromiumPid, slot.gid);
    await this.runFirewallTool("fwctl", ["check-slot", slot.id], { sudo: true });
    browser.firewallSlot = slot;
    browser.firewallActive = true;
    browser.firewallPolicy = "enforced";
  }
  async releaseFirewallSlot(slot) {
    if (!slot) return false;
    const allocator = await this.loadFirewallAllocator();
    const released = await allocator.release(slot);
    if (released !== true) {
      throw new HostError(ERROR_CODES.FIREWALL_UNAVAILABLE, "Firewall allocator did not release the slot", { slotId: slot.id });
    }
    this.retainedFirewallSlots.delete(slot);
    return true;
  }
  markBrowserFirewallRetained(browser, error) {
    browser.firewallRetained = true;
    browser.firewallPolicy = "retained";
    this.retainedFirewallBrowsers.add(browser);
    this.logger.warn?.("agent-browser: retaining firewall slot after release verification failed", error);
  }
  releaseBrowserFirewall(browser) {
    if (!browser?.firewallSlot) {
      this.retainedFirewallBrowsers.delete(browser);
      return Promise.resolve(true);
    }
    if (browser.firewallReleasePromise) return browser.firewallReleasePromise;
    const slot = browser.firewallSlot;
    const release = (async () => {
      try {
        const gidcheck = await this.runFirewallTool("gidcheck", ["--gid", String(slot.gid), "--json"], {});
        assertClearGidReport(gidcheck, slot.gid);
      } catch (error) {
        this.markBrowserFirewallRetained(browser, error);
        return false;
      }
      try {
        await this.releaseFirewallSlot(slot);
      } catch (error) {
        this.markBrowserFirewallRetained(browser, error);
        return false;
      }
      browser.firewallSlot = void 0;
      browser.firewallActive = false;
      browser.firewallRetained = false;
      browser.firewallPolicy = "UNVER";
      this.retainedFirewallBrowsers.delete(browser);
      return true;
    })();
    browser.firewallReleasePromise = release;
    const cleanup = () => {
      if (browser.firewallReleasePromise === release) browser.firewallReleasePromise = void 0;
    };
    release.then(cleanup, cleanup);
    return release;
  }
  closeBrowser(browser) {
    if (!browser) return Promise.resolve();
    const existing = this.browserClosePromises.get(browser);
    if (existing) return existing;
    this.closingBrowsers.add(browser);
    const closing = (async () => {
      try {
        await browser.close?.();
      } catch (error) {
        this.logger.warn?.("agent-browser: browser close failed", error);
      }
      try {
        await this.releaseBrowserFirewall(browser);
      } catch (error) {
        this.logger.warn?.("agent-browser: firewall cleanup after browser close failed", error);
      }
    })();
    this.browserClosePromises.set(browser, closing);
    const cleanup = () => {
      if (this.browserClosePromises.get(browser) === closing) this.browserClosePromises.delete(browser);
    };
    closing.then(cleanup, cleanup);
    return closing;
  }
  createBrowser(agent, { proxyServer, firewallSlot } = {}) {
    const sessionScoped = this.config.browserProcessScope === "session" && agent;
    const profileDir = sessionScoped ? this.config.ephemeralProfile ? void 0 : path5.join(this.config.profileDir ?? path5.join(os4.homedir(), ".dsh", "agent-browser", "profiles"), createHash4("sha256").update(agent.id).digest("hex")) : this.config.profileDir;
    const browser = new ChromiumProcess({
      executablePath: this.config.executablePath,
      profileDir,
      ephemeralProfile: this.config.ephemeralProfile,
      helperAppPath: this.config.helperAppPath,
      runtimeRoot: this.config.runtimeRoot,
      launchTimeoutMs: this.config.launchTimeoutMs,
      handshakeTimeoutMs: this.config.handshakeTimeoutMs,
      cdpTimeoutMs: this.config.cdpTimeoutMs,
      proxyServer,
      launcherPath: firewallSlot?.launcher,
      onEvent: (message) => this.handleCdpEvent(message, browser),
      onCrash: (error) => this.handleCrash(error, browser)
    });
    return browser;
  }
  async enableRequestPolicy(cdp, sessionId, signal) {
    await cdp.send("Fetch.enable", {
      patterns: [
        { urlPattern: "*", requestStage: "Request" },
        { urlPattern: "*", requestStage: "Response" }
      ]
    }, sessionId, signal);
  }
  async enablePageSafetyPolicy(cdp, sessionId, targetType, signal) {
    if (targetType !== "page") return;
    await Promise.all([
      cdp.send("Page.setDownloadBehavior", { behavior: "deny" }, sessionId, signal),
      cdp.send("Page.setInterceptFileChooserDialog", { enabled: true }, sessionId, signal)
    ]);
  }
  async enableWebRtcGuard(cdp, sessionId, targetType, signal, session) {
    if (!this.config.blockWebRtcScripts) {
      if (session && targetType === "page" && session.webrtcGuardActive) {
        session.webrtcGuardActive = false;
        this.updateProxyCapabilities(session);
      }
      return false;
    }
    const active = await installWebRtcGuard(cdp, sessionId, targetType, signal);
    if (session && targetType === "page" && active) {
      session.webrtcGuardActive = true;
      this.updateProxyCapabilities(session);
    }
    return active;
  }
  async installServiceWorkerGuard(cdp, sessionId, session, signal) {
    if (!this.config.blockWebRtcScripts) return false;
    try {
      return await this.enableWebRtcGuard(cdp, sessionId, "service_worker", signal, session);
    } catch (error) {
      if (!this.firewallEnforced(session)) throw error;
      this.logger.warn?.("agent-browser: ServiceWorker guard unavailable; enforced firewall remains in force", error);
      return false;
    }
  }
  isKnownBrowser(browser) {
    if (!browser || this.closingBrowsers.has(browser)) return false;
    if (browser === this.browser || browser === this.browserStarting || this.startingBrowsers.has(browser)) return true;
    if ([...this.sessionBrowsers.values()].includes(browser)) return true;
    return [...this.sessions.values()].some((session) => session.browser === browser);
  }
  async ensureSessionBrowser(agent, signal) {
    throwIfAborted(signal);
    const existing = this.sessionBrowsers.get(agent.id);
    if (existing) return existing;
    const pending = this.sessionBrowserPromises.get(agent.id);
    if (pending) return pending;
    if (this.injectedBrowser && !this.injectedBrowserClaimed) {
      this.injectedBrowserClaimed = true;
      this.browser = this.injectedBrowser;
      this.sessionBrowsers.set(agent.id, this.injectedBrowser);
      return this.injectedBrowser;
    }
    let proxy;
    let browser;
    let firewallSlot;
    const promise = (async () => {
      try {
        firewallSlot = this.config.firewallMode === "off" ? void 0 : await this.acquireFirewallSlot(agent);
        if (firewallSlot) {
          try {
            await this.preflightFirewallSlot(firewallSlot);
          } catch (error) {
            let releaseError;
            try {
              await this.releaseFirewallSlot(firewallSlot);
            } catch (cleanupError) {
              releaseError = cleanupError;
              this.retainedFirewallSlots.add(firewallSlot);
            }
            firewallSlot = void 0;
            if (this.config.firewallMode === "required") {
              throw new HostError(ERROR_CODES.FIREWALL_UNAVAILABLE, "Required process firewall failed pre-launch verification", {
                cause: error,
                releaseError
              });
            }
            this.logger.warn?.("agent-browser: firewall preflight failed; continuing without enforcement", error);
          }
        }
        if (this.config.egressProxy) {
          proxy = new EgressProxy({
            allowedPrivateOrigins: this.config.allowedPrivateOrigins,
            blockedOrigins: () => this.blockedOrigins(),
            blockPrivateNetwork: this.config.blockPrivateNetwork,
            dnsLookup: this.dnsLookup,
            resolveTarget: (target) => this.egressPolicy(target),
            onClose: () => this.handleEgressProxyClosed(proxy),
            idleTimeoutMs: this.config.proxyIdleTimeoutMs,
            maxConnections: this.config.proxyMaxConnections,
            ...firewallSlot ? { port: firewallSlot.proxyPort } : {},
            logger: this.logger
          });
          await proxy.start();
          if (proxy.failed || !proxy.listening) fail(ERROR_CODES.BROWSER_CRASHED, "Per-Session egress proxy failed during startup");
          if (firewallSlot && proxy.port !== firewallSlot.proxyPort) {
            fail(ERROR_CODES.FIREWALL_UNAVAILABLE, "Egress proxy did not bind the firewall slot port");
          }
          this.egressProxies.add(proxy);
        }
        throwIfAborted(signal);
        if (this.disposed) fail(ERROR_CODES.BROWSER_UNAVAILABLE, "Host was disposed while the egress proxy was starting");
        this.assertLiveAgent(agent);
        browser = this.createBrowser(agent, { proxyServer: proxy?.proxyServer, firewallSlot });
        if (firewallSlot) browser.firewallSlot = firewallSlot;
        else if (this.config.firewallMode !== "off") {
          browser.firewallActive = false;
          browser.firewallPolicy = "UNVER";
        }
        if (proxy) browser.egressProxy = proxy;
        this.startingBrowsers.add(browser);
        await browser.start();
        if (proxy?.failed) fail(ERROR_CODES.BROWSER_CRASHED, "Per-Session egress proxy failed during Chromium startup");
        if (firewallSlot) {
          try {
            await this.verifyFirewallSlot(firewallSlot, browser);
          } catch (error) {
            browser.firewallActive = false;
            browser.firewallPolicy = "UNVER";
            browser.firewallSlot = firewallSlot;
            if (this.config.firewallMode === "required") {
              throw new HostError(ERROR_CODES.FIREWALL_UNAVAILABLE, "Required process firewall failed post-launch verification", { cause: error });
            }
            this.logger.warn?.("agent-browser: firewall verification failed; continuing without enforcement", error);
          }
        }
        throwIfAborted(signal);
        if (this.disposed) fail(ERROR_CODES.BROWSER_UNAVAILABLE, "Host was disposed while Chromium was starting");
        this.assertLiveAgent(agent);
        this.sessionBrowsers.set(agent.id, browser);
        this.browser = browser;
        return browser;
      } catch (error) {
        this.sessionBrowsers.delete(agent.id);
        const closing = browser ? this.closeBrowser(browser) : void 0;
        await this.closeEgressProxy(proxy).catch(() => {
        });
        await closing?.catch(() => {
        });
        if (!browser && firewallSlot) {
          try {
            await this.releaseFirewallSlot(firewallSlot);
          } catch (releaseError) {
            this.retainedFirewallSlots.add(firewallSlot);
            this.logger.warn?.("agent-browser: retaining firewall slot after startup cleanup failed", releaseError);
          }
        }
        throw error;
      } finally {
        if (browser) this.startingBrowsers.delete(browser);
      }
    })();
    this.sessionBrowserPromises.set(agent.id, promise);
    try {
      return await promise;
    } finally {
      if (this.sessionBrowserPromises.get(agent.id) === promise) this.sessionBrowserPromises.delete(agent.id);
    }
  }
  async ensureBrowser(agent, signal) {
    throwIfAborted(signal);
    if (this.config.browserProcessScope === "session") return this.ensureSessionBrowser(agent, signal);
    if (this.config.egressProxy) fail(ERROR_CODES.INVALID_ARGUMENT, "egressProxy requires browserProcessScope=session");
    if (this.disposed) fail(ERROR_CODES.BROWSER_UNAVAILABLE, "Host is disposed");
    if (this.browserClosing) await this.browserClosing;
    if (this.browser) return this.browser;
    if (this.browserPromise) return this.browserPromise;
    const generation = ++this.browserGeneration;
    this.browserStartError = void 0;
    const browser = this.createBrowser();
    this.browserStarting = browser;
    const promise = (async () => {
      try {
        await browser.start();
        throwIfAborted(signal);
        if (this.disposed) fail(ERROR_CODES.BROWSER_UNAVAILABLE, "Host was disposed while Chromium was starting");
        if (generation !== this.browserGeneration || this.browserStartError) {
          throw this.browserStartError ?? new HostError(ERROR_CODES.BROWSER_CRASHED, "Chromium crashed while starting");
        }
        this.browser = browser;
        this.browserStarting = void 0;
        return browser;
      } catch (error) {
        if (this.browser === browser) this.browser = void 0;
        if (this.browserStarting === browser) this.browserStarting = void 0;
        await this.closeBrowser(browser);
        throw error;
      }
    })();
    this.browserPromise = promise;
    try {
      return await promise;
    } finally {
      if (this.browserPromise === promise) this.browserPromise = void 0;
    }
  }
  async createSession(agent, signal) {
    throwIfAborted(signal);
    this.assertLiveAgent(agent);
    const existing = this.sessions.get(agent.id);
    if (existing) return existing;
    const pending = this.sessionPromises.get(agent.id);
    if (pending) {
      if (pending.agent !== agent) fail(ERROR_CODES.SESSION_NOT_LIVE, "A replacement Agent is already opening this Session");
      return pending.promise;
    }
    const promise = this.createSessionOnce(agent, signal);
    const entry = { agent, promise };
    this.sessionPromises.set(agent.id, entry);
    try {
      return await promise;
    } finally {
      if (this.sessionPromises.get(agent.id) === entry) this.sessionPromises.delete(agent.id);
    }
  }
  async createSessionOnce(agent, signal) {
    throwIfAborted(signal);
    this.assertLiveAgent(agent);
    const browser = await this.ensureBrowser(agent, signal);
    this.assertLiveAgent(agent);
    const cdp = browserCdp(browser);
    let browserContextId;
    let targetId;
    let cdpSessionId;
    let session;
    try {
      const context = await cdp.send("Target.createBrowserContext", { disposeOnDetach: true }, void 0, signal);
      browserContextId = context?.browserContextId;
      const target = await cdp.send("Target.createTarget", {
        url: "about:blank",
        background: true,
        ...browserContextId ? { browserContextId } : {}
      }, void 0, signal);
      targetId = target.targetId;
      this.pendingTargets.set(targetId, { agent, browser, browserContextId });
      const attached = await cdp.send("Target.attachToTarget", { targetId, flatten: true }, void 0, signal);
      cdpSessionId = attached.sessionId;
      session = {
        sessionId: agent.id,
        browser,
        targetId,
        cdpSessionId,
        browserContextId,
        childCdpSessions: /* @__PURE__ */ new Set(),
        childTargetTypes: /* @__PURE__ */ new Map(),
        frameOrigins: /* @__PURE__ */ new Map(),
        status: {
          ...emptyStatus(agent.id),
          fence: 1,
          revision: 1,
          generation: 1,
          targetId,
          capabilities: { ...DEFAULT_CAPABILITIES, crashScope: this.config.browserProcessScope, ...this.proxyCapabilities(browser, session) }
        },
        revision: 1,
        fence: 1,
        generation: 1,
        control: "agent",
        ready: false,
        screencastActive: false,
        webrtcGuardActive: false,
        serviceWorkerGuardSessions: /* @__PURE__ */ new Set(),
        snapshot: void 0,
        snapshotCounter: 0,
        // ⚑ 稳定 nodeId 的文档作用域（SYNC-ID-20261214）：mainLoaderId 随每次装载而变，
        //   与 mainFrameId 拼成 documentKey ⇒ reload/换页 ⇒ 号表换命名空间（实测：同 target 内号不复用，
        //   但 renderer 换代时生成器可能重启 ⇒ 只有按文档隔离才堵死"同号不同元素"）。
        mainLoaderId: void 0,
        snapshotIdentity: void 0,
        // 差分行基线（上一拍的稳定身份 + 渲染行）。每次 invalidateSnapshot / 新会话都必须清空，
        // 否则会拿旧页当基线（见 invalidateSnapshot 的注释）。
        snapshotRender: void 0,
        inputQueue: new InputQueue(),
        clients: /* @__PURE__ */ new Set(),
        waiters: [],
        pausedRequests: /* @__PURE__ */ new Map(),
        closing: void 0
      };
      this.sessions.set(agent.id, session);
      this.sessionsByCdp.set(cdpSessionId, session);
      this.pendingTargets.delete(targetId);
      this.orphanCdpSessions.delete(cdpSessionId);
      if (browserContextId) this.sessionsByContext.set(browserContextId, session);
      if (this.config.blockWebRtcScripts && !browser.sharedWorkerAutoAttach) {
        await cdp.send("Target.setAutoAttach", {
          autoAttach: true,
          waitForDebuggerOnStart: true,
          flatten: true,
          filter: [{ type: "shared_worker", exclude: false }]
        }, void 0, signal);
        browser.sharedWorkerAutoAttach = true;
      }
      await Promise.all([
        cdp.send("Page.enable", {}, cdpSessionId, signal),
        cdp.send("Page.bringToFront", {}, cdpSessionId, signal),
        cdp.send("Runtime.enable", {}, cdpSessionId, signal),
        cdp.send("DOM.enable", {}, cdpSessionId, signal),
        cdp.send("Accessibility.enable", {}, cdpSessionId, signal),
        this.enableRequestPolicy(cdp, cdpSessionId, signal),
        this.enablePageSafetyPolicy(cdp, cdpSessionId, "page", signal),
        this.enableWebRtcGuard(cdp, cdpSessionId, "page", signal, session),
        cdp.send("Target.setAutoAttach", {
          autoAttach: true,
          waitForDebuggerOnStart: true,
          flatten: true,
          filter: TARGET_FILTER
        }, cdpSessionId, signal)
      ]);
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: this.config.width,
        height: this.config.height,
        deviceScaleFactor: this.config.deviceScaleFactor,
        mobile: false
      }, cdpSessionId, signal);
      await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }, cdpSessionId, signal);
      await this.refreshStatus(session, signal);
      await this.ensureScreencast(session, signal);
      if (!this.isKnownBrowser(browser) || this.sessions.get(agent.id) !== session) {
        fail(ERROR_CODES.BROWSER_CRASHED, "Chromium crashed while the Session was opening");
      }
      this.assertLiveAgent(agent);
      this.updateProxyCapabilities(session);
      return session;
    } catch (error) {
      if (targetId) this.pendingTargets.delete(targetId);
      if (session && this.sessions.get(agent.id) === session) this.sessions.delete(agent.id);
      if (cdpSessionId && this.sessionsByCdp.get(cdpSessionId) === session) this.sessionsByCdp.delete(cdpSessionId);
      if (browserContextId && this.sessionsByContext.get(browserContextId) === session) this.sessionsByContext.delete(browserContextId);
      if (targetId) await cdp.send("Target.closeTarget", { targetId }).catch(() => {
      });
      if (browserContextId) await cdp.send("Target.disposeBrowserContext", { browserContextId }).catch(() => {
      });
      if (this.config.browserProcessScope === "session" && browser !== this.injectedBrowser) {
        this.sessionBrowsers.delete(agent.id);
        await this.closeEgressProxy(browser.egressProxy).catch(() => {
        });
        await this.closeBrowser(browser);
      }
      throw error;
    }
  }
  /**
   * 0.2.13 · live 帧的**可用性**（供 status 汇报，让模型在调用前就知道能不能要实时帧）。
   *
   * 为什么要有这个：livePreview 一旦对模型开放，最常见的失败不是"抛错"，而是
   * **模型不知道该不该要**——没有帧（侧栏没开、客户端没订阅帧、刚停流）时它只能盲试。
   * 盲试的代价是每次都要付一次失败往返。所以把"此刻有没有新鲜实时帧"变成 status 的一个词。
   *
   * ⚑ 本方法**只报告不驱动**：不主动 startScreencast、不改变任何状态。
   *   驱动流会让"看一眼 status"产生副作用（帧流被打开），那是把观察变成动作。
   */
  liveFrameState(session) {
    if (!session) return { available: false, reason: "no-session", frameAgeMs: null };
    const live = session.latestScreencastFrame;
    const maxAgeMs = this.config.liveFrameMaxAgeMs;
    if (!live || typeof live.data !== "string" || live.data.length === 0) {
      return { available: false, reason: "no-frame", frameAgeMs: null };
    }
    const age = Date.now() - live.at;
    if (live.generation !== session.generation) return { available: false, reason: "generation-stale", frameAgeMs: age };
    if (age > maxAgeMs) return { available: false, reason: "frame-too-old", frameAgeMs: age };
    return { available: true, reason: "ok", frameAgeMs: age };
  }
  async status(agent, signal, options) {
    const normalized = observationArgs(signal, options);
    throwIfAborted(normalized.signal);
    this.assertLiveAgent(agent);
    const session = this.sessions.get(agent.id);
    if (session) this.updateProxyCapabilities(session);
    if (!session) return emptyStatus(agent.id);
    const status = publicStatus(session.status, normalized.options);
    status.capabilities = { ...status.capabilities, livePreview: this.liveFrameState(session) };
    return status;
  }
  async ensureSession(agent, signal) {
    throwIfAborted(signal);
    this.assertLiveAgent(agent);
    const session = this.sessions.get(agent.id) ?? await this.createSession(agent, signal);
    try {
      this.assertLiveAgent(agent);
    } catch (error) {
      if (this.sessions.get(agent.id) === session) await this.disposeSession(agent.id).catch(() => {
      });
      throw error;
    }
    return session;
  }
  async open(agent, args = {}, signal) {
    const session = await this.ensureSession(agent, signal);
    this.assertAgentControl(session);
    if (args.url !== void 0) {
      return this.navigate(agent, {
        url: args.url,
        expectedOrigin: args.expectedOrigin ?? originOf(args.url),
        approval: args.approval,
        includeUrlDetails: args.includeUrlDetails
      }, signal);
    }
    return publicStatus(session.status, { includeUrlDetails: args.includeUrlDetails === true });
  }
  async reveal(agent, signal) {
    throwIfAborted(signal);
    this.assertLiveAgent(agent);
    const sessionId = agent.id;
    const message = JSON.stringify(revealMessage(sessionId));
    let delivered = false;
    for (const client of this.notificationClients.get(sessionId) ?? []) {
      if (!client.closed && !client.socket?.destroyed && client.sendText(message)) delivered = true;
    }
    const session = this.sessions.get(sessionId);
    if (session) {
      for (const client of session.clients) {
        if (!client.closed && !client.socket?.destroyed && client.sendText(message)) delivered = true;
      }
    }
    if (delivered) this.revealPending.delete(sessionId);
    else this.revealPending.add(sessionId);
    this.emit("reveal", sessionId);
  }
  async navigate(agent, args, signal) {
    throwIfAborted(signal);
    this.assertLiveAgent(agent);
    if (!args || typeof args.url !== "string") fail(ERROR_CODES.INVALID_ARGUMENT, "navigate requires url");
    const session = await this.ensureSession(agent, signal);
    this.assertAgentControl(session);
    return this.navigateSession(session, agent, args, "agent", signal);
  }
  async navigateUser(agent, url, signal) {
    throwIfAborted(signal);
    this.assertLiveAgent(agent);
    const session = await this.ensureSession(agent, signal);
    this.bumpGeneration(session);
    this.clearApprovedOrigins(session);
    return this.navigateSession(session, agent, { url }, "user", signal);
  }
  beginNavigation(session, source) {
    const epoch = (session.navigationEpoch ?? 0) + 1;
    session.navigationEpoch = epoch;
    session.navigationDenial = void 0;
    session.activeNavigation = { source, epoch };
    return epoch;
  }
  assertNavigationAllowed(session, epoch) {
    const denial = session.navigationDenial;
    if (denial && denial.epoch === epoch) {
      fail(denial.code, denial.message, { origin: denial.origin });
    }
  }
  endNavigation(session, epoch) {
    if (session.activeNavigation?.epoch === epoch) session.activeNavigation = void 0;
  }
  emitNavigation(session, source, url = session.status.url, origin = originOf(url)) {
    const key = JSON.stringify([session.revision, session.generation, source, url, origin]);
    if (session.lastNavigationEvent === key) return;
    session.lastNavigationEvent = key;
    this.emit("navigation", session.sessionId, source, url, origin);
  }
  async navigateSession(session, agent, args, source, signal) {
    const { url, origin } = validateNavigationUrl(args.url, this.blockedOrigins(), {
      blockPrivateNetwork: this.config.blockPrivateNetwork,
      allowedPrivateOrigins: this.config.allowedPrivateOrigins
    });
    const networkDenial = await this.networkPolicyDenial(url, signal);
    if (networkDenial) fail(networkDenial.code, networkDenial.message, { origin: networkDenial.origin });
    if (source === "agent") {
      if (args.expectedOrigin !== origin) {
        fail(ERROR_CODES.APPROVAL_MISMATCH, "expectedOrigin does not match the navigation URL");
      }
      this.authorizeAgentOrigin(session, agent, origin, args.approval);
    } else {
      this.setApprovedOrigins(session, [origin]);
    }
    const epoch = this.beginNavigation(session, source);
    try {
      throwIfAborted(signal);
      this.invalidateSnapshot(session);
      session.status.ready = false;
      const cdp = browserCdp(session.browser);
      const loaded = this.waitForEvent(session, "Page.loadEventFired", this.config.navigationTimeoutMs, signal);
      loaded.catch(() => {
      });
      const result = await cdp.send("Page.navigate", { url }, session.cdpSessionId, signal);
      this.assertNavigationAllowed(session, epoch);
      if (result?.errorText) fail(ERROR_CODES.CDP_ERROR, "Navigation failed", { errorText: result.errorText });
      await loaded;
      throwIfAborted(signal);
      this.assertNavigationAllowed(session, epoch);
      await cdp.send("Page.bringToFront", {}, session.cdpSessionId, signal).catch(() => {
      });
      throwIfAborted(signal);
      await this.stopScreencast(session, signal);
      throwIfAborted(signal);
      await this.ensureScreencast(session, signal, { keyframe: true });
      throwIfAborted(signal);
      await this.refreshStatus(session, signal);
      if (source === "user") this.setApprovedOrigins(session, [session.status.origin]);
      this.emitNavigation(session, source, session.status.url, session.status.origin);
      return publicStatus(session.status, { includeUrlDetails: args.includeUrlDetails === true });
    } finally {
      this.settleWaiters(session, "Page.loadEventFired", { epoch });
      this.endNavigation(session, epoch);
    }
  }
  approvalPolicy(agent) {
    if (!this.approval) return void 0;
    try {
      return this.approval.overrideOf?.(agent?.session) ?? this.approval.config?.policy;
    } catch {
      return void 0;
    }
  }
  authorizeAgentOrigin(session, agent, origin, token) {
    const approved = this.approvedOrigins.get(session.sessionId) ?? /* @__PURE__ */ new Set();
    this.approvedOrigins.set(session.sessionId, approved);
    if (token === void 0 || token === null) {
      this.setApprovedOrigins(session, [...approved]);
      if (approved.has(origin)) return;
      if (this.approvalPolicy(agent) === "never") {
        approved.add(origin);
        this.setApprovedOrigins(session, [...approved]);
        return;
      }
      fail(ERROR_CODES.APPROVAL_REQUIRED, `Approval is required for origin: ${origin}`);
    }
    const checked = validateApprovalToken(token, { sessionId: session.sessionId, origin });
    if (checked.expiresAt <= Date.now()) fail(ERROR_CODES.APPROVAL_EXPIRED, "Approval token has expired");
    if (this.consumedApprovalIds.has(checked.approvalRequestId) || this.consumedApprovalNonces.has(checked.nonce)) {
      fail(ERROR_CODES.APPROVAL_REPLAYED, "Approval token has already been consumed");
    }
    this.consumedApprovalIds.add(checked.approvalRequestId);
    this.consumedApprovalNonces.add(checked.nonce);
    approved.add(origin);
    this.setApprovedOrigins(session, [...approved]);
  }
  async reload(agent, signal) {
    const session = await this.ensureSession(agent, signal);
    this.assertAgentControl(session);
    return this.reloadSession(session, signal, "agent");
  }
  async reloadUser(agent, signal) {
    const session = await this.ensureSession(agent, signal);
    this.bumpGeneration(session);
    this.clearApprovedOrigins(session);
    return this.reloadSession(session, signal, "user");
  }
  async reloadSession(session, signal, source = "agent") {
    const epoch = this.beginNavigation(session, source);
    try {
      throwIfAborted(signal);
      this.invalidateSnapshot(session);
      session.status.ready = false;
      const cdp = browserCdp(session.browser);
      const loaded = this.waitForEvent(session, "Page.loadEventFired", this.config.navigationTimeoutMs, signal);
      loaded.catch(() => {
      });
      await cdp.send("Page.reload", { ignoreCache: false }, session.cdpSessionId, signal);
      await loaded;
      throwIfAborted(signal);
      this.assertNavigationAllowed(session, epoch);
      await this.refreshStatus(session, signal);
      if (source === "user") this.setApprovedOrigins(session, [session.status.origin]);
      this.emitNavigation(session, source, session.status.url, session.status.origin);
      return publicStatus(session.status);
    } finally {
      this.settleWaiters(session, "Page.loadEventFired", { epoch });
      this.endNavigation(session, epoch);
    }
  }
  async history(agent, direction, signal) {
    const session = await this.ensureSession(agent, signal);
    this.assertAgentControl(session);
    return this.historySession(session, direction, signal, "agent");
  }
  async historyUser(agent, direction, signal) {
    const session = await this.ensureSession(agent, signal);
    this.bumpGeneration(session);
    this.clearApprovedOrigins(session);
    return this.historySession(session, direction, signal, "user");
  }
  async historySession(session, direction, signal, source = "agent") {
    if (!["back", "forward"].includes(direction)) fail(ERROR_CODES.INVALID_ARGUMENT, "direction must be back or forward");
    const cdp = browserCdp(session.browser);
    const history = await cdp.send("Page.getNavigationHistory", {}, session.cdpSessionId, signal);
    const index = history.currentIndex + (direction === "back" ? -1 : 1);
    if (index < 0 || index >= history.entries.length) return publicStatus(session.status);
    const epoch = this.beginNavigation(session, source);
    try {
      throwIfAborted(signal);
      this.invalidateSnapshot(session);
      session.status.ready = false;
      const loaded = this.waitForEvent(session, "Page.loadEventFired", this.config.navigationTimeoutMs, signal);
      loaded.catch(() => {
      });
      await cdp.send("Page.navigateToHistoryEntry", { entryId: history.entries[index].id }, session.cdpSessionId, signal);
      await loaded;
      throwIfAborted(signal);
      this.assertNavigationAllowed(session, epoch);
      await this.refreshStatus(session, signal);
      if (source === "user") this.setApprovedOrigins(session, [session.status.origin]);
      this.emitNavigation(session, source, session.status.url, session.status.origin);
      return publicStatus(session.status);
    } finally {
      this.settleWaiters(session, "Page.loadEventFired", { epoch });
      this.endNavigation(session, epoch);
    }
  }
  async snapshot(agent, signal, options) {
    const normalized = observationArgs(signal, options);
    throwIfAborted(normalized.signal);
    this.assertLiveAgent(agent);
    const session = await this.ensureSession(agent, normalized.signal);
    this.assertAgentControl(session, { observation: true });
    return captureSnapshot(browserCdp(session.browser), session, {
      signal: normalized.signal,
      includeUrlDetails: normalized.options.includeUrlDetails === true,
      // snapshotReduction:false ⇒ 一键回到 0.2.13 的线性清洗（降载是行为变更，必须留退路）。
      reduce: this.config.snapshotReduction !== false,
      snapshotDiff: {
        ...Number.isInteger(this.config.differenceLineBudget) ? { lineBudget: this.config.differenceLineBudget } : {},
        // differenceLines:false = 关掉差分行这件事本身（不是"忽略预算"，预算关了仍会交残片）。
        disabled: this.config.differenceLines === false,
        // 差量闸：判据来源可切。byte/shadow 才会带上字节账（count 路径逐字保持既有形状）。
        gateMode: this.config.differenceGate,
        floorBytes: this.config.differenceFloorBytes,
        ratioNumerator: this.config.differenceRatioNumerator,
        ratioDenominator: this.config.differenceRatioDenominator,
        // SYNC-ID-20261214 · 跨拍稳定身份开关（别名表 + removed 行带上一拍稳定号）。
        stableNodeIds: this.config.stableNodeIds !== false
      },
      // 差量闸：差分化交付总开关（默认 false ⇒ 只算账不兑现；byte 闸 + true 才少发 nodes）。
      delta: { enabled: this.config.deltaDelivery === true }
    });
  }
  async click(agent, args, signal) {
    return this.runNodeAction(agent, args, signal, async (session, _snapshot, node) => {
      const cdp = browserCdp(session.browser);
      await cdp.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: node.backendNodeId }, session.cdpSessionId, signal);
      const box = await cdp.send("DOM.getBoxModel", { backendNodeId: node.backendNodeId }, session.cdpSessionId, signal);
      const point = pointFromBoxModel(box?.model);
      const commands = inputEventCommands({
        kind: "mouse",
        action: "click",
        x: point.x,
        y: point.y,
        button: "left",
        clickCount: 1,
        modifiers: 0
      });
      await this.runInputCommands(session, commands, signal);
    }, { originShadowAction: "click" });
  }
  async type(agent, args, signal) {
    if (!args || typeof args.text !== "string" || args.text.length > MAX_TEXT_INPUT_CHARS) {
      fail(ERROR_CODES.INVALID_ARGUMENT, `type requires text of at most ${MAX_TEXT_INPUT_CHARS} characters`);
    }
    return this.runNodeAction(agent, args, signal, async (session, _snapshot, node) => {
      const commands = [
        { method: "DOM.focus", params: { backendNodeId: node.backendNodeId } },
        ...args.append === true ? [] : [
          { method: "Input.dispatchKeyEvent", params: { type: "rawKeyDown", key: "a", code: "KeyA", modifiers: 4, windowsVirtualKeyCode: 65, commands: ["selectAll"] } },
          { method: "Input.dispatchKeyEvent", params: { type: "keyUp", key: "a", code: "KeyA", modifiers: 4, windowsVirtualKeyCode: 65 } }
        ],
        ...textEventCommands({ kind: "text", text: args.text })
      ];
      await this.runInputCommands(session, commands, signal);
    }, { originShadowAction: "type" });
  }
  async scroll(agent, args, signal) {
    const deltaX = finiteNumber(args?.deltaX ?? 0, "deltaX");
    const deltaY = finiteNumber(args?.deltaY ?? 0, "deltaY");
    return this.runNodeAction(agent, args, signal, async (session, _snapshot, node) => {
      const cdp = browserCdp(session.browser);
      let x = this.config.width / 2;
      let y = this.config.height / 2;
      if (node) {
        await cdp.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: node.backendNodeId }, session.cdpSessionId, signal);
        const box = await cdp.send("DOM.getBoxModel", { backendNodeId: node.backendNodeId }, session.cdpSessionId, signal);
        const point = pointFromBoxModel(box?.model);
        x = point.x;
        y = point.y;
      }
      await this.runInputCommands(session, wheelEventCommands({
        kind: "wheel",
        x,
        y,
        deltaX,
        deltaY,
        modifiers: 0
      }), signal);
    }, { nodeOptional: true, originShadowAction: "scroll" });
  }
  async press(agent, args, signal) {
    if (!args || typeof args.key !== "string" || !args.key) fail(ERROR_CODES.INVALID_ARGUMENT, "press requires key");
    const session = await this.ensureSession(agent, signal);
    this.assertAgentControl(session);
    this.recordOriginChangeShadow(session, "press");
    const snapshot = requireSnapshot(session, args);
    const event = {
      kind: "key",
      action: args.action ?? "press",
      key: args.key,
      code: args.code,
      modifiers: args.modifiers ?? 0
    };
    await this.runInputCommands(session, keyEventCommands(event), signal);
    return { ok: true, revision: session.revision, fence: session.fence };
  }
  async runNodeAction(agent, args, signal, operation, { nodeOptional = false, originShadowAction = "node-action" } = {}) {
    throwIfAborted(signal);
    this.assertLiveAgent(agent);
    const session = await this.ensureSession(agent, signal);
    this.assertAgentControl(session);
    const snapshot = requireSnapshot(session, args);
    this.recordOriginChangeShadow(session, originShadowAction);
    const node = args?.nodeId === void 0 && nodeOptional ? void 0 : requireSnapshotNode(snapshot, args?.nodeId);
    if (node?.blocked) fail(ERROR_CODES.INPUT_BLOCKED, "File inputs cannot be clicked or typed into");
    await operation(session, snapshot, node);
    return { ok: true, revision: session.revision, fence: session.fence };
  }
  async screenshot(agent, args = {}, signal) {
    const normalizedArgs = optionalSnapshotArgs(args);
    throwIfAborted(signal);
    this.assertLiveAgent(agent);
    const session = await this.ensureSession(agent, signal);
    this.assertAgentControl(session, { observation: true });
    if (normalizedArgs.snapshotId !== void 0 || normalizedArgs.revision !== void 0 || normalizedArgs.fence !== void 0) {
      requireSnapshot(session, normalizedArgs);
    }
    const cdp = browserCdp(session.browser);
    await assertNoVisibleCredentials(cdp, session, { signal });
    throwIfAborted(signal);
    if (normalizedArgs.livePreview === true) {
      let live = session.latestScreencastFrame;
      let fresh = isLiveFrameFresh(live, session, this.config.liveFrameMaxAgeMs);
      if (!fresh) {
        await this.ensureScreencast(session, signal, { keyframe: true, forAgentLive: true }).catch((error) => {
          this.logger.warn?.("agent-browser: live preview could not start the screencast", error);
        });
        throwIfAborted(signal);
        const budget = Number.isFinite(this.config.liveFrameWaitMs) ? this.config.liveFrameWaitMs : 0;
        const deadline = Date.now() + budget;
        while (!fresh && Date.now() < deadline) {
          await new Promise((resolve) => {
            const timer = setTimeout(resolve, LIVE_FRAME_POLL_MS);
            timer.unref?.();
          });
          throwIfAborted(signal);
          live = session.latestScreencastFrame;
          fresh = isLiveFrameFresh(live, session, this.config.liveFrameMaxAgeMs);
        }
      }
      if (!fresh) {
        fail(
          ERROR_CODES.NO_LIVE_SCREENCAST_FRAME,
          "No live screencast frame is available; refusing to fall back to a static capture",
          {
            sessionId: session.sessionId,
            frameAgeMs: live ? Date.now() - live.at : null,
            liveFrameMaxAgeMs: this.config.liveFrameMaxAgeMs,
            waitedMs: Number.isFinite(this.config.liveFrameWaitMs) ? this.config.liveFrameWaitMs : 0,
            liveFrameState: this.liveFrameState(session)
          }
        );
      }
      const bytes2 = Buffer.from(live.data, "base64");
      return this.assetStore.put({
        data: bytes2,
        mime: "image/jpeg",
        name: `agent-browser-live-${live.at}.jpg`,
        origin: session.status.origin,
        sessionId: session.sessionId
      }, signal);
    }
    const result = await cdp.send("Page.captureScreenshot", {
      format: "jpeg",
      quality: this.config.screencastQuality,
      fromSurface: true,
      captureBeyondViewport: false
    }, session.cdpSessionId, signal);
    throwIfAborted(signal);
    const bytes = Buffer.from(result.data, "base64");
    return this.assetStore.put({
      data: bytes,
      mime: "image/jpeg",
      name: `agent-browser-${Date.now()}.jpg`,
      origin: session.status.origin,
      sessionId: session.sessionId
    }, signal);
  }
  async readAsset(asset, signal) {
    throwIfAborted(signal);
    if (!asset || typeof asset.assetId !== "string" || !asset.assetId) {
      fail(ERROR_CODES.INVALID_ARGUMENT, "readAsset requires an assetId");
    }
    return this.assetStore.get(asset.assetId, signal);
  }
  invalidateSnapshot(session) {
    session.snapshot = void 0;
    session.snapshotRender = void 0;
    session.revision += 1;
    session.fence += 1;
    session.status.revision = session.revision;
    session.status.fence = session.fence;
    this.broadcastStatus(session);
  }
  async refreshStatus(session, signal) {
    if (!this.sessions.has(session.sessionId)) return;
    throwIfAborted(signal);
    const cdp = browserCdp(session.browser);
    if (!cdp) return;
    try {
      const [target, frameTree] = await Promise.all([
        cdp.send("Target.getTargetInfo", { targetId: session.targetId }, void 0, signal),
        cdp.send("Page.getFrameTree", {}, session.cdpSessionId, signal)
      ]);
      const url = frameTree?.frameTree?.frame?.url ?? target?.targetInfo?.url ?? "about:blank";
      const origin = originOf(url) ?? (url.startsWith("about:") ? "about:blank" : "unknown");
      session.mainFrameId = frameTree?.frameTree?.frame?.id ?? session.mainFrameId;
      session.mainLoaderId = frameTree?.frameTree?.frame?.loaderId ?? session.mainLoaderId;
      if (session.mainFrameId) session.frameOrigins.set(session.mainFrameId, origin);
      let capabilities = { ...DEFAULT_CAPABILITIES, crashScope: this.config.browserProcessScope, ...session.status.capabilities ?? {}, ...this.proxyCapabilities(session.browser, session) };
      try {
        const history = await cdp.send("Page.getNavigationHistory", {}, session.cdpSessionId, signal);
        const currentIndex = history?.currentIndex;
        const entries = history?.entries;
        if (!Number.isInteger(currentIndex) || !Array.isArray(entries)) throw new Error("Invalid navigation history");
        capabilities = {
          ...capabilities,
          back: currentIndex > 0,
          forward: currentIndex >= 0 && currentIndex < entries.length - 1
        };
      } catch (error) {
        throwIfAborted(signal);
        capabilities = { ...capabilities, back: false, forward: false };
      }
      session.status = {
        ...session.status,
        url,
        title: target?.targetInfo?.title ?? "",
        origin,
        capabilities,
        approvedOrigins: [...this.approvedOrigins.get(session.sessionId) ?? []].sort()
      };
      this.broadcastStatus(session);
    } catch (error) {
      throwIfAborted(signal);
      this.logger.warn?.("agent-browser: status refresh failed", error);
    }
  }
  waitForEvent(session, method, timeoutMs, signal, options = {}) {
    return new Promise((resolve, reject) => {
      try {
        throwIfAborted(signal);
      } catch (error) {
        reject(error);
        return;
      }
      let waiter;
      const cleanup = () => {
        clearTimeout(waiter.timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        session.waiters = session.waiters.filter((item) => item !== waiter);
        cleanup();
        reject(new HostError(ERROR_CODES.CANCELLED, "Operation cancelled"));
      };
      waiter = {
        method,
        // R6（d05）：waiter 必须带**导航身份**（0.2.13 起由记账升级为**结算依据**）。
        //
        // 旧件按 method 一锅端 ⇒ 一次 load 事件会同时结掉两笔属于不同 navigation epoch 的等待，
        // 第二笔等于被别人的导航放行（f2p d05 的红断言原文）。
        // 0.2.13 改为**逐个结清**：结算端按 epoch 精确匹配，语义对齐 参照件 等待账本
        // `trigger_target ∈ {target, other, unknown}` 三态（上游等待账本条目）——
        // 归属判不出来就是 unknown，**不把"没证据"写成"没问题"**。
        //
        // ⚑ 单等待场景必须逐字节不变（任务书反向护栏）：waiter.waiterFrame/waiterLoaderId
        //   只在**显式传了期望值**时才有内容，默认 undefined ⇒ 默认路径的匹配集与旧件等价。
        waiterEpoch: session.activeNavigation?.epoch ?? null,
        // 期望的帧/loader 身份：仅当调用方明确声明"我这一笔等的是哪次导航的哪个文档"时才有值。
        waiterFrame: typeof options.expectedFrameId === "string" ? options.expectedFrameId : null,
        waiterLoaderId: typeof options.expectedLoaderId === "string" ? options.expectedLoaderId : null,
        resolve,
        reject,
        cleanup,
        timer: setTimeout(() => {
          session.waiters = session.waiters.filter((item) => item !== waiter);
          cleanup();
          reject(new HostError(ERROR_CODES.NAVIGATION_TIMEOUT, "Navigation timed out", { url: session.status.url, source: session.activeNavigation?.source }));
        }, timeoutMs)
      };
      session.waiters.push(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
  handleCdpEvent(message, browser) {
    if (!browser && message.sessionId) browser = this.sessionsByCdp.get(message.sessionId)?.browser;
    if (!browser && message.method === "Target.detachedFromTarget") {
      browser = this.sessionsByCdp.get(message.params?.sessionId)?.browser;
    }
    if (!browser && message.method === "Target.attachedToTarget") {
      browser = this.sessionsByContext.get(message.params?.targetInfo?.browserContextId)?.browser;
    }
    browser ??= this.browser;
    if (browser && !this.isKnownBrowser(browser)) return;
    if (message.method === "Target.attachedToTarget") {
      void this.handleAttachedTarget(message, browser);
      return;
    }
    if (message.method === "Target.detachedFromTarget") {
      const childSessionId = message.params?.sessionId;
      const session2 = childSessionId ? this.sessionsByCdp.get(childSessionId) : void 0;
      if (!childSessionId || !session2 || session2.cdpSessionId === childSessionId) return;
      const targetType = session2.childTargetTypes.get(childSessionId);
      session2.childCdpSessions.delete(childSessionId);
      session2.childTargetTypes.delete(childSessionId);
      session2.serviceWorkerGuardSessions?.delete(childSessionId);
      this.sessionsByCdp.delete(childSessionId);
      this.orphanCdpSessions.delete(childSessionId);
      this.invalidateSnapshot(session2);
      if (targetType === "service_worker") this.updateProxyCapabilities(session2);
      return;
    }
    if (message.method === "Fetch.requestPaused") {
      void this.handleRequestPaused(message, browser);
      return;
    }
    const session = this.sessionsByCdp.get(message.sessionId);
    if (!session) return;
    if (browser && session.browser !== browser) return;
    const isMain = message.sessionId === session.cdpSessionId;
    switch (message.method) {
      case "Page.frameNavigated": {
        const frame = message.params?.frame;
        if (!frame) return;
        this.invalidateSnapshot(session);
        const origin = originOf(frame.url) ?? "unknown";
        if (frame.id) session.frameOrigins.set(frame.id, origin);
        if (isMain && !frame.parentId) {
          if (frame.loaderId) session.mainLoaderId = frame.loaderId;
          session.status.ready = false;
          session.status.url = frame.url;
          session.status.origin = origin;
          void this.refreshStatus(session);
          this.emitNavigation(session, session.activeNavigation?.source ?? "page", frame.url, origin);
        }
        break;
      }
      case "Page.navigatedWithinDocument":
        this.invalidateSnapshot(session);
        if (isMain && message.params?.url) {
          session.status.ready = false;
          session.status.url = message.params.url;
          session.status.origin = originOf(message.params.url) ?? "unknown";
          void this.refreshStatus(session);
          this.emitNavigation(session, session.activeNavigation?.source ?? "page", message.params.url, session.status.origin);
        }
        break;
      case "Page.frameDetached":
        this.invalidateSnapshot(session);
        if (message.params?.frameId) session.frameOrigins.delete(message.params.frameId);
        break;
      case "Page.loadEventFired":
        if (!isMain) {
          this.invalidateSnapshot(session);
          return;
        }
        session.ready = true;
        session.status.ready = true;
        session.revision += 1;
        session.status.revision = session.revision;
        this.settleWaiters(session, message.method, {
          event: message.method,
          frame: message.params?.frameId ?? null,
          loaderId: message.params?.loaderId ?? null,
          at: message.params?.timestamp
        });
        void this.refreshStatus(session);
        break;
      case "Page.screencastFrame":
        if (isMain) this.handleScreencastFrame(session, message.params);
        break;
      case "Page.javascriptDialogOpening": {
        const cdp = browserCdp(session.browser);
        void cdp?.send("Page.handleJavaScriptDialog", { accept: false, promptText: "" }, message.sessionId).catch((error) => this.logger.warn?.("agent-browser: failed to dismiss JavaScript dialog", error));
        this.emit("dialog", session.sessionId, message.params?.type ?? "alert", "dismissed");
        break;
      }
      case "Page.fileChooserOpened":
        this.emit("policy-denial", session.sessionId, {
          code: ERROR_CODES.INPUT_BLOCKED,
          message: "File selection is blocked"
        });
        break;
      case "Inspector.detached":
        if (isMain && !session.closing) {
          void this.handleTargetCrash(session, new HostError(ERROR_CODES.BROWSER_CRASHED, "CDP target detached", { reason: message.params?.reason }), browser);
        }
        break;
      default:
        break;
    }
  }
  async handleAttachedTarget(message, browser) {
    const childSessionId = message.params?.sessionId;
    const targetInfo = message.params?.targetInfo;
    if (!childSessionId) return;
    if (this.sessionsByCdp.has(childSessionId)) return;
    const mainSession = targetInfo?.targetId ? [...this.sessions.values()].find((candidate) => candidate.targetId === targetInfo.targetId) : void 0;
    const session = targetInfo?.browserContextId ? this.sessionsByContext.get(targetInfo.browserContextId) : void 0;
    const pending = targetInfo?.targetId ? this.pendingTargets.get(targetInfo.targetId) : void 0;
    const activeBrowser = browser ?? pending?.browser ?? mainSession?.browser ?? session?.browser ?? this.browser;
    const cdp = browserCdp(activeBrowser);
    if (!cdp) return;
    if (mainSession) {
      try {
        await cdp.send("Target.detachFromTarget", { sessionId: childSessionId });
      } catch (error) {
        this.logger.warn?.("agent-browser: failed to detach redundant main-target auto-attach session", error);
      }
      return;
    }
    if (pending) return;
    if (!session) {
      if (targetInfo?.targetId) await cdp.send("Target.closeTarget", { targetId: targetInfo.targetId }).catch(() => {
      });
      await cdp.send("Target.detachFromTarget", { sessionId: childSessionId }).catch(() => {
      });
      return;
    }
    if (this.config.blockPopups && targetInfo?.type === "page" && targetInfo.targetId !== session.targetId) {
      await cdp.send("Target.closeTarget", { targetId: targetInfo.targetId }).catch(() => {
      });
      await cdp.send("Target.detachFromTarget", { sessionId: childSessionId }).catch(() => {
      });
      return;
    }
    const targetType = targetInfo?.type;
    if (targetType === "service_worker") {
      const admission = this.serviceWorkerAdmission(session, message.params?.waitingForDebugger);
      if (!admission.allowed) {
        await cdp.send("Target.closeTarget", { targetId: targetInfo.targetId }).catch(() => {
        });
        await cdp.send("Target.detachFromTarget", { sessionId: childSessionId }).catch(() => {
        });
        this.emit("policy-denial", session.sessionId, {
          code: ERROR_CODES.ORIGIN_DENIED,
          message: admission.message
        });
        this.updateProxyCapabilities(session);
        return;
      }
    }
    this.sessionsByCdp.set(childSessionId, session);
    session.childCdpSessions.add(childSessionId);
    session.childTargetTypes.set(childSessionId, targetInfo?.type ?? "page");
    try {
      const pageLike = targetType === "page" || targetType === "iframe";
      if (pageLike) {
        await this.enableRequestPolicy(cdp, childSessionId);
        await this.enablePageSafetyPolicy(cdp, childSessionId, targetType);
      }
      if (targetType === "service_worker") {
        const guardActive = await this.installServiceWorkerGuard(cdp, childSessionId, session);
        if (guardActive) session.serviceWorkerGuardSessions.add(childSessionId);
      } else {
        await this.enableWebRtcGuard(cdp, childSessionId, targetType);
      }
      if (pageLike) {
        await cdp.send("Target.setAutoAttach", {
          autoAttach: true,
          waitForDebuggerOnStart: true,
          flatten: true,
          filter: TARGET_FILTER
        }, childSessionId);
      }
      if (targetType === "service_worker") {
        const admission = this.serviceWorkerAdmission(session, message.params?.waitingForDebugger);
        if (!admission.allowed) throw new Error(admission.message);
      }
      if (message.params?.waitingForDebugger) {
        await cdp.send("Runtime.runIfWaitingForDebugger", {}, childSessionId);
      }
      if (targetType === "service_worker") this.updateProxyCapabilities(session);
    } catch (error) {
      this.logger.warn?.("agent-browser: failed to initialize policy for attached target", error);
      session.childCdpSessions.delete(childSessionId);
      session.childTargetTypes.delete(childSessionId);
      session.serviceWorkerGuardSessions?.delete(childSessionId);
      this.sessionsByCdp.delete(childSessionId);
      if (targetInfo?.targetId) await cdp.send("Target.closeTarget", { targetId: targetInfo.targetId }).catch(() => {
      });
      await cdp.send("Target.detachFromTarget", { sessionId: childSessionId }).catch(() => {
      });
      this.emit("policy-denial", session.sessionId, {
        code: ERROR_CODES.ORIGIN_DENIED,
        message: "An attached target could not be protected by policy"
      });
      if (targetType === "service_worker") this.updateProxyCapabilities(session);
    }
  }
  async resolveHostname(hostname, signal) {
    const cacheKey = hostname.toLowerCase().replace(/\.$/u, "");
    const cached = this.dnsCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.addresses;
    const result = await withAbort(Promise.resolve(this.dnsLookup(cacheKey, { all: true, verbatim: true })), signal);
    const records = Array.isArray(result) ? result : [result];
    const addresses = [...new Set(records.map((record) => typeof record === "string" ? record : record?.address).filter((address) => typeof address === "string" && address.length > 0))];
    if (addresses.length === 0) throw new Error("DNS lookup returned no addresses");
    if (this.dnsCache.size >= 256) this.dnsCache.delete(this.dnsCache.keys().next().value);
    this.dnsCache.set(cacheKey, { addresses, expiresAt: Date.now() + 5e3 });
    return addresses;
  }
  async networkPolicyDenial(url, signal) {
    const origin = originOf(url);
    if (!origin) return { code: ERROR_CODES.ORIGIN_DENIED, message: "URL is not an allowed HTTP(S) origin" };
    if (this.blockedOrigins().some((blocked) => originOf(blocked) === origin)) {
      return { code: ERROR_CODES.NAVIGATION_BLOCKED, message: "URL targets a blocked origin", origin };
    }
    if (!this.config.blockPrivateNetwork || this.config.allowedPrivateOrigins.includes(origin)) return void 0;
    if (isPrivateNetworkUrl(url)) {
      return { code: ERROR_CODES.ORIGIN_DENIED, message: "URL targets a private or metadata address", origin };
    }
    let hostname;
    try {
      hostname = new URL(url).hostname.replace(/^\[|\]$/gu, "").replace(/\.$/u, "");
    } catch {
      return { code: ERROR_CODES.ORIGIN_DENIED, message: "URL hostname is invalid", origin };
    }
    if (isIP(hostname)) return void 0;
    try {
      const addresses = await this.resolveHostname(hostname, signal);
      if (addresses.some((address) => isPrivateAddress(address))) {
        return { code: ERROR_CODES.ORIGIN_DENIED, message: "URL hostname resolves to a private or metadata address", origin };
      }
    } catch (error) {
      throwIfAborted(signal);
      return { code: ERROR_CODES.ORIGIN_DENIED, message: "URL hostname could not be safely resolved", origin };
    }
    return void 0;
  }
  async documentPolicyDenial(session, url, signal) {
    if (!session) return { code: ERROR_CODES.ORIGIN_DENIED, message: "Document request has no live Agent Browser Session" };
    if (url === "about:blank" || url === "about:srcdoc") return void 0;
    const networkDenial = await this.networkPolicyDenial(url, signal);
    if (networkDenial) return networkDenial;
    const origin = originOf(url);
    const mode = session.control === "user" ? "user" : session.activeNavigation?.source ?? "agent";
    const approved = this.approvedOrigins.get(session.sessionId) ?? /* @__PURE__ */ new Set();
    if (mode === "agent" && !approved.has(origin)) {
      return { code: ERROR_CODES.APPROVAL_REQUIRED, message: "Document request requires origin approval", origin };
    }
    return void 0;
  }
  frameOrigin(session, frameId) {
    if (frameId && frameId === session.mainFrameId) return session.status.origin;
    if (frameId && session.frameOrigins.has(frameId)) return session.frameOrigins.get(frameId);
    return session.status.origin;
  }
  async requestPolicyDenial(session, params, url = params?.request?.url, signal) {
    if (!session) return { code: ERROR_CODES.ORIGIN_DENIED, message: "Request has no live Agent Browser Session" };
    const resourceType = params?.resourceType;
    if (resourceType === "Document") {
      const denial = await this.documentPolicyDenial(session, url, signal);
      if (denial) return denial;
    } else {
      const origin = originOf(url);
      if (!origin) {
        return this.config.subresourcePolicy === "allow" ? void 0 : { code: ERROR_CODES.ORIGIN_DENIED, message: "Subresource URL is not HTTP(S)" };
      }
      const networkDenial = await this.networkPolicyDenial(url, signal);
      if (networkDenial) return networkDenial;
    }
    if (this.config.subresourcePolicy === "same-origin") {
      const origin = originOf(url);
      if (origin && origin !== this.frameOrigin(session, params?.frameId)) {
        return { code: ERROR_CODES.NAVIGATION_BLOCKED, message: "Cross-origin subresource is blocked", origin };
      }
    }
    return void 0;
  }
  async handleRequestPaused(message, browser) {
    const params = message.params;
    const requestId = params?.requestId;
    if (!requestId) return;
    const session = this.sessionsByCdp.get(message.sessionId);
    const entry = { requestId, cdpSessionId: message.sessionId, frameId: params?.frameId };
    if (session) session.pausedRequests.set(requestId, entry);
    const activeBrowser = browser ?? session?.browser ?? this.browser;
    const cdp = browserCdp(activeBrowser);
    if (!cdp) return;
    let denial;
    const responseStage = Number.isInteger(params?.responseStatusCode) || Array.isArray(params?.responseHeaders);
    try {
      denial = await this.requestPolicyDenial(session, params);
      if (!denial && responseStage) {
        const status = params?.responseStatusCode;
        if (status >= 300 && status < 400 && Array.isArray(params?.responseHeaders)) {
          const location = params.responseHeaders.find((header) => String(header?.name ?? "").toLowerCase() === "location")?.value;
          if (typeof location === "string" && location.length > 0) {
            try {
              denial = await this.requestPolicyDenial(session, params, new URL(location, params.request.url).href);
            } catch {
              denial = { code: ERROR_CODES.ORIGIN_DENIED, message: "Redirect location is invalid" };
            }
          }
        }
      }
      if (denial) {
        const topLevel = session && params?.resourceType === "Document" && (!params?.frameId || params.frameId === session.mainFrameId);
        if (topLevel && session.activeNavigation) {
          session.navigationDenial = { ...denial, epoch: session.activeNavigation.epoch };
          this.settleWaiters(session, "Page.loadEventFired");
        }
        this.emit("policy-denial", session?.sessionId, denial);
        await cdp.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }, message.sessionId);
      } else if (responseStage) {
        await cdp.send("Fetch.continueResponse", { requestId }, message.sessionId);
      } else {
        await cdp.send("Fetch.continueRequest", { requestId }, message.sessionId);
      }
    } catch (error) {
      this.logger.warn?.("agent-browser: failed to settle paused request", error);
      await cdp.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }, message.sessionId).catch(() => {
      });
    } finally {
      if (session?.pausedRequests.get(requestId) === entry) session.pausedRequests.delete(requestId);
    }
  }
  /**
   * 结算等待：0.2.13 起**逐个结清**（R6 / f2p d05 转绿），不是同名一锅端。
   *
   * 判据形状照抄 参照件 等待账本的三态归属（上游等待账本条目)` / L4669@36064
   * `trigger_target`）——但抄的是**判据**不是字面：那套记的是"目标帧 / 别的帧 / 不知道"，
   * 这里记的是"这笔等待的目标导航 / 别的导航 / 不知道"。三态而非两态是本改动最要紧的一条：
   * **"不知道"是一等公民**，宁可写 unknown 也不把"没证据"写成"没问题"。
   *
   * 逐笔判定 `matchWaitTerminal`：
   *   - `target`   = 事件的 epoch 与这笔等待登记的 epoch 相同（有帧/loader 期望时还须同时相符）
   *                  ⇒ 结清并交付归因。
   *   - `other`    = 事件明确属于**另一次**导航（epoch 不同且两边都判得出来），或帧/loader 与
   *                  这笔等待的期望不符 ⇒ **不结清**，留给它自己的事件。
   *   - `unknown`  = 没有导航身份可比（既无 waiterEpoch 也无事件 epoch）⇒ 沿用旧件的放宽结算，
   *                  但交付里把 `triggerTarget` 如实写成 'unknown'。
   *
   * ⚑ 单等待反向护栏（任务书要求"逐字节不变"）：默认调用（无 expectedFrameId/expectedLoaderId）
   *   且 epoch 相同 ⇒ 结算集合 == 旧件的"同名全部"，交付字段只**新增**不**改动**，
   *   `event/frame/at/epoch/settledByEpoch/mismatched` 六个键的取值算式与 0.2.12 逐字相同。
   * ⚑ 未结清者保留自己的 timer 与 abort 监听：它们仍会在自己的超时上抛 NAVIGATION_TIMEOUT，
   *   不会被静默丢掉（改成按身份拒绝结算时最容易犯的错就是连超时一起弄丢）。
   */
  settleWaiters(session, method, attribution = {}) {
    const candidates = session.waiters.filter((waiter) => waiter.method === method);
    const oldest = candidates.reduce(
      (acc, waiter) => waiter.waiterEpoch != null && (acc === null || waiter.waiterEpoch < acc) ? waiter.waiterEpoch : acc,
      null
    );
    const eventEpoch = attribution.epoch ?? oldest ?? session.activeNavigation?.epoch ?? null;
    const settledEpoch = eventEpoch;
    const hasEventIdentity = attribution.frame !== void 0 || attribution.loaderId !== void 0;
    const settled = [];
    const kept = [];
    for (const waiter of candidates) {
      const target = waitTerminalTarget(waiter, attribution, eventEpoch, hasEventIdentity);
      if (target === "other") {
        kept.push(waiter);
        continue;
      }
      settled.push({ waiter, triggerTarget: target });
    }
    const settledSet = new Set(settled.map((item) => item.waiter));
    session.waiters = session.waiters.filter((waiter) => !settledSet.has(waiter));
    for (const { waiter, triggerTarget } of settled) {
      waiter.cleanup?.();
      const detail = {
        event: attribution.event ?? method,
        frame: attribution.frame ?? null,
        at: Number.isFinite(attribution.at) ? attribution.at : Date.now(),
        // 这笔等待自己登记在第几次导航上；与结算它的导航并列，错配当场可读。
        epoch: waiter.waiterEpoch ?? null,
        settledByEpoch: settledEpoch,
        // 0.2.12 的算式原样保留（unknown 时恒 false，与旧件同）。
        mismatched: waiter.waiterEpoch != null && settledEpoch != null && waiter.waiterEpoch !== settledEpoch,
        // 新增：三态归属。'target' = 这次事件确实是它等的那次导航；'unknown' = 判不出。
        triggerTarget,
        // 新增：事件自带的 loader 身份，便于事后回答"是哪个文档结束的"。
        ...attribution.loaderId === void 0 ? {} : { loaderId: attribution.loaderId ?? null }
      };
      session.lastWaitAttribution = detail;
      waiter.resolve(detail);
    }
    return { settled: settled.length, remaining: kept.length };
  }
  hasFrameClients(session) {
    return [...session.clients].some((client) => !client.closed && !client.socket?.destroyed && client.receiveFrames !== false);
  }
  async ensureScreencast(session, signal, { keyframe = false, forAgentLive = false } = {}) {
    throwIfAborted(signal);
    if (!forAgentLive && (!this.hasFrameClients(session) || session.closing || this.disposed)) return;
    if (session.closing || this.disposed) return;
    if (session.screencastActive && !keyframe && !forAgentLive) return;
    const cdp = browserCdp(session.browser);
    if (!cdp) return;
    await cdp.send("Page.startScreencast", {
      format: "jpeg",
      quality: this.config.screencastQuality,
      maxWidth: this.config.width,
      maxHeight: this.config.height,
      maxFps: this.config.screencastMaxFps,
      everyNthFrame: 1
    }, session.cdpSessionId, signal);
    session.screencastActive = true;
  }
  async stopScreencast(session, signal) {
    throwIfAborted(signal);
    if (!session.screencastActive) return;
    const cdp = browserCdp(session.browser);
    if (cdp) await cdp.send("Page.stopScreencast", {}, session.cdpSessionId, signal).catch(() => {
    });
    session.screencastActive = false;
    session.latestScreencastFrame = void 0;
  }
  handleScreencastFrame(session, params) {
    const cdp = browserCdp(session.browser);
    if (!cdp) return;
    void cdp.send("Page.screencastFrameAck", { sessionId: params?.sessionId ?? session.cdpSessionId }, session.cdpSessionId).catch(() => {
    });
    const data = params?.data;
    if (typeof data !== "string") return;
    const bytes = Buffer.byteLength(data, "base64");
    if (bytes > MAX_SCREENCAST_FRAME_BYTES) return;
    const frame = {
      frameId: `${session.sessionId}:${++this.frameSequence}`,
      data,
      targetId: session.targetId,
      generation: session.generation,
      control: session.control,
      metadata: {
        ...params.metadata ?? {},
        cursor: this.frameSequence,
        sequence: this.frameSequence
      }
    };
    session.latestScreencastFrame = { data, at: Date.now(), frameId: frame.frameId, generation: session.generation };
    this.emit("frame", session.sessionId, frame);
    for (const client of session.clients) {
      if (client.closed || client.socket?.destroyed) {
        session.clients.delete(client);
        continue;
      }
      if (client.receiveFrames === false) continue;
      if (client.pendingFrame) {
        client.queuedFrame = frame;
      } else {
        this.sendFrame(session, client, frame);
      }
    }
  }
  sendFrame(session, client, frame) {
    if (!client.sendText(JSON.stringify(frameMessage(session.sessionId, frame)))) {
      session.clients.delete(client);
      return;
    }
    client.pendingFrame = frame;
    client.frameTimer = setTimeout(() => {
      if (client.pendingFrame?.frameId !== frame.frameId) return;
      client.pendingFrame = void 0;
      client.queuedFrame = void 0;
      client.closeWithError?.(new HostError(ERROR_CODES.SLOW_CLIENT, "Client did not acknowledge a screencast frame"));
    }, FRAME_ACK_TIMEOUT_MS);
    client.frameTimer.unref?.();
  }
  ackFrame(session, client, frameId) {
    if (!client.pendingFrame || client.pendingFrame.frameId !== frameId) return;
    clearTimeout(client.frameTimer);
    client.pendingFrame = void 0;
    const queued = client.queuedFrame;
    client.queuedFrame = void 0;
    if (queued) this.sendFrame(session, client, queued);
  }
  broadcastStatus(session) {
    const message = JSON.stringify(statusMessage(session.sessionId, session.status));
    for (const client of session.clients) {
      if (client.closed || client.socket?.destroyed) {
        session.clients.delete(client);
        continue;
      }
      client.sendText(message);
    }
  }
  async handleWebSocketText(ws, text) {
    let message;
    try {
      if (Buffer.byteLength(text, "utf8") > 64 * 1024) fail(ERROR_CODES.INVALID_ARGUMENT, "Client message is too large");
      message = parseClientMessage(JSON.parse(text));
    } catch (error) {
      ws.sendText(JSON.stringify(errorMessage(ws.sessionId, asHostError(error))));
      return;
    }
    if (message.type === "hello") {
      if (ws.sessionId && ws.sessionId !== message.sessionId) {
        ws.sendText(JSON.stringify(errorMessage(ws.sessionId, new HostError(ERROR_CODES.SESSION_NOT_LIVE, "WebSocket is already bound to another session"))));
        return;
      }
      const agent2 = this.agents.get(message.sessionId);
      if (!agent2) {
        ws.sendText(JSON.stringify(errorMessage(message.sessionId, new HostError(ERROR_CODES.SESSION_NOT_LIVE, "Session is not live"))));
        return;
      }
      const previousSession = ws.sessionId ? this.sessions.get(ws.sessionId) : void 0;
      if (previousSession) previousSession.clients.delete(ws);
      const previousNotifications = ws.sessionId ? this.notificationClients.get(ws.sessionId) : void 0;
      if (previousNotifications) {
        previousNotifications.delete(ws);
        if (previousNotifications.size === 0) this.notificationClients.delete(ws.sessionId);
      }
      clearTimeout(ws.frameTimer);
      ws.pendingFrame = void 0;
      ws.queuedFrame = void 0;
      if (previousSession && !this.hasFrameClients(previousSession)) {
        await this.stopScreencast(previousSession).catch((error) => this.logger.warn?.("agent-browser: failed to stop screencast", error));
      }
      this.removedWebSockets.delete(ws);
      ws.sessionId = message.sessionId;
      ws.receiveFrames = message.receiveFrames !== false;
      if (ws.receiveFrames) {
        const session2 = await this.ensureSession(agent2);
        session2.clients.add(ws);
        ws.sendText(JSON.stringify(statusMessage(message.sessionId, session2.status)));
        await this.ensureScreencast(session2, void 0, { keyframe: true });
        return;
      }
      const clients = this.notificationClients.get(message.sessionId) ?? /* @__PURE__ */ new Set();
      clients.add(ws);
      this.notificationClients.set(message.sessionId, clients);
      const status = this.sessions.get(message.sessionId)?.status ?? emptyStatus(message.sessionId);
      ws.sendText(JSON.stringify(statusMessage(message.sessionId, status)));
      if (this.revealPending.has(message.sessionId)) {
        ws.sendText(JSON.stringify(revealMessage(message.sessionId)));
        this.revealPending.delete(message.sessionId);
      }
      return;
    }
    if (!ws.sessionId) {
      ws.sendText(JSON.stringify(errorMessage(void 0, new HostError(ERROR_CODES.SESSION_NOT_LIVE, "hello is required first"))));
      return;
    }
    if (message.sessionId !== void 0 && message.sessionId !== ws.sessionId) {
      ws.sendText(JSON.stringify(errorMessage(ws.sessionId, new HostError(ERROR_CODES.SESSION_NOT_LIVE, "Message session does not match the WebSocket binding"))));
      return;
    }
    const session = this.sessions.get(ws.sessionId);
    const agent = this.agents.get(ws.sessionId);
    if (!session || !agent) {
      ws.sendText(JSON.stringify(errorMessage(ws.sessionId, new HostError(ERROR_CODES.SESSION_NOT_LIVE, "Session is no longer live"))));
      return;
    }
    if (ws.receiveFrames === false) {
      ws.sendText(JSON.stringify(errorMessage(ws.sessionId, new HostError(ERROR_CODES.INVALID_ARGUMENT, "Notification-only clients cannot send browser commands"))));
      return;
    }
    try {
      switch (message.type) {
        case "navigate":
          await this.navigateUser(agent, message.url);
          break;
        case "reload":
          await this.reloadUser(agent);
          break;
        case "back":
          await this.historyUser(agent, "back");
          break;
        case "forward":
          await this.historyUser(agent, "forward");
          break;
        case "takeControl":
          await this.requestUserTakeover(agent, { reason: "user_requested" });
          break;
        case "resumeAgent":
          await this.resumeAgentControl(session);
          break;
        case "input":
          if (shouldTakeUserControl(message.event)) await this.switchToUser(session, "user_input");
          await this.runInputCommands(session, inputEventCommands(message.event));
          break;
        case "frameAck":
          this.ackFrame(session, ws, message.frameId);
          break;
        default:
          fail(ERROR_CODES.INVALID_ARGUMENT, "Unsupported client message");
      }
    } catch (error) {
      this.logger.warn?.("agent-browser: client command failed", error);
      ws.sendText(JSON.stringify(errorMessage(ws.sessionId, asHostError(error))));
    }
  }
  removeWebSocket(ws) {
    if (this.removedWebSockets.has(ws)) return;
    this.removedWebSockets.add(ws);
    if (!ws.sessionId) return;
    const notificationClients = this.notificationClients.get(ws.sessionId);
    if (notificationClients) {
      notificationClients.delete(ws);
      if (notificationClients.size === 0) this.notificationClients.delete(ws.sessionId);
    }
    const session = this.sessions.get(ws.sessionId);
    if (!session) return;
    session.clients.delete(ws);
    clearTimeout(ws.frameTimer);
    ws.pendingFrame = void 0;
    ws.queuedFrame = void 0;
    if (ws.receiveFrames !== false) {
      void this.releaseHeldInputs(session).catch((error) => this.logger.warn?.("agent-browser: held input cleanup failed", error));
    }
    if (!this.hasFrameClients(session)) {
      void this.stopScreencast(session).catch((error) => this.logger.warn?.("agent-browser: failed to stop screencast", error));
    }
  }
  async failPausedRequests(session) {
    const cdp = browserCdp(session.browser);
    const pending = [...session.pausedRequests.values()];
    session.pausedRequests.clear();
    if (!cdp) return;
    await Promise.allSettled(pending.map((entry) => cdp.send("Fetch.failRequest", {
      requestId: entry.requestId,
      errorReason: "BlockedByClient"
    }, entry.cdpSessionId)));
  }
  async disposeSession(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    if (session.closing) return session.closing;
    session.closing = (async () => {
      await this.closeEgressProxy(session.browser?.egressProxy).catch(() => {
      });
      await this.failPausedRequests(session).catch(() => {
      });
      await this.releaseHeldInputs(session).catch(() => {
      });
      for (const client of session.clients) {
        clearTimeout(client.frameTimer);
        client.close?.();
      }
      session.clients.clear();
      for (const waiter of session.waiters) {
        waiter.cleanup?.();
        waiter.resolve(void 0);
      }
      session.waiters = [];
      const cdp = browserCdp(session.browser);
      if (cdp) {
        await this.stopScreencast(session).catch(() => {
        });
        await cdp.send("Target.closeTarget", { targetId: session.targetId }).catch(() => {
        });
        if (session.browserContextId) {
          await cdp.send("Target.disposeBrowserContext", { browserContextId: session.browserContextId }).catch(() => {
          });
        }
      }
      for (const childSessionId of session.childCdpSessions) {
        if (this.sessionsByCdp.get(childSessionId) === session) this.sessionsByCdp.delete(childSessionId);
      }
      if (this.sessions.get(sessionId) === session) this.sessions.delete(sessionId);
      this.pendingTargets.delete(session.targetId);
      if (this.sessionsByCdp.get(session.cdpSessionId) === session) this.sessionsByCdp.delete(session.cdpSessionId);
      if (session.browserContextId && this.sessionsByContext.get(session.browserContextId) === session) {
        this.sessionsByContext.delete(session.browserContextId);
      }
      this.approvedOrigins.delete(sessionId);
      this.revealPending.delete(sessionId);
      const notificationClients = this.notificationClients.get(sessionId);
      if (notificationClients) {
        for (const client of notificationClients) client.close?.();
        this.notificationClients.delete(sessionId);
      }
      if (this.config.browserProcessScope === "session") {
        if (this.sessionBrowsers.get(sessionId) === session.browser) this.sessionBrowsers.delete(sessionId);
        if (this.browser === session.browser) this.browser = void 0;
        await this.closeBrowser(session.browser);
      }
    })();
    return session.closing;
  }
  async handleTargetCrash(session, error, browser) {
    if (this.sessions.get(session.sessionId) !== session || session.closing) return;
    this.emit("crash", error, session.sessionId);
    await this.disposeSession(session.sessionId).catch((cleanupError) => {
      this.logger.warn?.("agent-browser: target crash cleanup failed", cleanupError);
    });
  }
  handleCrash(error, browser) {
    if (!browser || this.closingBrowsers.has(browser) || !this.isKnownBrowser(browser)) return;
    void this.closeEgressProxy(browser.egressProxy).catch((cleanupError) => {
      this.logger.warn?.("agent-browser: egress proxy cleanup after crash failed", cleanupError);
    });
    const affected = [...this.sessions.values()].filter((session) => session.browser === browser);
    if (affected.length === 0 && browser !== this.browser && browser !== this.browserStarting && !this.startingBrowsers.has(browser)) return;
    if (this.config.browserProcessScope === "shared") this.browserGeneration += 1;
    this.browserStartError = error;
    for (const session of affected) {
      for (const client of session.clients) client.close?.();
      session.clients.clear();
      for (const waiter of session.waiters) {
        waiter.cleanup?.();
        waiter.resolve(void 0);
      }
      session.waiters = [];
      session.pausedRequests.clear();
      session.inputQueue.clearHeld();
      session.snapshot = void 0;
      session.screencastActive = false;
      session.control = "user";
      session.status.control = "user";
      this.bumpGeneration(session);
      session.status.ready = false;
      this.clearApprovedOrigins(session);
      if (this.sessions.get(session.sessionId) === session) this.sessions.delete(session.sessionId);
      this.pendingTargets.delete(session.targetId);
      if (this.sessionsByCdp.get(session.cdpSessionId) === session) this.sessionsByCdp.delete(session.cdpSessionId);
      for (const childSessionId of session.childCdpSessions) {
        if (this.sessionsByCdp.get(childSessionId) === session) this.sessionsByCdp.delete(childSessionId);
      }
      if (session.browserContextId && this.sessionsByContext.get(session.browserContextId) === session) {
        this.sessionsByContext.delete(session.browserContextId);
      }
      if (this.sessionBrowsers.get(session.sessionId) === browser) this.sessionBrowsers.delete(session.sessionId);
      const notificationClients = this.notificationClients.get(session.sessionId);
      if (notificationClients) {
        for (const client of notificationClients) client.close?.();
        this.notificationClients.delete(session.sessionId);
      }
      this.revealPending.delete(session.sessionId);
      this.sessionPromises.delete(session.sessionId);
    }
    this.orphanCdpSessions.clear();
    if (this.browser === browser) this.browser = void 0;
    if (this.browserStarting === browser) this.browserStarting = void 0;
    this.startingBrowsers.delete(browser);
    if (this.config.browserProcessScope === "shared") this.browserPromise = void 0;
    const closing = this.closeBrowser(browser).finally(() => {
      this.emit("crash", error, affected.length === 1 ? affected[0].sessionId : void 0);
    });
    if (this.config.browserProcessScope === "shared") {
      this.browserClosing = closing;
      const cleanup = () => {
        if (this.browserClosing === closing) this.browserClosing = void 0;
      };
      closing.then(cleanup, cleanup);
    }
    return closing;
  }
  async waitForBrowserCloses() {
    while (this.browserClosePromises.size > 0) {
      await Promise.allSettled([...this.browserClosePromises.values()]);
    }
  }
  dispose() {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;
    this.disposePromise = this.disposeOnce();
    return this.disposePromise;
  }
  async disposeOnce() {
    clearInterval(this.assetSweeper);
    await Promise.allSettled([...this.egressProxies].map((proxy) => this.closeEgressProxy(proxy)));
    this.egressProxies.clear();
    await Promise.allSettled([...this.sessions.keys()].map((sessionId) => this.disposeSession(sessionId)));
    for (const clients of this.notificationClients.values()) {
      for (const client of clients) client.close?.();
    }
    this.notificationClients.clear();
    this.revealPending.clear();
    const browsers = new Set([
      ...this.sessionBrowsers.values(),
      ...this.startingBrowsers,
      this.browserStarting,
      this.browser,
      this.injectedBrowser
    ].filter(Boolean));
    for (const browser of browsers) this.closeBrowser(browser);
    await this.waitForBrowserCloses();
    for (const slot of [...this.retainedFirewallSlots]) {
      try {
        await this.releaseFirewallSlot(slot);
      } catch (error) {
        this.logger.warn?.("agent-browser: retained firewall slot remains allocated after dispose retry", error);
      }
    }
    for (const browser of [...this.retainedFirewallBrowsers]) {
      const released = await this.releaseBrowserFirewall(browser);
      if (!released) {
        this.logger.warn?.("agent-browser: retained browser firewall slot remains allocated after dispose retry", {
          slotId: browser.firewallSlot?.id
        });
      }
    }
    this.sessionBrowsers.clear();
    this.startingBrowsers.clear();
    this.pendingTargets.clear();
    this.browser = void 0;
    this.browserStarting = void 0;
    await this.assetStore?.close();
    if (this.ownsAssetRootDir && this.assetStore?.rootDir) {
      await fs4.rm(this.assetStore.rootDir, { recursive: true, force: true }).catch(() => {
      });
    }
    await this.waitForBrowserCloses();
    this.removeAllListeners();
  }
};

// packages/host/src/websocket.js
init_errors();
import { createHash as createHash5 } from "node:crypto";
var WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
function websocketAccept(key) {
  if (typeof key !== "string" || !/^[A-Za-z0-9+/]{22}==$/u.test(key)) {
    fail(ERROR_CODES.INVALID_ARGUMENT, "Invalid Sec-WebSocket-Key");
  }
  return createHash5("sha1").update(`${key}${WS_GUID}`).digest("base64");
}
function encodeServerText(text) {
  const payload = Buffer.from(text, "utf8");
  return encodeServerFrame(1, payload);
}
function encodeServerFrame(opcode, payload) {
  const length = payload.length;
  let header;
  if (length < 126) {
    header = Buffer.alloc(2);
    header[1] = length;
  } else if (length <= 65535) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  header[0] = 128 | opcode;
  return Buffer.concat([header, payload]);
}
function xorMask(payload, mask) {
  const result = Buffer.allocUnsafe(payload.length);
  for (let index = 0; index < payload.length; index += 1) {
    result[index] = payload[index] ^ mask[index % 4];
  }
  return result;
}
var WebSocketConnection = class {
  constructor(socket, { onMessage, onClose, maxMessageBytes = MAX_CLIENT_MESSAGE_BYTES } = {}) {
    this.socket = socket;
    this.onMessage = onMessage;
    this.onClose = onClose;
    this.maxMessageBytes = maxMessageBytes;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentBytes = 0;
    this.fragmentOpcode = void 0;
    this.closed = false;
    this.onData = (chunk) => this.handleData(chunk);
    this.onSocketClose = () => this.close();
    this.onSocketError = () => this.close();
    socket.on("data", this.onData);
    socket.once("close", this.onSocketClose);
    socket.once("error", this.onSocketError);
  }
  handleData(chunk) {
    if (this.closed) return;
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.buffer = this.buffer.length === 0 ? bytes : Buffer.concat([this.buffer, bytes]);
    while (!this.closed && this.buffer.length >= 2) {
      const first = this.buffer[0];
      const second = this.buffer[1];
      const fin = (first & 128) !== 0;
      const opcode = first & 15;
      const masked = (second & 128) !== 0;
      let length = second & 127;
      let offset = 2;
      if (length === 126) {
        if (this.buffer.length < 4) return;
        length = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (this.buffer.length < 10) return;
        const big = this.buffer.readBigUInt64BE(2);
        if (big > BigInt(this.maxMessageBytes)) {
          this.closeWithError(new HostError(ERROR_CODES.SLOW_CLIENT, "WebSocket message is too large"));
          return;
        }
        length = Number(big);
        offset = 10;
      }
      if (length > this.maxMessageBytes) {
        this.closeWithError(new HostError(ERROR_CODES.SLOW_CLIENT, "WebSocket message is too large"));
        return;
      }
      if (!masked) {
        this.closeWithError(new HostError(ERROR_CODES.INVALID_ARGUMENT, "Client WebSocket frames must be masked"));
        return;
      }
      if (this.buffer.length < offset + 4 + length) return;
      const mask = this.buffer.subarray(offset, offset + 4);
      const payload = xorMask(this.buffer.subarray(offset + 4, offset + 4 + length), mask);
      this.buffer = this.buffer.subarray(offset + 4 + length);
      this.handleFrame(fin, opcode, payload);
    }
  }
  handleFrame(fin, opcode, payload) {
    if (opcode === 8) {
      this.sendFrame(8, payload.subarray(0, 125));
      this.socket.end();
      this.close();
      return;
    }
    if (opcode === 9) {
      this.sendFrame(10, payload);
      return;
    }
    if (opcode === 10) return;
    if (opcode === 0) {
      if (this.fragmentOpcode === void 0) {
        this.closeWithError(new HostError(ERROR_CODES.INVALID_ARGUMENT, "Unexpected continuation frame"));
        return;
      }
      this.fragments.push(payload);
      this.fragmentBytes += payload.length;
      if (this.fragmentBytes > this.maxMessageBytes) {
        this.closeWithError(new HostError(ERROR_CODES.SLOW_CLIENT, "Fragmented WebSocket message is too large"));
        return;
      }
      if (!fin) return;
      const message = Buffer.concat(this.fragments, this.fragmentBytes);
      const messageOpcode = this.fragmentOpcode;
      this.fragments = [];
      this.fragmentBytes = 0;
      this.fragmentOpcode = void 0;
      this.deliver(messageOpcode, message);
      return;
    }
    if (opcode !== 1 && opcode !== 2) {
      this.closeWithError(new HostError(ERROR_CODES.INVALID_ARGUMENT, `Unsupported WebSocket opcode: ${opcode}`));
      return;
    }
    if (!fin) {
      this.fragmentOpcode = opcode;
      this.fragments = [payload];
      this.fragmentBytes = payload.length;
      return;
    }
    this.deliver(opcode, payload);
  }
  deliver(opcode, payload) {
    if (opcode !== 1) {
      this.closeWithError(new HostError(ERROR_CODES.INVALID_ARGUMENT, "Only text WebSocket messages are supported"));
      return;
    }
    let text;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(payload);
    } catch {
      this.closeWithError(new HostError(ERROR_CODES.INVALID_ARGUMENT, "WebSocket text is not valid UTF-8"));
      return;
    }
    try {
      this.onMessage?.(text);
    } catch (error) {
      this.closeWithError(error);
    }
  }
  sendText(text) {
    if (this.closed) return false;
    if (this.socket.destroyed || this.socket.writableEnded) {
      this.close();
      return false;
    }
    if ((this.socket.writableLength ?? 0) > MAX_WS_BUFFERED_BYTES) {
      this.closeWithError(new HostError(ERROR_CODES.SLOW_CLIENT, "WebSocket send buffer exceeded"));
      return false;
    }
    this.socket.write(encodeServerText(text));
    return true;
  }
  sendFrame(opcode, payload) {
    if (this.closed) return false;
    if ((this.socket.writableLength ?? 0) > MAX_WS_BUFFERED_BYTES) {
      this.closeWithError(new HostError(ERROR_CODES.SLOW_CLIENT, "WebSocket send buffer exceeded"));
      return false;
    }
    this.socket.write(encodeServerFrame(opcode, payload));
    return true;
  }
  closeWithError(error) {
    if (this.closed) return;
    try {
      this.sendFrame(8, Buffer.from(String(error?.code ?? ERROR_CODES.INTERNAL).slice(0, 123)));
    } catch {
    }
    this.socket.destroy?.();
    this.close();
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.socket.off("data", this.onData);
    this.socket.off("close", this.onSocketClose);
    this.socket.off("error", this.onSocketError);
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    try {
      this.onClose?.();
    } catch {
    }
  }
};

// packages/host/src/proxy.js
function createHostContract(host) {
  return {
    status(agent, signal, options) {
      return options === void 0 ? host.status(agent, signal) : host.status(agent, signal, options);
    },
    open(agent, options, signal) {
      return host.open(agent, options, signal);
    },
    navigateUser(agent, url, signal) {
      return host.navigateUser(agent, url, signal);
    },
    reveal(agent, signal) {
      return host.reveal(agent, signal);
    },
    navigate(agent, options, signal) {
      return host.navigate(agent, options, signal);
    },
    snapshot(agent, signal, options) {
      return options === void 0 ? host.snapshot(agent, signal) : host.snapshot(agent, signal, options);
    },
    click(agent, args, signal) {
      return host.click(agent, args, signal);
    },
    type(agent, args, signal) {
      return host.type(agent, args, signal);
    },
    scroll(agent, args, signal) {
      return host.scroll(agent, args, signal);
    },
    press(agent, args, signal) {
      return host.press(agent, args, signal);
    },
    screenshot(agent, args, signal) {
      return host.screenshot(agent, args, signal);
    },
    readAsset(asset, signal) {
      return host.readAsset(asset, signal);
    },
    requestUserTakeover(agent, options, signal) {
      return host.requestUserTakeover(agent, options, signal);
    },
    resumeAgent(agent, signal) {
      return host.resumeAgent(agent, signal);
    },
    disposeSession(sessionId, signal) {
      return host.disposeSession(sessionId, signal);
    }
  };
}

// packages/host/src/lifecycle.js
function shouldDisposeAgentSession(agents, agent) {
  if (!agent || typeof agent.id !== "string") return false;
  if (!agents || typeof agents.get !== "function") return false;
  return agents.get(agent.id) === agent || agents.get(agent.id) === void 0;
}
function bindHostEvents(ctx, host) {
  const onControl = (sessionId, control, reason) => {
    ctx.emit("agent-browser/control", { sessionId, control, reason });
  };
  const onNavigation = (sessionId, source, url, origin) => {
    ctx.emit("agent-browser/navigation", { sessionId, source, url, origin });
  };
  const onCrash = (error, sessionId) => {
    ctx.emit("agent-browser/crash", { ...sessionId ? { sessionId } : {}, error });
  };
  host.on("control", onControl);
  host.on("navigation", onNavigation);
  host.on("crash", onCrash);
  return () => {
    host.off("control", onControl);
    host.off("navigation", onNavigation);
    host.off("crash", onCrash);
  };
}

// packages/host/index.js
var name = "dsh-agent-browser-host";
var inject = ["webServer", "connection", "agents"];
var Config = Schema.object({
  executablePath: Schema.string(),
  profileDir: Schema.string(),
  assetRootDir: Schema.string(),
  width: Schema.number().min(320).max(4096).default(1024),
  height: Schema.number().min(240).max(4096).default(768),
  deviceScaleFactor: Schema.number().min(1).max(3).default(1),
  screencastQuality: Schema.number().min(30).max(95).default(80),
  screencastMaxFps: Schema.number().min(1).max(60).default(60),
  // 0.2.13 · live 预览的新鲜度界与等待预算（见 src/service.js 同名项注释）。
  liveFrameMaxAgeMs: Schema.number().min(100).max(6e4).default(1e3),
  liveFrameWaitMs: Schema.number().min(0).max(5e3).default(250),
  // 0.2.14 · Swift 清扫九道适配（src/sweep.js）。降载会**少发节点**，故留一键回退；
  // 差分行预算是 DSH 侧工程值（Codex 的阈值在本盘证据里是未关账项，不是抄来的数）。
  snapshotReduction: Schema.boolean().default(true),
  differenceLineBudget: Schema.number().step(1).min(1).max(200).default(32),
  differenceLines: Schema.boolean().default(true),
  // 0.2.17 · 跨拍稳定 nodeId（src/snapshot.js 的别名表 + src/sweep.js 的 removed 行）。
  // 键必须在**插件 Config schema** 里，否则 profile 写了会被宿主丢弃 ⇒ service 层有默认值也拨不动
  // （0.2.15 的 F-02 教训：半接线 = 假开关）。默认 true = 本件的行为变更本身；false 逐字回位置号。
  stableNodeIds: Schema.boolean().default(true),
  // 0.2.15 · 差量闸 差量闸的配置面（F-02 修复：round-2 五键此前**只在 service 层**，写进
  // cordis.patch.yml 会被宿主 schema 丢弃 ⇒ 半接线，shadow 采账在现网根本拨不动）。
  // 界照 protocol.js：模式表 = DIFFERENCE_GATE_MODES；地板/比率默认 = DIFFERENCE_BYTE_GATE。
  // 默认必须停在 count/false —— 换判据属行为变更，先由 shadow 采够账、维护者择期再切。
  differenceGate: Schema.union([...DIFFERENCE_GATE_MODES]).default("count"),
  deltaDelivery: Schema.boolean().default(false),
  differenceFloorBytes: Schema.number().step(1).min(1).default(DIFFERENCE_BYTE_GATE.floorBytes),
  differenceRatioNumerator: Schema.number().step(1).min(0).default(DIFFERENCE_BYTE_GATE.ratioNumerator),
  differenceRatioDenominator: Schema.number().step(1).min(1).default(DIFFERENCE_BYTE_GATE.ratioDenominator),
  helperAppPath: Schema.string(),
  runtimeRoot: Schema.string(),
  launchTimeoutMs: Schema.number().min(1e3).max(6e4).default(1e4),
  handshakeTimeoutMs: Schema.number().min(1e3).max(3e4).default(5e3),
  ephemeralProfile: Schema.boolean().default(false),
  ephemeralAssets: Schema.boolean().default(true),
  browserProcessScope: Schema.union(["shared", "session"]).default("session"),
  firewallMode: Schema.union(["required", "best-effort", "off"]).default("required"),
  firewallManifest: Schema.string().default("/usr/local/libexec/dsh-agent-browser/manifest.json"),
  egressProxy: Schema.boolean().default(true),
  proxyIdleTimeoutMs: Schema.number().min(1e3).max(6e5).default(3e4),
  proxyMaxConnections: Schema.number().min(1).max(65536).default(256),
  allowObservationDuringUserControl: Schema.boolean().default(false),
  blockPrivateNetwork: Schema.boolean().default(true),
  // origin 每动作前置·影子记账（docs/ORIGIN-C-20261214.md）：缺省关；开=只记账不拦截（纯旁路）。
  originShadowRecord: Schema.boolean().default(false),
  allowedPrivateOrigins: Schema.array(Schema.string()).default([]),
  blockPopups: Schema.boolean().default(true),
  blockWebRtcScripts: Schema.boolean().default(true),
  serviceWorkerPolicy: Schema.union(["auto", "block", "allow"]).default("auto"),
  subresourcePolicy: Schema.union(["block-sensitive", "same-origin", "allow"]).default("block-sensitive"),
  cdpTimeoutMs: Schema.number().min(1e3).max(6e4).default(1e4),
  navigationTimeoutMs: Schema.number().min(100).max(6e4).default(6e4),
  blockedOrigins: Schema.array(Schema.string()).default([]),
  maxAssetBytes: Schema.number().min(1024).max(64 * 1024 * 1024).default(32 * 1024 * 1024),
  assetTtlMs: Schema.number().min(6e4).max(24 * 60 * 60 * 1e3).default(15 * 60 * 1e3)
});
function rejectUpgrade(socket, status) {
  const reason = status === 401 ? "Unauthorized" : status === 403 ? "Forbidden" : "Bad Request";
  socket.end(`HTTP/1.1 ${status} ${reason}\r
Connection: close\r
Content-Length: 0\r
\r
`);
}
function handshake2(req, socket) {
  const key = req.headers["sec-websocket-key"];
  const upgrade = req.headers.upgrade;
  const connection = req.headers.connection;
  if (upgrade?.toLowerCase() !== "websocket" || !String(connection ?? "").toLowerCase().includes("upgrade")) {
    rejectUpgrade(socket, 400);
    return false;
  }
  let accept;
  try {
    accept = websocketAccept(key);
  } catch {
    rejectUpgrade(socket, 400);
    return false;
  }
  socket.write(
    `HTTP/1.1 101 Switching Protocols\r
Upgrade: websocket\r
Connection: Upgrade\r
Sec-WebSocket-Accept: ${accept}\r
\r
`
  );
  return true;
}
var AgentBrowserService = class extends Service {
  static inject = inject;
  static Config = Config;
  constructor(ctx, config) {
    super(ctx, "agentBrowser");
    this.config = config;
    let appOrigin;
    let approval;
    try {
      appOrigin = ctx.webServer.getOrigin();
    } catch {
      appOrigin = void 0;
    }
    try {
      approval = ctx.get("approval");
    } catch {
      approval = void 0;
    }
    this.host = new AgentBrowserHost({
      agents: ctx.agents,
      webServer: ctx.webServer,
      connection: ctx.connection,
      approval,
      config: {
        ...config,
        appOrigin
      },
      logger: ctx.logger
    });
    this.sockets = /* @__PURE__ */ new Set();
    Object.assign(this, createHostContract(this.host));
  }
  async [Service.init]() {
    await this.host.init();
    const ctx = this.ctx;
    const host = this.host;
    const sockets = this.sockets;
    const unbindHostEvents = bindHostEvents(ctx, host);
    ctx.effect(function* () {
      const disposeRoute = ctx.webServer.registerUpgrade({
        path: WS_PATH,
        handler: (req, socket, head) => {
          const admission = ctx.connection.admit(req);
          if ("rejection" in admission) {
            rejectUpgrade(socket, admission.rejection);
            return;
          }
          if (!handshake2(req, socket)) return;
          let ws;
          ws = new WebSocketConnection(socket, {
            onMessage: (text) => {
              void host.handleWebSocketText(ws, text).catch((error) => {
                ctx.logger.warn("agent-browser: WebSocket command failed", error);
                ws.sendText(JSON.stringify(errorMessage(ws.sessionId, error)));
              });
            },
            onClose: () => {
              sockets.delete(ws);
              host.removeWebSocket(ws);
            }
          });
          sockets.add(ws);
          if (head.length > 0) ws.handleData(head);
        }
      });
      const disposeAgent = ctx.on("agent/disposed", ({ agent }) => {
        if (!shouldDisposeAgentSession(ctx.agents, agent)) return;
        void host.disposeSession(agent.id).catch((error) => {
          ctx.logger.warn("agent-browser: session cleanup failed", error);
        });
      }, { global: true });
      const releaseTurnInputs = ctx.on("agent/turn-stopping", ({ agent, signal }) => host.releaseSessionInputs(agent.id, signal).catch((error) => {
        ctx.logger.warn("agent-browser: turn input cleanup failed", error);
      }), { global: true });
      yield async () => {
        disposeAgent();
        releaseTurnInputs();
        unbindHostEvents();
        disposeRoute();
        for (const ws of sockets) ws.close();
        sockets.clear();
        await host.dispose();
      };
    }, "agent-browser host lifecycle");
  }
};
var index_default = AgentBrowserService;
export {
  AgentBrowserService,
  Config,
  bindHostEvents,
  index_default as default,
  inject,
  name,
  shouldDisposeAgentSession
};
