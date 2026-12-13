/** Codex-style high-value facade over the existing DSH tools.cua binding. */
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { diffAxText } from './ax-diff.js'

const SYSTEM_USAGE_UNVER = Object.freeze({
  status: 'UNVER',
  reason: 'The current DSH CUA binding exposes app discovery but no verified macOS recent-use or usage-frequency API.',
})

function object(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`${label} must be an object`)
  return value
}

function string(value, label) {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${label} must be a non-empty string`)
  return value
}

function positiveInteger(value, label) {
  if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError(`${label} must be a positive integer`)
  return value
}

function parseCapabilities(value) {
  const capabilities = object(value, 'getCapabilities result')
  if (!Array.isArray(capabilities.methods) || !capabilities.methods.every(method => typeof method === 'string')) {
    throw new TypeError('getCapabilities result.methods must be a string array')
  }
  return capabilities
}

function parseApp(value) {
  const app = object(value, 'getApp result')
  return {
    appHandle: string(app.appHandle, 'getApp result.appHandle'),
    name: typeof app.name === 'string' ? app.name : undefined,
    bundleId: typeof app.bundleId === 'string' ? app.bundleId : undefined,
    pid: Number.isSafeInteger(app.pid) && app.pid > 0 ? app.pid : undefined,
    running: typeof app.running === 'boolean' ? app.running : undefined,
  }
}

function parseWindows(value) {
  if (!Array.isArray(value)) throw new TypeError('getState result.windows must be an array')
  return value.map((window, index) => {
    object(window, `getState result.windows[${index}]`)
    positiveInteger(window.windowId, `getState result.windows[${index}].windowId`)
    return window
  })
}

function parseState(value, appHandle, requestedWindowId) {
  const state = object(value, 'getState result')
  if (state.appHandle !== appHandle) throw new Error('Native observation belongs to another application')
  if (requestedWindowId !== undefined && state.windowId !== requestedWindowId) {
    throw new Error('Native observation belongs to another window')
  }
  if (state.windowId !== null && state.windowId !== undefined) positiveInteger(state.windowId, 'getState result.windowId')
  return {
    appHandle: state.appHandle,
    windowId: state.windowId ?? null,
    focusedWindowId: Number.isSafeInteger(state.focusedWindowId) && state.focusedWindowId > 0 ? state.focusedWindowId : null,
    snapshotId: string(state.snapshotId, 'getState result.snapshotId'),
    tree: typeof state.tree === 'string' ? state.tree : '',
    windows: parseWindows(state.windows),
    truncated: state.truncated === true,
  }
}

function parseScreenshot(value, windowId, includeBytes) {
  const screenshot = object(value, 'screenshot result')
  if (screenshot.windowId !== windowId) throw new Error('Native screenshot belongs to another window')
  const data = string(screenshot.data, 'screenshot result.data')
  const bytes = Buffer.from(data, 'base64')
  if (bytes.toString('base64') !== data) throw new Error('screenshot result.data must be canonical base64')
  const parsed = {
    mimeType: string(screenshot.mimeType, 'screenshot result.mimeType'),
    data,
    pixelWidth: positiveInteger(screenshot.pixelWidth, 'screenshot result.pixelWidth'),
    pixelHeight: positiveInteger(screenshot.pixelHeight, 'screenshot result.pixelHeight'),
    windowId,
    coordinateSpace: screenshot.coordinateSpace,
    bounds: screenshot.bounds,
    attachment: screenshot.attachment,
    encodedBytes: bytes.byteLength,
  }
  if (includeBytes) parsed.bytes = Uint8Array.from(bytes)
  return parsed
}

function selectScreenshotWindow(state, requestedWindowId, required) {
  if (requestedWindowId !== undefined) return requestedWindowId
  const ids = new Set(state.windows.map(window => window.windowId))
  if (state.focusedWindowId !== null && ids.has(state.focusedWindowId)) return state.focusedWindowId
  const onScreen = state.windows.find(window => window.isOnScreen === true)
  if (onScreen) return onScreen.windowId
  if (state.windows.length === 1) return state.windows[0].windowId
  if (required) throw new Error('NO_WINDOW: no unambiguous window is available for screenshot')
  return null
}

function appIdentity(app) {
  return app.bundleId || app.name || app.appHandle
}

function createUsageTracker(now) {
  const records = new Map()
  const timestamp = () => now().toISOString()
  const publicRecord = record => record === undefined ? null : {
    frequency: record.count,
    firstUsedAt: record.firstUsedAt,
    lastUsedAt: record.lastUsedAt,
    source: 'facade-local',
  }
  const find = selector => {
    if (typeof selector !== 'string' || selector.length === 0) return undefined
    for (const record of records.values()) {
      if ([record.appHandle, record.bundleId, record.name, String(record.pid)].includes(selector)) return record
    }
    return undefined
  }
  return {
    record(app) {
      const key = appIdentity(app)
      const previous = records.get(key)
      const at = timestamp()
      const next = {
        ...app,
        key,
        count: (previous?.count ?? 0) + 1,
        firstUsedAt: previous?.firstUsedAt ?? at,
        lastUsedAt: at,
      }
      records.set(key, next)
      return { local: publicRecord(next), system: SYSTEM_USAGE_UNVER }
    },
    forApp(app) {
      const record = find(app.bundleId) ?? find(app.name) ?? find(String(app.pid))
      return { local: publicRecord(record), system: SYSTEM_USAGE_UNVER }
    },
    get(selector) {
      return { local: publicRecord(find(selector)), system: SYSTEM_USAGE_UNVER }
    },
  }
}

function createSnapshotTracker(now) {
  const snapshots = new Map()
  return (appHandle, windowId, state) => {
    const key = JSON.stringify([appHandle, windowId])
    const metadata = JSON.stringify({ windows: state.windows, truncated: state.truncated })
    const content = JSON.stringify({ tree: state.tree, metadata })
    const revisionHash = createHash('sha256').update(content).digest('hex')
    const previous = snapshots.get(key)
    const changed = previous === undefined || previous.revisionHash !== revisionHash
    const revision = changed ? (previous?.revision ?? 0) + 1 : previous.revision
    const observedAt = now().toISOString()
    let diff
    if (previous === undefined) {
      diff = { kind: 'baseline', added: [], removed: [], changed: [], unchanged: 0, truncated: state.truncated }
    } else {
      diff = {
        kind: 'delta',
        ...diffAxText(previous.tree, state.tree),
        metadataChanged: previous.metadata !== metadata,
      }
    }
    snapshots.set(key, { revision, revisionHash, metadata, tree: state.tree, nativeSnapshotId: state.snapshotId, observedAt })
    return { revision, revisionHash: `sha256:${revisionHash}`, nativeSnapshotId: state.snapshotId, changed, diff, observedAt }
  }
}

function parseRunningApps(value) {
  if (!Array.isArray(value)) throw new TypeError('listApps result must be an array')
  return value.map((app, index) => {
    object(app, `listApps result[${index}]`)
    return {
      pid: positiveInteger(app.pid, `listApps result[${index}].pid`),
      name: string(app.name, `listApps result[${index}].name`),
      bundleId: typeof app.bundleId === 'string' ? app.bundleId : undefined,
    }
  })
}

function parseFoundApps(value) {
  if (!Array.isArray(value)) throw new TypeError('findApps result must be an array')
  return value.map((app, index) => {
    object(app, `findApps result[${index}]`)
    if (typeof app.isRunning !== 'boolean') throw new TypeError(`findApps result[${index}].isRunning must be boolean`)
    return {
      id: string(app.id, `findApps result[${index}].id`),
      displayName: string(app.displayName, `findApps result[${index}].displayName`),
      path: string(app.path, `findApps result[${index}].path`),
      isRunning: app.isRunning,
      pid: app.isRunning ? positiveInteger(app.pid, `findApps result[${index}].pid`) : undefined,
    }
  })
}

/**
 * Connect a Codex-style facade to the caller's current logged DSH CUA binding.
 * The getter is resolved for every native operation; no completed execution's
 * binding is captured. Native refusals propagate without retries.
 */
export function connectCodexCua(getTool, options = {}) {
  if (typeof getTool !== 'function') throw new TypeError('getTool must be a function')
  const now = options.now ?? (() => new Date())
  const usage = createUsageTracker(now)
  const observeSnapshot = createSnapshotTracker(now)
  let capabilitiesPromise
  const call = operation => getTool()(operation)
  const getCapabilities = () => {
    capabilitiesPromise ??= Promise.resolve().then(() => call({ method: 'getCapabilities', params: {} })).then(parseCapabilities)
    return capabilitiesPromise
  }
  const requireMethods = (capabilities, methods) => {
    for (const method of methods) {
      if (!capabilities.methods.includes(method)) throw new Error(`CUA provider does not advertise required method "${method}"`)
    }
  }

  return {
    getCapabilities,
    async getAppState(selector, options = {}) {
      string(selector, 'selector')
      const screenshotRequested = options.screenshot !== false
      const diffRequested = options.diff !== false
      const includeBytes = options.includeScreenshotBytes === true
      if (options.windowId !== undefined) positiveInteger(options.windowId, 'windowId')
      const params = { appHandle: '' }
      if (options.windowId !== undefined) params.windowId = options.windowId
      for (const key of ['maxElements', 'maxDepth']) {
        if (options[key] !== undefined) params[key] = positiveInteger(options[key], key)
      }
      for (const key of ['includeMenus', 'details']) {
        if (options[key] !== undefined) {
          if (typeof options[key] !== 'boolean') throw new TypeError(`${key} must be boolean`)
          params[key] = options[key]
        }
      }
      const capabilities = await getCapabilities()
      requireMethods(capabilities, screenshotRequested ? ['getApp', 'getState', 'screenshot'] : ['getApp', 'getState'])
      const app = parseApp(await call({ method: 'getApp', params: { selector } }))
      params.appHandle = app.appHandle
      const state = parseState(await call({ method: 'getState', params }), app.appHandle, options.windowId)
      const screenshotWindowId = selectScreenshotWindow(state, options.windowId, screenshotRequested)
      const screenshot = screenshotRequested
        ? parseScreenshot(await call({ method: 'screenshot', params: { appHandle: app.appHandle, windowId: screenshotWindowId } }),
          screenshotWindowId, includeBytes)
        : null
      const snapshot = observeSnapshot(app.appHandle, state.windowId, state)
      const appUsage = usage.record(app)
      return {
        app,
        windowId: state.windowId,
        screenshotWindowId,
        state,
        screenshot,
        revision: diffRequested ? snapshot : { ...snapshot, diff: null },
        usage: appUsage,
      }
    },
    async listApps() {
      const apps = parseRunningApps(await call({ method: 'listApps', params: {} }))
      return apps.map(app => ({
        id: app.bundleId || String(app.pid),
        displayName: app.name,
        isRunning: true,
        pid: app.pid,
        bundleId: app.bundleId,
        usage: usage.forApp(app),
      }))
    },
    async findApps(query) {
      string(query, 'query')
      const apps = parseFoundApps(await call({ method: 'findApps', params: { query } }))
      return apps.map(app => ({
        ...app,
        usage: usage.forApp({ bundleId: app.id, name: app.displayName, pid: app.pid }),
      }))
    },
    getAppUsage(selector) {
      return usage.get(selector)
    },
  }
}

export { connectCodexCua as createCodexCuaFacade }
