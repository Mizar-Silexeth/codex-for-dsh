import { BridgeError, asBridgeError } from '../errors.js'
import { BUSINESS_METHODS, DEFAULT_DENIED_METHODS, EXTENSION_VERSION, LIMITS, NATIVE_HOST_NAME, PROTOCOL_VERSION } from '../constants.js'
import { CdpBroker } from '../cdp-broker.js'
import { NativeMessagingClient } from '../native-client.js'
import { ApprovalGrantConsumer } from '../protocol.js'
import { getMethodDefinition, validateApprovalGrant, validateMethodRequest } from '../vendor/contracts/browser.js'
import { createUserShareGrant, exactOriginMatches, normalizeOrigin, requireOrigin, validateCapabilities, validateHttpUrl } from '../origin-policy.js'
import { heartbeatLease, isLeaseActive, releaseLease, transitionLease, validateLeaseCommand, createLease, createTabKey, expireIfNeeded } from '../lease.js'
import { assertSnapshot, createPageSnapshot, findSnapshotNode, isCredentialNode } from '../snapshot.js'
import { assertFiniteNumber, assertPlainObject, assertSafeInteger, assertString, base64ToBytes, bytesToBase64, delay, randomId, sha256Hex } from '../util.js'

const state = {
  identity: null,
  native: null,
  cdp: null,
  leases: new Map(),
  leaseTabs: new Map(),
  sharedTabs: new Map(),
  tabEpochs: new Map(),
  snapshots: new Map(),
  snapshotRevisions: new Map(),
  contentContexts: new Map(),
  navigationIntents: new Map(),
  grants: new Map(),
  persistentGrantIds: new Set(),
  consumedPolicyGrantIds: new Set(),
  deniedOrigins: [],
  policyVersion: 1,
  approvals: new ApprovalGrantConsumer(),
  idempotency: new Map(),
  actionLocks: new Map(),
  nativeState: 'closed',
  connectionId: 'pending',
  bootstrapped: false,
}

function detectBrowserFamily() {
  const ua = navigator.userAgent
  if (/Edg\//.test(ua)) return 'edge'
  if (/Brave\//.test(ua)) return 'brave'
  if (/Vivaldi\//.test(ua)) return 'vivaldi'
  if (/OPR\//.test(ua)) return 'opera'
  if (/Chrome\//.test(ua)) return 'chrome'
  return 'chromium'
}

async function loadIdentity() {
  const session = await chrome.storage.session.get('browserBootId')
  let browserBootId = session.browserBootId
  if (typeof browserBootId !== 'string' || browserBootId.length === 0) {
    browserBootId = randomId('boot')
    await chrome.storage.session.set({ browserBootId })
  }
  const local = await chrome.storage.local.get(['extensionInstanceId', 'originGrants', 'deniedOrigins'])
  let extensionInstanceId = local.extensionInstanceId
  if (typeof extensionInstanceId !== 'string' || extensionInstanceId.length === 0) {
    extensionInstanceId = randomId('instance')
    await chrome.storage.local.set({ extensionInstanceId })
  }
  const family = detectBrowserFamily()
  state.identity = {
    browserBootId,
    extensionInstanceId,
    browserId: `browser-${browserBootId}`,
    family,
    browser: family,
    displayName: 'DSH Browser Bridge',
  }
  const replay = await chrome.storage.session.get('consumedPolicyGrantIds')
  state.consumedPolicyGrantIds = new Set(Array.isArray(replay.consumedPolicyGrantIds) ? replay.consumedPolicyGrantIds : [])
  await loadPolicy(local)
}

async function loadPolicy(local) {
  if (!local) local = await chrome.storage.local.get(['originGrants', 'deniedOrigins'])
  const temporaryGrants = [...state.grants.values()].filter(grant => !state.persistentGrantIds.has(grant.grantId))
  state.grants.clear()
  state.persistentGrantIds.clear()
  if (Array.isArray(local.originGrants)) {
    for (const grant of local.originGrants) {
      if (grant && typeof grant.grantId === 'string' && normalizeOrigin(grant.origin)) {
        state.grants.set(grant.grantId, grant)
        state.persistentGrantIds.add(grant.grantId)
      }
    }
  }
  for (const grant of temporaryGrants) state.grants.set(grant.grantId, grant)
  state.deniedOrigins = Array.isArray(local.deniedOrigins)
    ? local.deniedOrigins.filter(origin => normalizeOrigin(origin))
    : []
}

async function savePolicy() {
  await chrome.storage.local.set({
    originGrants: [...state.grants.values()].filter(grant => state.persistentGrantIds.has(grant.grantId)),
    deniedOrigins: state.deniedOrigins,
  })
}

function activeGrants(now = Date.now()) {
  return [...state.grants.values()].filter(grant => grant.expiresAt > now)
}

function originGrantView(grant) {
  const { authority, replayScope, consumerId, consumedAt, ...view } = grant
  return view
}

function requireGrant(origin, capability, now = Date.now()) {
  return requireOrigin(origin, capability, activeGrants(now), state.deniedOrigins, now)
}

function browserInfo() {
  return {
    browserId: state.identity.browserId,
    family: state.identity.family,
    browserBootId: state.identity.browserBootId,
    extensionInstanceId: state.identity.extensionInstanceId,
    displayName: state.identity.displayName,
  }
}

function getTabKey(tabId) {
  const existingEpoch = state.tabEpochs.get(tabId)
  const epoch = existingEpoch || randomId('epoch')
  if (!existingEpoch) state.tabEpochs.set(tabId, epoch)
  return createTabKey({
    browserBootId: state.identity.browserBootId,
    extensionInstanceId: state.identity.extensionInstanceId,
    tabId,
    randomEpoch: epoch,
  })
}

async function getTab(tabId) {
  try {
    return await chrome.tabs.get(tabId)
  } catch (error) {
    throw new BridgeError('TAB_STALE', 'Tab no longer exists', { details: { tabId } })
  }
}

function tabOrigin(tab) {
  const origin = normalizeOrigin(tab?.url)
  if (!origin) throw new BridgeError('ORIGIN_DENIED', 'Tab does not have an accessible HTTP(S) origin')
  return origin
}

async function listKnownTabs(sessionId) {
  const tabIds = new Set()
  for (const shared of state.sharedTabs.values()) tabIds.add(shared.tabId)
  for (const lease of state.leases.values()) {
    const tabId = state.leaseTabs.get(lease.leaseId)
    if (tabId !== undefined) tabIds.add(tabId)
  }
  const tabs = []
  for (const tabId of tabIds) {
    let tab
    try {
      tab = await getTab(tabId)
    } catch {
      continue
    }
    const tabKey = getTabKey(tabId)
    const shared = state.sharedTabs.get(tabKey)
    const lease = [...state.leases.values()].find(candidate => state.leaseTabs.get(candidate.leaseId) === tabId
      && (!sessionId || candidate.sessionId === sessionId))
    if (!shared && !lease) continue
    let origin
    try { origin = tabOrigin(tab) } catch { origin = lease?.origin || shared?.origin }
    tabs.push({
      tabKey,
      tabId,
      windowId: tab.windowId,
      ...(typeof tab.title === 'string' && tab.title.length > 0 ? { title: tab.title } : {}),
      ...(typeof tab.url === 'string' && tab.url.length > 0 ? { url: tab.url } : {}),
      ...(origin ? { origin } : {}),
      active: Boolean(tab.active),
      sharedByUser: Boolean(shared),
      leaseState: lease?.state || 'available',
    })
  }
  return tabs
}

async function statusPayload() {
  const tabs = await listKnownTabs()
  const detail = state.nativeState === 'ready'
    ? '本机原生宿主已连接。只有共享或租用的标签会出现在这里。'
    : state.nativeState === 'reconnecting' || state.nativeState === 'connecting' || state.nativeState === 'authenticating'
      ? '本机原生宿主暂不可用；浏览器控制已释放，正在退避重连。'
      : '本机原生宿主未连接。浏览器控制处于释放状态。'
  return {
    nativeState: state.nativeState,
    connectionId: state.connectionId,
    activeLeases: [...state.leases.values()].filter(lease => isLeaseActive(lease)).length,
    policyVersion: state.policyVersion,
    tabs,
    detail,
  }
}

async function broadcastStatus() {
  try {
    const data = await statusPayload()
    await chrome.runtime.sendMessage({ type: 'dsh.sidepanel.statusChanged', data })
  } catch {
    // No side panel is open.
  }
}

async function shareActiveTab() {
  if (!state.identity) await bootstrap()
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  if (!tab || tab.id === undefined) throw new BridgeError('TAB_STALE', 'No active tab is available')
  if (typeof tab.url !== 'string') {
    throw new BridgeError('ORIGIN_GRANT_REQUIRED', '请先点击扩展图标打开侧栏，以临时共享当前标签')
  }
  const origin = tabOrigin(tab)
  const permission = { origins: [`${origin}/*`] }
  const contains = await chrome.permissions.contains(permission)
  if (!contains) {
    const granted = await chrome.permissions.request(permission)
    if (!granted) throw new BridgeError('ORIGIN_DENIED', 'User denied origin access')
  }
  const refreshed = await getTab(tab.id)
  const refreshedOrigin = tabOrigin(refreshed)
  if (!exactOriginMatches(origin, refreshedOrigin)) throw new BridgeError('TAB_STALE', 'Tab origin changed while sharing')
  const tabKey = getTabKey(tab.id)
  const grant = createUserShareGrant({ origin: refreshedOrigin, capabilities: ['read', 'interact'] })
  state.grants.set(grant.grantId, grant)
  state.sharedTabs.set(tabKey, {
    tabKey,
    tabId: tab.id,
    windowId: refreshed.windowId,
    title: refreshed.title,
    url: refreshed.url,
    origin: refreshedOrigin,
    grantId: grant.grantId,
    sharedAt: Date.now(),
  })
  await broadcastStatus()
  return { tabKey, origin: refreshedOrigin, title: refreshed.title }
}

async function captureSelectionForActive() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  if (!tab || tab.id === undefined) throw new BridgeError('TAB_STALE', 'No active tab is available')
  const tabKey = getTabKey(tab.id)
  const shared = state.sharedTabs.get(tabKey)
  if (!shared) throw new BridgeError('ORIGIN_GRANT_REQUIRED', '请先共享当前标签')
  let lease = [...state.leases.values()].find(candidate => state.leaseTabs.get(candidate.leaseId) === tab.id && isLeaseActive(candidate))
  const temporary = !lease
  if (!lease) {
    const origin = tabOrigin(await getTab(tab.id))
    requireGrant(origin, 'read')
    lease = createLease({
      tabKey,
      browserId: state.identity.browserId,
      sessionId: `sidepanel-${randomId('selection')}`,
      owner: 'user',
      origin,
      capabilities: ['read'],
      ttlMs: 30_000,
    })
    state.leases.set(lease.leaseId, lease)
    state.leaseTabs.set(lease.leaseId, tab.id)
  }
  try {
    await ensureContentScript(tab.id, lease)
    const response = await sendContent(tab.id, 'dsh.content.captureSelection', lease)
    return { tabKey, text: response.text, truncated: Boolean(response.truncated) }
  } finally {
    if (temporary) await revokeLease(lease.leaseId, 'release')
  }
}

async function stopAll() {
  const leaseIds = [...state.leases.keys()]
  for (const leaseId of leaseIds) await revokeLease(leaseId, 'revoke')
  await state.cdp.detachAll()
  for (const shared of state.sharedTabs.values()) state.grants.delete(shared.grantId)
  state.sharedTabs.clear()
  for (const [grantId, grant] of state.grants) {
    if (grant.scope !== 'user-persistent') state.grants.delete(grantId)
  }
  state.snapshots.clear()
  state.contentContexts.clear()
  await savePolicy()
  await broadcastStatus()
  return { stopped: true }
}

async function withActionLock(leaseId, operation) {
  const prior = state.actionLocks.get(leaseId) || Promise.resolve()
  let release
  const gate = new Promise(resolve => { release = resolve })
  const tail = prior.then(() => gate)
  state.actionLocks.set(leaseId, tail)
  await prior
  try {
    return await operation()
  } finally {
    release()
    if (state.actionLocks.get(leaseId) === tail) state.actionLocks.delete(leaseId)
  }
}

async function requireLease(data, capability, expectedOrigin) {
  assertPlainObject(data)
  assertString(data.leaseId, 'data.leaseId')
  assertSafeInteger(data.fence, 'data.fence', { min: 1 })
  const lease = state.leases.get(data.leaseId)
  if (!lease) throw new BridgeError('LEASE_NOT_FOUND', 'Tab lease was not found')
  const tabId = state.leaseTabs.get(lease.leaseId)
  if (tabId === undefined) throw new BridgeError('LEASE_NOT_FOUND', 'Tab lease has no live tab')
  const tab = await getTab(tabId)
  const origin = tabOrigin(tab)
  validateLeaseCommand(lease, { leaseId: data.leaseId, fence: data.fence, origin, capability }, Date.now())
  if (expectedOrigin !== undefined && !exactOriginMatches(expectedOrigin, origin)) {
    throw new BridgeError('ORIGIN_DENIED', 'Expected origin does not match the current tab')
  }
  return { lease, tabId, tab, origin }
}

async function ensureContentScript(tabId, lease) {
  const context = state.contentContexts.get(tabId)
  if (context?.leaseId === lease.leaseId && context.fence === lease.fence) return
  try {
    await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      files: ['src/content/dsh-content.js'],
      world: 'ISOLATED',
      injectImmediately: true,
    })
  } catch (error) {
    throw new BridgeError('CDP_COMMAND_FAILED', `Content script injection failed: ${error?.message || error}`)
  }
  const pong = await sendContent(tabId, 'dsh.content.ping', lease)
  if (!pong?.pong) throw new BridgeError('INTERNAL', 'Content script ping failed')
  state.contentContexts.set(tabId, { leaseId: lease.leaseId, fence: lease.fence, frameId: 0 })
}

async function sendContent(tabId, type, lease, extra = {}) {
  const requestId = randomId('content')
  let response
  try {
    response = await chrome.tabs.sendMessage(tabId, {
      type,
      requestId,
      leaseId: lease.leaseId,
      fence: lease.fence,
      ...extra,
    }, { frameId: 0 })
  } catch (error) {
    throw new BridgeError('SNAPSHOT_EXPIRED', `Content script is unavailable: ${error?.message || error}`)
  }
  if (!response || response.type !== 'dsh.content.result' || response.requestId !== requestId) {
    throw new BridgeError('INTERNAL', 'Invalid content script response')
  }
  if (!response.ok) {
    const protocolError = response.error || {}
    throw new BridgeError(protocolError.code || 'INTERNAL', protocolError.message || 'Content script failed', {
      retryable: Boolean(protocolError.retryable),
      details: protocolError.details,
    })
  }
  return response.data
}

async function removeContentScript(tabId) {
  const context = state.contentContexts.get(tabId)
  if (!context) return
  try {
    await chrome.tabs.sendMessage(tabId, {
      type: 'dsh.content.stopControl',
      requestId: randomId('content'),
      leaseId: context.leaseId,
      fence: context.fence,
    }, { frameId: 0 })
  } catch {
    // Tab may already be navigating or closed.
  }
  state.contentContexts.delete(tabId)
}

function clearSnapshotsForLease(leaseId) {
  for (const [snapshotId, snapshot] of state.snapshots) {
    if (snapshot.leaseId === leaseId) state.snapshots.delete(snapshotId)
  }
}

function clearSnapshotsForTab(tabId) {
  const leaseIds = new Set()
  for (const [leaseId, candidateTabId] of state.leaseTabs) if (candidateTabId === tabId) leaseIds.add(leaseId)
  for (const [snapshotId, snapshot] of state.snapshots) if (leaseIds.has(snapshot.leaseId)) state.snapshots.delete(snapshotId)
}

async function finalizeLease(lease, finalState) {
  const tabId = state.leaseTabs.get(lease.leaseId)
  if (tabId !== undefined) {
    try { await state.cdp.detach(tabId) } catch { /* best effort */ }
    await removeContentScript(tabId)
  }
  clearSnapshotsForLease(lease.leaseId)
  state.leases.delete(lease.leaseId)
  state.leaseTabs.delete(lease.leaseId)
  state.snapshotRevisions.delete(lease.leaseId)
  if (finalState) {
    // Terminal leases are deliberately not retained: tab ids and fences must never be resurrected after restart.
  }
}

async function revokeLease(leaseId, event = 'revoke') {
  const lease = state.leases.get(leaseId)
  if (!lease) return
  let next
  try {
    next = transitionLease(lease, event)
  } catch {
    next = expireIfNeeded(lease) || lease
  }
  await finalizeLease(next, next.state)
  await broadcastStatus()
}

function touchLeases() {
  const now = Date.now()
  for (const [leaseId, lease] of state.leases) {
    if (!isLeaseActive(lease, now)) continue
    state.leases.set(leaseId, heartbeatLease(lease, now, LIMITS.leaseTtlMs))
  }
}

async function expireLeases() {
  const now = Date.now()
  for (const [leaseId, lease] of [...state.leases]) {
    const expired = expireIfNeeded(lease, now)
    if (expired !== lease) await finalizeLease(expired, 'expired')
  }
  await broadcastStatus()
}

function idempotencyKey(sessionId, callId, method, tabKey) {
  return `${sessionId || ''}:${callId || ''}:${method}:${tabKey || ''}`
}

function getIdempotent(key) {
  const entry = state.idempotency.get(key)
  if (!entry) return null
  if (entry.expiresAt <= Date.now()) {
    state.idempotency.delete(key)
    return null
  }
  return entry.value
}

function setIdempotent(key, value) {
  state.idempotency.set(key, { value, expiresAt: Date.now() + 5 * 60_000 })
}

async function claimTab(data, params) {
  assertPlainObject(data)
  assertString(data.browserId, 'data.browserId')
  assertString(data.tabKey, 'data.tabKey')
  assertString(data.expectedOrigin, 'data.expectedOrigin')
  const requestedCapabilities = validateCapabilities(data.requestedCapabilities)
  if (requestedCapabilities.some(capability => ['upload', 'download', 'fullCdp'].includes(capability))) {
    throw new BridgeError('CAPABILITY_DENIED', 'P1 does not grant upload, download, or full CDP')
  }
  if (data.browserId !== state.identity.browserId) throw new BridgeError('TAB_STALE', 'Browser identity does not match')
  if (!params.sessionId) throw new BridgeError('INVALID_MESSAGE', 'sessionId is required for tabs.claim')
  const key = idempotencyKey(params.sessionId, params.callId, 'tabs.claim', data.tabKey)
  const cached = getIdempotent(key)
  if (cached) return cached
  const shared = state.sharedTabs.get(data.tabKey)
  if (!shared) throw new BridgeError('TAB_STALE', 'Tab is not user-shared')
  const tab = await getTab(shared.tabId)
  const origin = tabOrigin(tab)
  if (!exactOriginMatches(origin, data.expectedOrigin)) throw new BridgeError('TAB_STALE', 'Tab origin changed since listing')
  for (const active of state.leases.values()) {
    if (state.leaseTabs.get(active.leaseId) === tab.id && isLeaseActive(active)) {
      throw new BridgeError('TAB_BUSY', 'Tab already has an active lease')
    }
  }
  if (data.approvalGrant !== undefined) {
    if (data.approvalGrant.tabKey !== data.tabKey) throw new BridgeError('APPROVAL_MISMATCH', 'Approval grant is bound to a different tab')
    await state.approvals.consume(data.approvalGrant, {
      method: 'tabs.claim',
      sessionId: params.sessionId,
      callId: params.callId,
      expectedOrigin: data.expectedOrigin,
      requestedCapabilities,
      data,
    })
  } else {
    for (const capability of requestedCapabilities) requireGrant(origin, capability)
  }
  const lease = createLease({
    tabKey: data.tabKey,
    browserId: data.browserId,
    sessionId: params.sessionId,
    owner: 'dsh',
    origin,
    capabilities: requestedCapabilities,
    ttlMs: LIMITS.leaseTtlMs,
  })
  state.leases.set(lease.leaseId, lease)
  state.leaseTabs.set(lease.leaseId, tab.id)
  const result = { lease }
  setIdempotent(key, result)
  await broadcastStatus()
  return result
}

async function navigateTab(data) {
  const { lease, tabId, origin: currentOrigin } = await requireLease(data, 'navigate')
  if (data.expectedOrigin !== undefined && !exactOriginMatches(data.expectedOrigin, currentOrigin)) {
    throw new BridgeError('ORIGIN_DENIED', 'Expected origin does not match the current tab')
  }
  const url = validateHttpUrl(data.url).href
  const targetOrigin = normalizeOrigin(url)
  if (!targetOrigin) throw new BridgeError('ORIGIN_DENIED', 'Navigation target is not an exact HTTP(S) origin')
  if (data.targetOrigin !== undefined && !exactOriginMatches(data.targetOrigin, targetOrigin)) {
    throw new BridgeError('ORIGIN_DENIED', 'targetOrigin does not match the navigation URL')
  }
  if (!exactOriginMatches(targetOrigin, lease.origin)) {
    if (data.approvalGrant !== undefined) {
      if (data.approvalGrant.tabKey !== lease.tabKey || data.approvalGrant.leaseId !== lease.leaseId) {
        throw new BridgeError('APPROVAL_MISMATCH', 'Approval grant is bound to a different tab or lease')
      }
      await state.approvals.consume(data.approvalGrant, {
        method: 'tabs.navigate',
        sessionId: lease.sessionId,
        callId: data.approvalGrant.callId,
        expectedOrigin: targetOrigin,
        requestedCapabilities: ['navigate'],
        data,
      })
    } else {
      requireGrant(targetOrigin, 'navigate')
    }
  }
  return withActionLock(lease.leaseId, async () => {
    state.navigationIntents.set(tabId, targetOrigin)
    try {
      await chrome.tabs.update(tabId, { url })
      const deadline = Date.now() + 10_000
      let tab
      while (Date.now() < deadline) {
        await delay(80)
        tab = await getTab(tabId)
        if (tab.status === 'complete') break
      }
      const finalOrigin = tabOrigin(tab)
      if (!exactOriginMatches(finalOrigin, targetOrigin)) {
        throw new BridgeError('ORIGIN_DENIED', 'Navigation redirected to a different origin')
      }
      const next = transitionLease(state.leases.get(lease.leaseId) || lease, 'navigate')
      next.origin = finalOrigin
      state.leases.set(next.leaseId, next)
      clearSnapshotsForLease(next.leaseId)
      state.snapshotRevisions.set(next.leaseId, 0)
      await broadcastStatus()
      return { lease: next }
    } finally {
      state.navigationIntents.delete(tabId)
    }
  })
}

function axNodesToSnapshotNodes(axTree) {
  const nodes = []
  for (const axNode of axTree?.nodes || []) {
    if (!axNode || axNode.ignored) continue
    const role = typeof axNode.role?.value === 'string' ? axNode.role.value : undefined
    if (!role || ['generic', 'none', 'InlineTextBox'].includes(role)) continue
    const name = typeof axNode.name?.value === 'string' ? axNode.name.value : ''
    const attributes = {}
    for (const property of axNode.properties || []) {
      if (['checked', 'disabled', 'editable', 'expanded', 'focusable', 'level', 'modal', 'multiline', 'required', 'selected', 'settable'].includes(property.name)) {
        const value = property?.value?.value
        if (value !== undefined) attributes[property.name] = String(value)
      }
    }
    const candidate = {
      nodeId: `ax-${axNode.backendDOMNodeId || axNode.nodeId || nodes.length + 1}`,
      role,
      name,
      value: typeof axNode.value?.value === 'string' ? axNode.value.value : undefined,
      attributes,
      frameId: '0',
      credential: false,
    }
    candidate.credential = isCredentialNode(candidate)
    nodes.push(candidate)
  }
  return nodes
}

async function snapshotTab(data) {
  const { lease, tabId, origin } = await requireLease(data, 'read')
  await state.cdp.attach(tabId)
  await ensureContentScript(tabId, lease)
  const dom = await sendContent(tabId, 'dsh.content.snapshot', lease)
  const [frameTree, axTree] = await Promise.all([
    state.cdp.send(tabId, 'Page.getFrameTree', {}),
    state.cdp.send(tabId, 'Accessibility.getFullAXTree', {}),
  ])
  const frame = frameTree?.frameTree?.frame || {}
  const frameId = frame.id || '0'
  const loaderId = frame.loaderId || frameId || 'loader-unknown'
  const documentKey = `${frameId}:${loaderId}:${origin}`
  const revision = (state.snapshotRevisions.get(lease.leaseId) || 0) + 1
  state.snapshotRevisions.set(lease.leaseId, revision)
  const domNodes = Array.isArray(dom?.nodes) ? dom.nodes.slice(0, 120) : []
  const axNodes = axNodesToSnapshotNodes(axTree).slice(0, 80)
  const snapshot = createPageSnapshot({
    lease,
    origin,
    documentKey,
    loaderId,
    frameId,
    nodes: [...domNodes, ...axNodes],
    revision,
  })
  state.snapshots.set(snapshot.snapshotId, snapshot)
  return { leaseId: lease.leaseId, fence: lease.fence, snapshot }
}

async function clickTab(data) {
  const { lease, tabId } = await requireLease(data, 'interact')
  const snapshot = assertSnapshot(state.snapshots.get(data.snapshotId), data)
  const node = findSnapshotNode(snapshot, data.nodeId)
  if (!node.bounds) throw new BridgeError('SNAPSHOT_EXPIRED', 'Snapshot node has no actionable bounds')
  return withActionLock(lease.leaseId, async () => {
    await state.cdp.attach(tabId)
    await ensureContentScript(tabId, lease)
    const resolved = await sendContent(tabId, 'dsh.content.resolveNode', lease, { nodeId: data.nodeId })
    if (!resolved?.found || !resolved.hitOk || !resolved.center) {
      throw new BridgeError('SNAPSHOT_EXPIRED', 'Snapshot node is no longer clickable')
    }
    const { x, y } = resolved.center
    await state.cdp.send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
    await state.cdp.send(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
    await delay(30)
    await state.cdp.send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
    return { leaseId: lease.leaseId, fence: lease.fence, accepted: true }
  })
}

async function typeTab(data) {
  const { lease, tabId } = await requireLease(data, 'interact')
  assertString(data.text, 'data.text', { max: LIMITS.maxActionTextChars, allowEmpty: true })
  const snapshot = assertSnapshot(state.snapshots.get(data.snapshotId), data)
  const node = findSnapshotNode(snapshot, data.nodeId)
  if (!['textbox', 'searchbox', 'combobox', 'spinbutton'].includes(node.role)) {
    throw new BridgeError('CAPABILITY_DENIED', 'Snapshot node is not an editable text field')
  }
  return withActionLock(lease.leaseId, async () => {
    await state.cdp.attach(tabId)
    await ensureContentScript(tabId, lease)
    const focused = await sendContent(tabId, 'dsh.content.focusNode', lease, { nodeId: data.nodeId })
    if (!focused?.found || !focused.focusable || !focused.focused || !focused.token) {
      throw new BridgeError('SNAPSHOT_EXPIRED', 'Snapshot node could not be focused safely')
    }
    await state.cdp.send(tabId, 'Input.insertText', { text: data.text })
    const status = await sendContent(tabId, 'dsh.content.focusStatus', lease)
    if (!status?.focused || status.token !== focused.token) {
      throw new BridgeError('CANCELLED', 'Focus changed during text input')
    }
    return { leaseId: lease.leaseId, fence: lease.fence, accepted: true }
  })
}

async function scrollTab(data) {
  const { lease, tabId } = await requireLease(data, 'interact')
  if (data.snapshotId !== undefined) assertSnapshot(state.snapshots.get(data.snapshotId), data)
  const deltaX = data.deltaX === undefined ? 0 : assertFiniteNumber(data.deltaX, 'data.deltaX', { min: -LIMITS.maxScrollDelta, max: LIMITS.maxScrollDelta })
  const deltaY = data.deltaY === undefined ? 0 : assertFiniteNumber(data.deltaY, 'data.deltaY', { min: -LIMITS.maxScrollDelta, max: LIMITS.maxScrollDelta })
  return withActionLock(lease.leaseId, async () => {
    await state.cdp.attach(tabId)
    await ensureContentScript(tabId, lease)
    const viewport = await sendContent(tabId, 'dsh.content.viewport', lease)
    await state.cdp.send(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: Math.max(1, viewport.width / 2),
      y: Math.max(1, viewport.height / 2),
      deltaX,
      deltaY,
    })
    return { leaseId: lease.leaseId, fence: lease.fence, accepted: true }
  })
}

async function screenshotTab(data, params) {
  const { lease, tabId, origin } = await requireLease(data, 'screenshot')
  const format = data.format === 'png' || data.format === 'webp' ? data.format : 'jpeg'
  if (data.fullPage === true) throw new BridgeError('CAPABILITY_DENIED', 'Full-page screenshot is not available in P1')
  await state.cdp.attach(tabId)
  const result = await state.cdp.send(tabId, 'Page.captureScreenshot', {
    format,
    ...(format === 'jpeg' ? { quality: 80 } : {}),
    fromSurface: true,
    captureBeyondViewport: false,
  })
  if (typeof result?.data !== 'string') throw new BridgeError('CDP_COMMAND_FAILED', 'Screenshot returned no image data')
  const bytes = base64ToBytes(result.data)
  if (bytes.byteLength > LIMITS.maxAssetBytes) throw new BridgeError('ASSET_TOO_LARGE', 'Screenshot exceeds the P1 asset limit')
  const mime = format === 'png' ? 'image/png' : format === 'webp' ? 'image/webp' : 'image/jpeg'
  const name = `dsh-screenshot-${Date.now()}.${format === 'png' ? 'png' : format === 'webp' ? 'webp' : 'jpg'}`
  const sha256 = await sha256Hex(bytes)
  const begin = await state.native.request('assets.begin', { name, mime, bytes: bytes.byteLength, sha256, origin, leaseId: lease.leaseId }, params)
  if (typeof begin?.assetId !== 'string') throw new BridgeError('INTERNAL', 'Native host did not return an asset id')
  const chunkSize = 512 * 1024
  for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
    const chunk = bytes.subarray(offset, Math.min(bytes.byteLength, offset + chunkSize))
    const accepted = await state.native.request('assets.chunk', {
      assetId: begin.assetId,
      offset,
      dataBase64: bytesToBase64(chunk),
    }, params)
    if (!accepted?.accepted) throw new BridgeError('INTERNAL', 'Native host rejected an asset chunk')
  }
  const finished = await state.native.request('assets.finish', { assetId: begin.assetId }, params)
  if (!finished?.asset) throw new BridgeError('INTERNAL', 'Native host did not finalize the asset')
  return { asset: finished.asset }
}

async function grantOnce(data, params) {
  assertPlainObject(data)
  const checked = validateApprovalGrant(data.grant)
  if (checked.sessionId !== params.sessionId || checked.callId !== params.callId) {
    throw new BridgeError('APPROVAL_MISMATCH', 'Approval grant is not bound to this session/call')
  }
  if (checked.policyVersion !== state.policyVersion) throw new BridgeError('POLICY_VERSION_MISMATCH', 'Grant policy version does not match')
  if (checked.capabilities.some(capability => ['upload', 'download', 'fullCdp'].includes(capability))) {
    throw new BridgeError('CAPABILITY_DENIED', 'P1 cannot grant upload, download, or full CDP')
  }
  const now = Date.now()
  if (checked.expiresAt <= now) throw new BridgeError('APPROVAL_EXPIRED', 'Approval grant has expired')
  if (state.consumedPolicyGrantIds.has(checked.approvalRequestId)) throw new BridgeError('APPROVAL_REPLAYED', 'Approval grant was already consumed')
  state.consumedPolicyGrantIds.add(checked.approvalRequestId)
  await chrome.storage.session.set({ consumedPolicyGrantIds: [...state.consumedPolicyGrantIds] })
  const consumed = {
    grantId: checked.approvalRequestId,
    origin: checked.origin,
    capabilities: checked.capabilities,
    scope: 'approval-once',
    sessionId: checked.sessionId,
    ...(checked.leaseId ? { leaseId: checked.leaseId } : {}),
    approvalRequestId: checked.approvalRequestId,
    actionHash: checked.actionHash,
    createdAt: checked.createdAt,
    expiresAt: checked.expiresAt,
    singleUse: true,
    policyVersion: checked.policyVersion,
    consumedAt: now,
    consumerId: 'dsh-extension-policy',
    authority: true,
    replayScope: 'shared',
  }
  state.grants.set(consumed.grantId, consumed)
  return { grantId: consumed.grantId, consumed: true }
}

async function revokePolicy(data) {
  assertPlainObject(data)
  if (data.policyVersion !== undefined && data.policyVersion !== state.policyVersion) {
    throw new BridgeError('POLICY_VERSION_MISMATCH', 'Policy version does not match')
  }
  if (data.grantId !== undefined) {
    const grant = state.grants.get(data.grantId)
    state.grants.delete(data.grantId)
    state.persistentGrantIds.delete(data.grantId)
    if (grant) {
      for (const [leaseId, lease] of [...state.leases]) if (exactOriginMatches(lease.origin, grant.origin)) await revokeLease(leaseId, 'revoke')
    }
  } else if (data.origin !== undefined) {
    const origin = normalizeOrigin(data.origin)
    if (!origin) throw new BridgeError('ORIGIN_DENIED', 'Revocation origin must be exact HTTP(S)')
    for (const [grantId, grant] of state.grants) if (exactOriginMatches(grant.origin, origin)) state.grants.delete(grantId)
    for (const [leaseId, lease] of [...state.leases]) if (exactOriginMatches(lease.origin, origin)) await revokeLease(leaseId, 'revoke')
  } else {
    for (const [grantId, grant] of state.grants) if (grant.scope !== 'user-persistent') state.grants.delete(grantId)
    for (const leaseId of [...state.leases.keys()]) await revokeLease(leaseId, 'revoke')
  }
  state.policyVersion += 1
  await savePolicy()
  await broadcastStatus()
  return { policyVersion: state.policyVersion }
}

async function handleNativeRequest(envelope) {
  const validated = getMethodDefinition(envelope.method) ? validateMethodRequest(envelope.method, envelope) : envelope
  const { method, params } = validated
  if (params.connectionId !== state.connectionId) throw new BridgeError('AUTH_FAILED', 'Connection identity does not match')
  if (params.deadlineMs !== undefined && params.deadlineMs <= 0) throw new BridgeError('CANCELLED', 'Request deadline has passed')
  const data = params.data
  if (DEFAULT_DENIED_METHODS.includes(method)) throw new BridgeError('POLICY_DENIED', `${method} is disabled in P1`)
  if (!BUSINESS_METHODS.has(method)) throw new BridgeError('POLICY_DENIED', `Unknown browser bridge method: ${method}`)
  switch (method) {
    case 'browsers.list':
      return { browsers: [browserInfo()] }
    case 'tabs.list':
      return { tabs: await listKnownTabs(data?.sessionId) }
    case 'tabs.claim':
      return claimTab(data, params)
    case 'tabs.release': {
      const { lease } = await requireLease(data)
      const next = releaseLease(lease, 'release')
      await finalizeLease(next, 'released')
      await broadcastStatus()
      return { released: true }
    }
    case 'tabs.navigate':
      return navigateTab(data)
    case 'tabs.snapshot':
      return snapshotTab(data)
    case 'tabs.act':
      if (data.action === 'click') await clickTab(data)
      else if (data.action === 'type') await typeTab(data)
      else if (data.action === 'scroll') await scrollTab(data)
      else throw new BridgeError('POLICY_DENIED', 'Unsupported tab action')
      return { ok: true }
    case 'tabs.click':
      return clickTab(data)
    case 'tabs.type':
      return typeTab(data)
    case 'tabs.scroll':
      return scrollTab(data)
    case 'tabs.screenshot':
      return screenshotTab(data, params)
    case 'tabs.heartbeat': {
      const { lease } = await requireLease(data, 'read')
      const next = heartbeatLease(lease, Date.now(), LIMITS.leaseTtlMs)
      state.leases.set(next.leaseId, next)
      return next
    }
    case 'policy.get':
      return {
        policyVersion: state.policyVersion,
        grants: activeGrants().map(originGrantView),
      }
    case 'policy.grantOnce':
      return grantOnce(data, params)
    case 'policy.revoke':
      return revokePolicy(data)
    case 'sidepanel.submitPrompt': {
      assertPlainObject(data)
      assertString(data.text, 'data.text', { max: 12_000 })
      return state.native.request('sidepanel.submitPrompt', data, params)
    }
    case 'sidepanel.watch':
      return { watching: true }
    default:
      throw new BridgeError('POLICY_DENIED', `Method is not available: ${method}`)
  }
}

async function handleSidepanelMessage(message) {
  assertString(message.requestId, 'requestId')
  switch (message.type) {
    case 'dsh.sidepanel.status':
      return statusPayload()
    case 'dsh.sidepanel.shareActiveTab':
      return shareActiveTab()
    case 'dsh.sidepanel.listSharedTabs':
      return { tabs: await listKnownTabs() }
    case 'dsh.sidepanel.captureSelection':
      return captureSelectionForActive()
    case 'dsh.sidepanel.stopAll':
      return stopAll()
    case 'dsh.sidepanel.submitPrompt':
      assertString(message.text, 'text', { max: 12_000 })
      return state.native.request('sidepanel.submitPrompt', { text: message.text }, { deadlineMs: 30_000 })
    default:
      throw new BridgeError('POLICY_DENIED', 'Unknown side panel request')
  }
}

async function handleContentMessage(message, sender) {
  if (!sender.tab || sender.frameId !== 0 || !Number.isSafeInteger(sender.tab.id)) {
    throw new BridgeError('POLICY_DENIED', 'Content message has no valid tab/frame identity')
  }
  if (typeof message.leaseId !== 'string' || !Number.isSafeInteger(message.fence)) {
    throw new BridgeError('LEASE_REQUIRED', 'Content message is missing lease identity')
  }
  const lease = state.leases.get(message.leaseId)
  if (!lease || state.leaseTabs.get(lease.leaseId) !== sender.tab.id) {
    throw new BridgeError('LEASE_NOT_FOUND', 'Content message lease was not found')
  }
  validateLeaseCommand(lease, { leaseId: message.leaseId, fence: message.fence, capability: 'read' })
  const senderOrigin = normalizeOrigin(sender.url)
  if (!senderOrigin || !exactOriginMatches(senderOrigin, lease.origin)) {
    throw new BridgeError('ORIGIN_DENIED', 'Content frame origin does not match the lease')
  }
  if (message.type === 'dsh.content.focusLost') return { ignored: true }
  if (message.type === 'dsh.content.stopControl') {
    await revokeLease(lease.leaseId, 'revoke')
    return { stopped: true }
  }
  throw new BridgeError('POLICY_DENIED', 'Unsupported content message')
}

async function handleRuntimeMessage(message, sender) {
  if (!message || typeof message !== 'object' || typeof message.type !== 'string') {
    throw new BridgeError('INVALID_MESSAGE', 'Runtime message must be an object with a type')
  }
  if (message.type === 'dsh.sidepanel.statusChanged') return { ignored: true }
  if (message.type.startsWith('dsh.sidepanel.')) {
    if (sender.id !== chrome.runtime.id || sender.tab !== undefined || !sender.url?.startsWith(chrome.runtime.getURL('src/sidepanel/'))) {
      throw new BridgeError('POLICY_DENIED', 'Side panel message sender is not trusted')
    }
    return handleSidepanelMessage(message)
  }
  if (message.type.startsWith('dsh.content.')) return handleContentMessage(message, sender)
  throw new BridgeError('POLICY_DENIED', 'Unknown runtime message type')
}

function registerListeners() {
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    handleRuntimeMessage(message, sender)
      .then(data => sendResponse({ ok: true, data }))
      .catch(error => sendResponse({ ok: false, error: asBridgeError(error).toProtocolError() }))
    return true
  })

  chrome.runtime.onStartup.addListener(() => { void bootstrap() })
  chrome.runtime.onInstalled.addListener(() => { void bootstrap() })
  chrome.runtime.onSuspend.addListener(() => { if (state.native) void state.native.goodbye() })

  chrome.action.onClicked.addListener(async tab => {
    try {
      if (tab.id !== undefined) await chrome.sidePanel.open({ tabId: tab.id })
      await broadcastStatus()
    } catch (error) {
      console.warn('Unable to open DSH Browser Bridge side panel', asBridgeError(error).code)
    }
  })

  chrome.alarms.onAlarm.addListener(alarm => {
    if (alarm.name === 'dsh-browser-watchdog') {
      void expireLeases()
      if (!state.native?.port) state.native?.connect()
    }
  })

  chrome.tabs.onRemoved.addListener(tabId => {
    state.tabEpochs.delete(tabId)
    state.navigationIntents.delete(tabId)
    clearSnapshotsForTab(tabId)
    for (const [leaseId, candidateTabId] of [...state.leaseTabs]) {
      if (candidateTabId === tabId) {
        state.leases.delete(leaseId)
        state.leaseTabs.delete(leaseId)
        state.snapshotRevisions.delete(leaseId)
      }
    }
    for (const [tabKey, shared] of state.sharedTabs) if (shared.tabId === tabId) state.sharedTabs.delete(tabKey)
    void broadcastStatus()
  })

  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    const known = state.tabEpochs.has(tabId)
      || [...state.leaseTabs.values()].includes(tabId)
      || [...state.sharedTabs.values()].some(shared => shared.tabId === tabId)
    if (!known) return
    const tabKey = getTabKey(tabId)
    const shared = state.sharedTabs.get(tabKey)
    if (shared && (changeInfo.title !== undefined || changeInfo.url !== undefined)) {
      shared.title = tab.title
      shared.url = tab.url
      if (changeInfo.url !== undefined) {
        const origin = normalizeOrigin(tab.url)
        if (origin) shared.origin = origin
      }
    }
    if (changeInfo.status === 'loading' || changeInfo.url !== undefined) clearSnapshotsForTab(tabId)
    if (changeInfo.url !== undefined) {
      const nextOrigin = normalizeOrigin(tab.url)
      for (const [leaseId, lease] of [...state.leases]) {
        if (state.leaseTabs.get(leaseId) !== tabId || !isLeaseActive(lease)) continue
        const intended = state.navigationIntents.get(tabId)
        if (nextOrigin && intended && exactOriginMatches(nextOrigin, intended)) continue
        if (!nextOrigin || !exactOriginMatches(nextOrigin, lease.origin)) void revokeLease(leaseId, 'revoke')
      }
    }
    void broadcastStatus()
  })

  chrome.tabs.onActivated.addListener(() => { void broadcastStatus() })
}

async function bootstrap() {
  if (state.bootstrapped) return
  state.bootstrapped = true
  try {
    await loadIdentity()
  state.cdp = new CdpBroker({
    onDetach: tabId => {
      for (const [leaseId, candidateTabId] of [...state.leaseTabs]) {
        if (candidateTabId === tabId) void revokeLease(leaseId, 'revoke')
      }
    },
    onEvent: (tabId, source, method, params) => {
      if (method === 'Page.frameNavigated' && params?.frame?.parentId === undefined) {
        clearSnapshotsForTab(tabId)
        const origin = normalizeOrigin(params?.frame?.url)
        for (const [leaseId, lease] of [...state.leases]) {
          if (state.leaseTabs.get(leaseId) === tabId && origin && !exactOriginMatches(origin, lease.origin)) {
            void revokeLease(leaseId, 'revoke')
          }
        }
      }
    },
  })
  state.native = new NativeMessagingClient({
    identity: state.identity,
    onState: nativeState => {
      state.nativeState = nativeState
      void broadcastStatus()
    },
    onReady: ({ connectionId, limits }) => {
      state.connectionId = connectionId
      state.policyVersion = Math.max(state.policyVersion, 1)
      void broadcastStatus()
    },
    onDisconnect: async () => {
      for (const leaseId of [...state.leases.keys()]) await revokeLease(leaseId, 'revoke')
      await state.cdp.detachAll()
      state.snapshots.clear()
      state.contentContexts.clear()
      await broadcastStatus()
    },
    onHeartbeat: () => touchLeases(),
    onRequest: envelope => handleNativeRequest(envelope),
    onNotification: notification => {
      if (notification.method === 'lease.revoked' && typeof notification.params?.data?.leaseId === 'string') {
        void revokeLease(notification.params.data.leaseId, 'revoke')
      }
      if (notification.method === 'policy.changed') {
        void loadPolicy().then(broadcastStatus)
      }
      if (notification.method === 'sidepanel.status') void broadcastStatus()
    },
  })
  await chrome.alarms.create('dsh-browser-watchdog', { periodInMinutes: 0.5 })
  state.native.connect()
  await broadcastStatus()
  } catch (error) {
    state.bootstrapped = false
    console.error('DSH Browser Bridge bootstrap failed', asBridgeError(error).code)
  }
}

registerListeners()
void bootstrap()
