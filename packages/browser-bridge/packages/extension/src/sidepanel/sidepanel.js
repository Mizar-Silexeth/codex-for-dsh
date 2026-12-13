const elements = {
  state: document.querySelector('#connection-state'),
  detail: document.querySelector('#status-detail'),
  leases: document.querySelector('#lease-count'),
  shared: document.querySelector('#shared-count'),
  policy: document.querySelector('#policy-version'),
  tabs: document.querySelector('#tab-list'),
  share: document.querySelector('#share-button'),
  selection: document.querySelector('#selection-button'),
  stop: document.querySelector('#stop-button'),
  submit: document.querySelector('#submit-button'),
  prompt: document.querySelector('#prompt-input'),
  log: document.querySelector('#event-log'),
}

const stateLabels = {
  closed: '离线',
  connecting: '连接中',
  authenticating: '握手中',
  ready: '已连接',
  reconnecting: '重连中',
  failed: '失败',
}

let requestSequence = 0
let lastTabs = []

function nextRequestId(prefix = 'panel') {
  requestSequence += 1
  return `${prefix}-${Date.now()}-${requestSequence}`
}

function send(message) {
  return chrome.runtime.sendMessage(message)
}

function log(message, isError = false) {
  const item = document.createElement('li')
  if (isError) item.className = 'event-error'
  const time = document.createElement('time')
  time.dateTime = new Date().toISOString()
  time.textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  const text = document.createElement('span')
  text.textContent = message
  item.append(time, text)
  elements.log.prepend(item)
  while (elements.log.children.length > 30) elements.log.lastElementChild.remove()
}

function renderTabs(tabs) {
  lastTabs = Array.isArray(tabs) ? tabs : []
  elements.tabs.replaceChildren()
  elements.shared.textContent = String(lastTabs.length)
  if (lastTabs.length === 0) {
    const empty = document.createElement('p')
    empty.className = 'empty-state'
    empty.textContent = '还没有共享标签。先在普通标签页打开网站，再点击“分享当前标签”。'
    elements.tabs.append(empty)
    return
  }
  for (const tab of lastTabs) {
    const card = document.createElement('article')
    card.className = 'tab-card'
    const title = document.createElement('h3')
    title.className = 'tab-title'
    title.textContent = tab.title || '未命名标签'
    const origin = document.createElement('p')
    origin.className = 'tab-origin'
    origin.textContent = tab.origin || tab.url || 'origin 不可见'
    const meta = document.createElement('div')
    meta.className = 'tab-meta'
    const lease = document.createElement('span')
    lease.textContent = tab.leaseState === 'available' ? '用户共享' : `租约 / ${tab.leaseState}`
    const key = document.createElement('span')
    key.textContent = tab.active ? '当前活动' : '后台'
    meta.append(lease, key)
    card.append(title, origin, meta)
    elements.tabs.append(card)
  }
}

function renderStatus(status) {
  const connectionState = status?.nativeState || 'closed'
  elements.state.dataset.state = connectionState
  elements.state.textContent = stateLabels[connectionState] || connectionState
  elements.leases.textContent = String(status?.activeLeases ?? 0)
  elements.policy.textContent = `v${status?.policyVersion ?? 1}`
  elements.detail.textContent = status?.detail || '本机原生宿主未连接。浏览器控制处于释放状态。'
  renderTabs(status?.tabs || [])
}

async function refresh() {
  try {
    const response = await send({ type: 'dsh.sidepanel.status', requestId: nextRequestId() })
    if (!response?.ok) throw new Error(response?.error?.message || '状态读取失败')
    renderStatus(response.data)
  } catch (error) {
    elements.state.dataset.state = 'closed'
    elements.state.textContent = '离线'
    elements.detail.textContent = error.message
    log(error.message, true)
  }
}

async function runAction(button, message, successText) {
  button.disabled = true
  try {
    const response = await send(message)
    if (!response?.ok) throw new Error(response?.error?.message || '操作失败')
    log(successText)
    await refresh()
    return response.data
  } catch (error) {
    log(error.message, true)
    return null
  } finally {
    button.disabled = false
  }
}

elements.share.addEventListener('click', () => runAction(
  elements.share,
  { type: 'dsh.sidepanel.shareActiveTab', requestId: nextRequestId() },
  '当前标签已共享给 DSH。',
))

elements.selection.addEventListener('click', () => runAction(
  elements.selection,
  { type: 'dsh.sidepanel.captureSelection', requestId: nextRequestId() },
  '已捕获选中文本；内容只作为不可信上下文。',
))

elements.stop.addEventListener('click', () => runAction(
  elements.stop,
  { type: 'dsh.sidepanel.stopAll', requestId: nextRequestId() },
  '所有浏览器控制已停止，用户标签保持打开。',
))

elements.submit.addEventListener('click', async () => {
  const text = elements.prompt.value.trim()
  if (!text) {
    log('请先填写任务描述。', true)
    elements.prompt.focus()
    return
  }
  const data = await runAction(
    elements.submit,
    { type: 'dsh.sidepanel.submitPrompt', requestId: nextRequestId(), text },
    '任务已交给本机 DSH。',
  )
  if (data) elements.prompt.value = ''
})

chrome.runtime.onMessage.addListener(message => {
  if (message?.type === 'dsh.sidepanel.statusChanged') {
    renderStatus(message.data)
  }
})

void refresh()
setInterval(() => { void refresh() }, 5_000)
