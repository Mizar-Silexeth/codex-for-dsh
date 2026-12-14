import { createHash } from 'node:crypto'
import { ERROR_CODES, HostError, fail, publicErrorMessage } from './errors.js'

export const WS_PATH = '/agent-browser/ws'
export const MAX_CLIENT_MESSAGE_BYTES = 64 * 1024
export const MAX_SCREENCAST_FRAME_BYTES = 4 * 1024 * 1024
export const MAX_WS_BUFFERED_BYTES = 8 * 1024 * 1024
export const FRAME_ACK_TIMEOUT_MS = 5_000
export const SNAPSHOT_TTL_MS = 30_000
export const MAX_SNAPSHOT_NODES = 200
export const MAX_SNAPSHOT_CANDIDATES = MAX_SNAPSHOT_NODES * 5
export const MAX_SNAPSHOT_CHARS = 20_000
/**
 * 差量闸 · 差分交付的**字节双闸**（替代"变更条数"闸作为判据）——来源标签必须是**发布线里存在的账**。
 *
 *   `internal-ledger` = 1000 B 地板与 7/10 比率帽出自**本仓逆向线自己的台账**：
 *   本仓之外的逆向台账` §S4·M-401
 *   （两个上游靶版本在合成树沙箱里的实测标定；**不是** Codex 发货文档里的常数）。
 *   M-401 的双闸合取语义（行内留全，防止"查无此据"）：
 *     出 diff ⇔ ( 新全量渲染字节 − 差量渲染字节 ≥ 1000 )   # 闸①，含等号；基线 = **新树**全量
 *             ∧ ( 10 × 差量字节 ≤ 7 × 全量字节 )            # 闸②，差量 ≤ 全量 70%
 *   标定形状：闸① 四档翻转全在"省 1000"（低一档省 999 ⇒ 全量）；闸② 夹逼在 48970/49160
 *   之间（省 > 2100 仍被比率腿拦回）⇒ 两条闸各被反例钉过，**失败面是双向的**，单闸不可用。
 *   ⚑ 为什么不是 `reference-calibrated`：Codex 侧的阈值语义至今**未关账**
 *   （上游研究终稿的阈值一节 已把“600 行”这一猜测值打回，且判的是"行"不是"字节"）
 *   ——给一个"参照件从未公布"的数贴"参照件标定"的标签 = 查无此据。台账里它们是实测标定；
 *   借的是**本方测量到的形状**，DSH 自己的真页分布尚未标定（OP-03）⇒ 必须可配置、必须先
 *   `gateMode:'shadow'` 记一批账。
 *
 *   `dsh-engineering` = 下面那条 `DIFFERENCE_COUNT_BUDGET.limit`（32 条变更）是 DSH 侧自定的
 *   工程闸门。它**不是参照件的常数**——把它读成"Codex 的数"就是本表要拦的那类错误。
 *   换成字节闸之后它退成兼容路径（`gateMode:'count'`，默认），供现网零变更与影子对照使用。
 */
export const DIFFERENCE_BYTE_GATE = Object.freeze({
  floorBytes: 1000,
  ratioNumerator: 7,
  ratioDenominator: 10,
  source: 'internal-ledger',
})
export const DIFFERENCE_COUNT_BUDGET = Object.freeze({ limit: 32, source: 'dsh-engineering' })
/** 差量闸的三种模式：判决来源；'shadow' 只记账不改判。 */
export const DIFFERENCE_GATE_MODES = Object.freeze(['count', 'byte', 'shadow'])
export const MAX_TEXT_INPUT_CHARS = 20_000
export const NAVIGATION_TIMEOUT_MS = 60_000

export const DEFAULT_CAPABILITIES = Object.freeze({
  back: false,
  forward: false,
  websocketPolicy: 'UNVER',
  crashScope: 'session',
})

const METADATA_HOSTNAMES = new Set([
  'metadata.google.internal',
  'metadata.google',
  'instance-data',
  'metadata.azure.internal',
])

function ipv4Number(hostname) {
  const parts = hostname.split('.')
  if (parts.length !== 4 || parts.some(part => !/^\d{1,3}$/u.test(part))) return null
  const values = parts.map(Number)
  if (values.some(value => value < 0 || value > 255)) return null
  return ((values[0] << 24) >>> 0) + (values[1] << 16) + (values[2] << 8) + values[3]
}

function isPrivateIpv4(hostname) {
  const value = ipv4Number(hostname)
  if (value === null) return false
  const a = (value >>> 24) & 255
  const b = (value >>> 16) & 255
  const c = (value >>> 8) & 255
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  if (a === 198 && b === 51 && c === 100) return true
  if (a === 203 && b === 0 && c === 113) return true
  if (a >= 224) return true
  return value === 0xA8_63_81_10 >>> 0
    || value === 0x64_64_64_C8 >>> 0
    || value === 0xA9_FE_A9_FE >>> 0
    || value === 0xA9_FE_AA_02 >>> 0
}

function parseIpv6(hostname) {
  let value = hostname.toLowerCase().replace(/^\[|\]$/gu, '')
  if (value.includes('%')) return null
  let embeddedIpv4
  const lastColon = value.lastIndexOf(':')
  if (value.includes('.', lastColon + 1)) {
    const ipv4 = value.slice(lastColon + 1)
    const number = ipv4Number(ipv4)
    if (number === null) return null
    embeddedIpv4 = number
    value = `${value.slice(0, lastColon + 1)}${(number >>> 16).toString(16)}:${(number & 0xffff).toString(16)}`
  }
  const halves = value.split('::')
  if (halves.length > 2) return null
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  if (left.some(part => !/^[0-9a-f]{1,4}$/u.test(part)) || right.some(part => !/^[0-9a-f]{1,4}$/u.test(part))) return null
  if (halves.length === 1 && left.length !== 8) return null
  const missing = 8 - left.length - right.length
  if (halves.length === 2 && missing < 1) return null
  const parts = [...left, ...Array.from({ length: halves.length === 2 ? missing : 0 }, () => '0'), ...right]
  if (parts.length !== 8) return null
  return { parts: parts.map(part => Number.parseInt(part, 16)), embeddedIpv4 }
}

function isPrivateIpv6(hostname) {
  const parsed = parseIpv6(hostname)
  if (!parsed) return true
  if (parsed.embeddedIpv4 !== undefined && isPrivateIpv4(`${parsed.embeddedIpv4 >>> 24}.${(parsed.embeddedIpv4 >>> 16) & 255}.${(parsed.embeddedIpv4 >>> 8) & 255}.${parsed.embeddedIpv4 & 255}`)) return true
  const [first, second] = parsed.parts
  if (first === 0 && second === 0 && parsed.parts.slice(2, 5).every(part => part === 0) && parsed.parts[5] === 0xffff) {
    const embedded = ((parsed.parts[6] << 16) >>> 0) + parsed.parts[7]
    if (isPrivateIpv4(`${embedded >>> 24}.${(embedded >>> 16) & 255}.${(embedded >>> 8) & 255}.${embedded & 255}`)) return true
  }
  if (first === 0 && second === 0 && parsed.parts.slice(2, 7).every(part => part === 0) && (parsed.parts[7] === 0 || parsed.parts[7] === 1)) return true
  if ((first & 0xfe00) === 0xfc00) return true
  if ((first & 0xffc0) === 0xfe80) return true
  if ((first & 0xff00) === 0xff00) return true
  if (first === 0x2001 && second === 0x0db8) return true
  if (first === 0x2001 && (second & 0xfff0) === 0x0010) return true
  return false
}

export function isPrivateAddress(input) {
  const hostname = String(input ?? '').toLowerCase().replace(/^\[|\]$/gu, '')
  if (hostname.includes(':')) return isPrivateIpv6(hostname)
  return isPrivateIpv4(hostname)
}

export function isPrivateNetworkUrl(input) {
  let url
  try {
    url = new URL(input)
  } catch {
    return true
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return true
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/gu, '').replace(/\.$/u, '')
  if (METADATA_HOSTNAMES.has(hostname)) return true
  return isPrivateAddress(hostname)
}

export function redactUrl(input) {
  if (typeof input !== 'string' || input.length === 0) return 'about:blank'
  try {
    const url = new URL(input)
    url.username = ''
    url.password = ''
    url.search = ''
    url.hash = ''
    return url.href
  } catch {
    return input.split(/[?#]/u, 1)[0] || 'about:blank'
  }
}

const MOUSE_BUTTONS = new Set(['none', 'left', 'right', 'middle'])
const MOUSE_ACTIONS = new Set(['move', 'down', 'up', 'press', 'release', 'click'])
const KEY_ACTIONS = new Set(['down', 'up', 'press'])

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function exactKeys(value, required, optional = []) {
  if (!isRecord(value)) fail(ERROR_CODES.INVALID_ARGUMENT, 'Expected an object')
  const allowed = new Set([...required, ...optional])
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) fail(ERROR_CODES.INVALID_ARGUMENT, `Unknown field: ${key}`)
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) fail(ERROR_CODES.INVALID_ARGUMENT, `Missing field: ${key}`)
  }
  return value
}

function string(value, name, maxLength = 4096) {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
    fail(ERROR_CODES.INVALID_ARGUMENT, `${name} must be a non-empty string of at most ${maxLength} characters`)
  }
  return value
}

function finite(value, name, min = -1_000_000, max = 1_000_000) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    fail(ERROR_CODES.INVALID_ARGUMENT, `${name} must be a finite number in [${min}, ${max}]`)
  }
  return value
}

function modifiers(value) {
  if (value === undefined) return 0
  if (!Number.isInteger(value) || value < 0 || value > 255) {
    fail(ERROR_CODES.INVALID_ARGUMENT, 'modifiers must be an integer in [0, 255]')
  }
  return value
}

/**
 * A′ 重造（2026-12-13，任务书 B/B2「功能第一、零误伤」）：
 * DNS 绝对名（主机名带根尾点，如内网 AD 常用的 `ad.corp.`）与不带尾点写法**是同一个站**，
 * 必须算成同一个 origin —— 旧 A′ 用 `hostname.endsWith('.')` **无条件拒绝**，把黑名单绕过关掉了，
 * 代价是合法 FQDN 一起被挡（红杆 d25/N-1 实测 code=ORIGIN_DENIED）。
 *
 * 尺（只此一条，两处比较共用，避免"originOf 归一 / 闸口不归一"的口径分叉）：
 *   · 只剥**一个**根尾点；
 *   · 剥完为空（`.`）或仍有尾点（`x.com..`）⇒ null，调用方 fail-closed —— 归一化不是放宽；
 *   · IPv6 的 `[::1]` 形不带尾点，原样返回（URL 规范在 new URL 处已把 IPv4 的 `127.0.0.1.` 解析回 127.0.0.1）。
 */
export function normalizeHostname(hostname) {
  const value = String(hostname ?? '').toLowerCase()
  if (!value) return null
  if (!value.endsWith('.')) return value
  const stripped = value.slice(0, -1)
  if (!stripped || stripped.endsWith('.') || stripped.includes('.' + '.') || stripped.startsWith('.')) return null
  return stripped
}

/** 把已解析的 URL 归一化成 origin 串；主机名非法（剥空/双尾点）⇒ null。
 *  经 URL 自己的 hostname setter 回写后再取 origin/href：端口、IPv6 中括号、query、hash
 *  全部由 URL 规范负责序列化（实测：`https://x.com.:8443/p` → host 改写后 href `https://x.com:8443/p`）。 */
function normalizeUrl(url) {
  const hostname = normalizeHostname(url.hostname)
  if (hostname === null) return null
  if (hostname !== url.hostname) url.hostname = hostname
  return url.origin
}

export function originOf(input) {
  let url
  try {
    url = new URL(input)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (url.username || url.password) return null
  // 归一化而非拒绝：`https://x.com.` 与 `https://x.com` 必须算同一个 origin，
  // 否则 blockedOrigins 的串相等判定会被尾点绕过（第 85 轮 A′ 关的就是这个洞）。
  return normalizeUrl(url)
}

export function validateNavigationUrl(input, blockedOrigins = [], { blockPrivateNetwork = true, allowedPrivateOrigins = [] } = {}) {
  const raw = string(input, 'url', 8192)
  let url
  try {
    url = new URL(raw)
  } catch {
    fail(ERROR_CODES.ORIGIN_DENIED, 'Navigation URL is invalid')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    fail(ERROR_CODES.ORIGIN_DENIED, 'Only HTTP(S) navigation is allowed')
  }
  if (url.username || url.password) fail(ERROR_CODES.ORIGIN_DENIED, 'Credentials in URLs are not allowed')
  // 同上：闸门本体不走 originOf，所以归一化必须在这里也做一次（只改 originOf 不生效）。
  // 回写 hostname 之后 `url.href`/`url.origin` 已是正常写法 ⇒ approvedOrigins 内同一站只有一份身份串。
  const origin = normalizeUrl(url)
  if (origin === null) fail(ERROR_CODES.ORIGIN_DENIED, 'Navigation URL hostname is not a valid absolute DNS name')
  if (blockedOrigins.some(blocked => originOf(blocked) === origin)) {
    fail(ERROR_CODES.NAVIGATION_BLOCKED, 'Navigation to the DSH application origin is blocked')
  }
  if (blockPrivateNetwork && isPrivateNetworkUrl(url) && !allowedPrivateOrigins.includes(origin)) {
    fail(ERROR_CODES.ORIGIN_DENIED, 'Navigation to a private or metadata address is blocked')
  }
  return { url: url.href, origin }
}

export function navigationActionHash(sessionId, origin) {
  const digest = createHash('sha256')
    .update('agent-browser.navigate\0', 'utf8')
    .update(sessionId, 'utf8')
    .update('\0', 'utf8')
    .update(origin, 'utf8')
    .digest('hex')
  return `sha256:${digest}`
}

export function validateApprovalToken(token, { sessionId, origin }) {
  if (token === undefined || token === null) return null
  exactKeys(
    token,
    ['approvalRequestId', 'sessionId', 'origin', 'actionHash', 'nonce', 'expiresAt', 'singleUse'],
  )
  const approvalRequestId = string(token.approvalRequestId, 'approvalRequestId', 1024)
  const tokenSessionId = string(token.sessionId, 'sessionId', 1024)
  const tokenOrigin = string(token.origin, 'origin', 2048)
  const actionHash = string(token.actionHash, 'actionHash', 128)
  const nonce = string(token.nonce, 'nonce', 1024)
  if (!Number.isSafeInteger(token.expiresAt) || token.expiresAt <= 0) {
    fail(ERROR_CODES.INVALID_ARGUMENT, 'expiresAt must be a positive safe integer')
  }
  if (token.singleUse !== true) fail(ERROR_CODES.INVALID_ARGUMENT, 'singleUse must be true')
  if (tokenSessionId !== sessionId) fail(ERROR_CODES.APPROVAL_MISMATCH, 'Approval session does not match')
  if (originOf(tokenOrigin) !== origin) fail(ERROR_CODES.APPROVAL_MISMATCH, 'Approval origin does not match')
  if (actionHash !== navigationActionHash(sessionId, origin)) {
    fail(ERROR_CODES.APPROVAL_MISMATCH, 'Approval action hash does not match')
  }
  if (nonce.length < 16) fail(ERROR_CODES.INVALID_ARGUMENT, 'Approval nonce must contain at least 16 characters')
  return Object.freeze({ ...token, approvalRequestId, sessionId: tokenSessionId, origin: tokenOrigin, actionHash, nonce })
}

export function validateMouseEvent(event) {
  exactKeys(event, ['kind', 'action', 'x', 'y'], ['button', 'buttons', 'clickCount', 'modifiers'])
  if (event.kind !== 'mouse') fail(ERROR_CODES.INVALID_ARGUMENT, 'event.kind must be mouse')
  if (!MOUSE_ACTIONS.has(event.action)) fail(ERROR_CODES.INVALID_ARGUMENT, 'Unsupported mouse action')
  const button = event.button ?? 'none'
  if (!MOUSE_BUTTONS.has(button)) fail(ERROR_CODES.INVALID_ARGUMENT, 'Unsupported mouse button')
  if (event.buttons !== undefined && (!Number.isInteger(event.buttons) || event.buttons < 0 || event.buttons > 7)) {
    fail(ERROR_CODES.INVALID_ARGUMENT, 'buttons must be an integer bitmask in [0, 7]')
  }
  const clickCount = event.clickCount ?? (event.action === 'move' ? 0 : 1)
  const minimumClickCount = event.action === 'move' ? 0 : 1
  if (!Number.isInteger(clickCount) || clickCount < minimumClickCount || clickCount > 3) {
    fail(ERROR_CODES.INVALID_ARGUMENT, `clickCount must be an integer in [${minimumClickCount}, 3]`)
  }
  return {
    kind: 'mouse',
    action: event.action,
    x: finite(event.x, 'x', 0, 16_384),
    y: finite(event.y, 'y', 0, 16_384),
    button: event.action === 'move' && event.buttons === 0 ? 'none' : button,
    ...(event.buttons === undefined ? {} : { buttons: event.buttons }),
    clickCount,
    modifiers: modifiers(event.modifiers),
  }
}

export function validateWheelEvent(event) {
  exactKeys(event, ['kind', 'x', 'y'], ['deltaX', 'deltaY', 'modifiers'])
  if (event.kind !== 'wheel') fail(ERROR_CODES.INVALID_ARGUMENT, 'event.kind must be wheel')
  return {
    kind: 'wheel',
    x: finite(event.x, 'x', 0, 16_384),
    y: finite(event.y, 'y', 0, 16_384),
    deltaX: finite(event.deltaX ?? 0, 'deltaX', -100_000, 100_000),
    deltaY: finite(event.deltaY ?? 0, 'deltaY', -100_000, 100_000),
    modifiers: modifiers(event.modifiers),
  }
}

export function validateKeyEvent(event) {
  exactKeys(event, ['kind', 'action', 'key'], ['code', 'modifiers'])
  if (event.kind !== 'key') fail(ERROR_CODES.INVALID_ARGUMENT, 'event.kind must be key')
  if (!KEY_ACTIONS.has(event.action)) fail(ERROR_CODES.INVALID_ARGUMENT, 'Unsupported key action')
  return {
    kind: 'key',
    action: event.action,
    key: string(event.key, 'key', 64),
    code: event.code === undefined ? undefined : string(event.code, 'code', 64),
    modifiers: modifiers(event.modifiers),
  }
}

export function validateTextEvent(event) {
  exactKeys(event, ['kind', 'text'])
  if (event.kind !== 'text') fail(ERROR_CODES.INVALID_ARGUMENT, 'event.kind must be text')
  if (typeof event.text !== 'string' || event.text.length > MAX_TEXT_INPUT_CHARS) {
    fail(ERROR_CODES.INVALID_ARGUMENT, `text must be a string of at most ${MAX_TEXT_INPUT_CHARS} characters`)
  }
  return { kind: 'text', text: event.text }
}

export function validateInputEvent(event) {
  if (!isRecord(event)) fail(ERROR_CODES.INVALID_ARGUMENT, 'input event must be an object')
  switch (event.kind) {
    case 'mouse': return validateMouseEvent(event)
    case 'wheel': return validateWheelEvent(event)
    case 'key': return validateKeyEvent(event)
    case 'text': return validateTextEvent(event)
    default: return fail(ERROR_CODES.INVALID_ARGUMENT, 'Unsupported input event kind')
  }
}

export function shouldTakeUserControl(event) {
  if (event.kind === 'mouse' && event.action === 'move') {
    if (event.buttons !== undefined) return event.buttons !== 0
    return event.button !== 'none'
  }
  return true
}

export function parseClientMessage(value) {
  if (!isRecord(value)) fail(ERROR_CODES.INVALID_ARGUMENT, 'Client message must be an object')
  switch (value.type) {
    case 'hello':
      exactKeys(value, ['type', 'sessionId'], ['receiveFrames'])
      if (value.receiveFrames !== undefined && typeof value.receiveFrames !== 'boolean') {
        fail(ERROR_CODES.INVALID_ARGUMENT, 'receiveFrames must be a boolean')
      }
      return { type: 'hello', sessionId: string(value.sessionId, 'sessionId', 1024), ...(value.receiveFrames === undefined ? {} : { receiveFrames: value.receiveFrames }) }
    case 'navigate':
      exactKeys(value, ['type', 'url'])
      return { type: 'navigate', url: string(value.url, 'url', 8192) }
    case 'reload':
      exactKeys(value, ['type'])
      return { type: 'reload' }
    case 'back':
    case 'forward':
      exactKeys(value, ['type', 'sessionId'])
      return { type: value.type, sessionId: string(value.sessionId, 'sessionId', 1024) }
    case 'takeControl':
    case 'resumeAgent':
      exactKeys(value, ['type', 'sessionId'])
      return { type: value.type, sessionId: string(value.sessionId, 'sessionId', 1024) }
    case 'input':
      exactKeys(value, ['type', 'event'])
      return { type: 'input', event: validateInputEvent(value.event) }
    case 'frameAck':
      exactKeys(value, ['type', 'sessionId', 'frameId'])
      return {
        type: 'frameAck',
        sessionId: string(value.sessionId, 'sessionId', 1024),
        frameId: string(value.frameId, 'frameId', 1024),
      }
    default:
      return fail(ERROR_CODES.INVALID_ARGUMENT, 'Unknown client message type')
  }
}

export function statusMessage(sessionId, status) {
  return {
    type: 'status',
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
    capabilities: { ...DEFAULT_CAPABILITIES, ...(status.capabilities ?? {}) },
  }
}

export function frameMessage(sessionId, frame) {
  return {
    type: 'frame',
    sessionId,
    frameId: frame.frameId,
    mime: 'image/jpeg',
    data: frame.data,
    metadata: {
      ...frame.metadata,
      targetId: frame.targetId,
      generation: frame.generation,
      control: frame.control,
    },
  }
}

export function revealMessage(sessionId) {
  return { type: 'reveal', sessionId }
}

export function errorMessage(sessionId, error) {
  const normalized = error instanceof HostError ? error : new HostError(ERROR_CODES.INTERNAL, 'Operation failed', { cause: error })
  return { type: 'error', sessionId, code: normalized.code, message: publicErrorMessage(normalized.code) }
}
