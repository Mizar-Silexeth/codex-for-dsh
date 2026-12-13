/**
 * Plain-JavaScript ModuleLoader client for codex-for-dsh-agent-browser.
 *
 * The browser artifact is intentionally self-contained: ModuleLoader supplies React,
 * while this file owns its store, protocol helpers, canvas renderer and styles.
 */

export const WS_PATH = '/agent-browser/ws'
export const STORAGE_PREFIX = 'dsh.agent-browser.window.v2.'
export const MIN_WINDOW = Object.freeze({ width: 360, height: 240 })
export const MAX_WINDOW = Object.freeze({ width: 3840, height: 2160 })
export const MINIMIZED_WINDOW = Object.freeze({ width: 280, height: 44 })
export const WINDOW_MARGIN = 24
export const MAX_FRAME_CHARS = 64 * 1024 * 1024
export const CASCADE_OFFSET = 28
export const MAX_AX_TEXT_CHARS = 2000
export const MAX_DIALOG_MESSAGE_CHARS = 2000
export const MAX_DIALOG_PROMPT_CHARS = 4096
/** Right-Sidebar tab implementation identity; it doubles as the keyed seat dispatch key. */
export const SIDEBAR_TAB_ID = 'codex-for-dsh-agent-browser'
/** Right-Sidebar tab kind; deliberately not the builtin `browser` kind. */
export const SIDEBAR_TAB_KIND = 'agent-browser'
/** Viewer kinds the shared per-Session runtime can count; one socket serves all of them. */
export const VIEWER_KINDS = Object.freeze(['float', 'sidebar'])
/** Presentation bands the store distinguishes per Session. */
export const DOCK_BANDS = Object.freeze(['float', 'sidebar'])

const MODIFIER_ALT = 1
const MODIFIER_CTRL = 2
const MODIFIER_META = 4
const MODIFIER_SHIFT = 8
const CURSOR_KINDS = new Set(['default', 'pointer', 'text', 'crosshair', 'move', 'not-allowed'])
const HISTORY_UNSUPPORTED = new Set(['UNSUPPORTED', 'NOT_SUPPORTED', 'METHOD_NOT_FOUND'])

/** Shared stage class map; the floating window keeps the historical `ab-agent-browser-*` names. */
const FLOAT_CLASSES = Object.freeze({
  root: 'ab-agent-browser-window',
  stage: 'ab-agent-browser-stage',
  toolbar: 'ab-agent-browser-toolbar',
  address: 'ab-agent-browser-address',
  button: 'ab-agent-browser-button',
  control: 'ab-agent-browser-control',
  group: 'ab-agent-browser-group',
  divider: 'ab-agent-browser-divider',
  site: 'ab-agent-browser-site',
  progress: 'ab-agent-browser-progress',
  progressFill: 'ab-agent-browser-progress-fill',
  form: 'ab-agent-browser-form',
  title: 'ab-agent-browser-title',
  status: 'ab-agent-browser-status',
  summary: 'ab-agent-browser-summary',
  dialog: 'ab-agent-browser-dialog',
  dialogPanel: 'ab-agent-browser-dialog-panel',
  dialogMessage: 'ab-agent-browser-dialog-message',
  dialogInput: 'ab-agent-browser-dialog-input',
  dialogActions: 'ab-agent-browser-dialog-actions',
  canvas: 'ab-agent-browser-canvas',
  keyboard: 'ab-agent-browser-keyboard',
})
/** The right-Sidebar stage reuses the token vocabulary under its own class prefix. */
const SIDEBAR_CLASSES = Object.freeze({
  root: 'ab-sidebar-root',
  stage: 'ab-sidebar-stage',
  toolbar: 'ab-sidebar-toolbar',
  address: 'ab-sidebar-address',
  button: 'ab-sidebar-button',
  control: 'ab-sidebar-control',
  group: 'ab-sidebar-group',
  divider: 'ab-sidebar-divider',
  site: 'ab-sidebar-site',
  progress: 'ab-sidebar-progress',
  progressFill: 'ab-sidebar-progress-fill',
  form: 'ab-sidebar-form',
  title: 'ab-sidebar-title',
  status: 'ab-sidebar-status',
  summary: 'ab-sidebar-summary',
  dialog: 'ab-sidebar-dialog',
  dialogPanel: 'ab-sidebar-dialog-panel',
  dialogMessage: 'ab-sidebar-dialog-message',
  dialogInput: 'ab-sidebar-dialog-input',
  dialogActions: 'ab-sidebar-dialog-actions',
  canvas: 'ab-sidebar-canvas',
  keyboard: 'ab-sidebar-keyboard',
})

let React
let h

const LOCALES = {
  en: {
    open: 'Open Agent Browser',
    hide: 'Minimize Agent Browser',
    restore: 'Restore Agent Browser',
    close: 'Close',
    minimize: 'Minimize',
    reload: 'Reload',
    navigation: 'Navigation',
    back: 'Back',
    forward: 'Forward',
    address: 'Enter an HTTP(S) address',
    go: 'Go',
    status: 'Browser status',
    connecting: 'Connecting to the in-app browser…',
    ready: 'Ready',
    offline: 'The in-app browser is offline.',
    approval: 'Needs your input',
    error: 'Browser error',
    youHaveControl: 'You have control · tap “Hand back” to resume',
    resumeAgent: 'Hand back',
    agentControl: 'Agent control',
    canvas: 'Agent Browser page',
    keyboard: 'Agent Browser keyboard input',
    title: 'Agent Browser',
    sessionTitle: 'Session',
    pageSummary: 'Page summary',
    dialog: 'Page dialog',
    accept: 'Accept',
    dismiss: 'Dismiss',
    unsupportedHistory: 'This Host does not support history navigation.',
    invalidAddress: 'Enter a valid HTTP(S) address without credentials.',
    fileDrop: 'File drop is not supported in Agent Browser.',
    tabType: 'Agent Browser',
    framesPaused: 'Live view paused while hidden.',
    dockSidebar: 'Show in sidebar',
    dockFloat: 'Show in floating window',
  },
  zh: {
    open: '打开 Agent Browser',
    hide: '最小化 Agent Browser',
    restore: '恢复 Agent Browser',
    close: '关闭',
    minimize: '最小化',
    reload: '刷新',
    navigation: '导航',
    back: '后退',
    forward: '前进',
    address: '输入 HTTP(S) 地址',
    go: '前往',
    status: '浏览器状态',
    connecting: '正在连接内嵌浏览器…',
    ready: '就绪',
    offline: '内嵌浏览器当前离线。',
    approval: '需要你的输入',
    error: '浏览器错误',
    youHaveControl: '已由你控制 · 点「交还控制」恢复',
    resumeAgent: '交还控制',
    agentControl: 'Agent 控制中',
    canvas: 'Agent Browser 页面',
    keyboard: 'Agent Browser 键盘输入',
    title: 'Agent Browser',
    sessionTitle: '会话',
    pageSummary: '页面摘要',
    dialog: '页面对话框',
    accept: '接受',
    dismiss: '关闭',
    unsupportedHistory: '当前 Host 不支持历史记录导航。',
    invalidAddress: '请输入不含凭据的有效 HTTP(S) 地址。',
    fileDrop: 'Agent Browser 不支持文件拖入。',
    tabType: 'Agent Browser',
    dockSidebar: '在侧栏显示',
    dockFloat: '在浮动窗口显示',
    framesPaused: '页面隐藏时已暂停实时画面。',
  },
}

/* UI-polish token layer (T008 + T009): motion rides the DSH --ds-* tokens with
   cubic-bezier fallbacks; focus rings are neutral (--dsw-alias-border-l4, the
   platform's strongest hairline step) because DSH has no focus-colour alias and
   Codex paints its ring in grey, not in the business blue — that blue is now
   reserved for the agent-control light. Status kinds mix color-mix() tints from
   --dsw-alias-state-* tokens. */
const CSS = `
.ab-agent-browser-window {
  --ab-blur-sm: blur(8px);
  --ab-blur-lg: blur(14px) saturate(1.1);
  --ab-motion: var(--ds-transition-duration, 0.2s) var(--ds-ease-in-out, cubic-bezier(0.4, 0, 0.2, 1));
  --ab-motion-in: var(--ds-transition-duration-fast, 0.1s) var(--ds-ease-in-out, cubic-bezier(0.4, 0, 0.2, 1));
  --ab-motion-out: var(--ds-transition-duration-slow, 0.3s) cubic-bezier(0.16, 1, 0.3, 1);
  --ab-icon-size: 12px;
  --ab-business: var(--dsw-alias-state-business-primary, #4d6bfe);
  position: fixed;
  z-index: 1000;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  box-sizing: border-box;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  box-shadow: 0 18px 60px var(--dsw-alias-bg-overlay, transparent);
  font-family: inherit;
  pointer-events: auto;
  container-type: inline-size;
  transition: box-shadow var(--ab-motion), border-color var(--ab-motion);
}
.ab-agent-browser-window[data-dragging='true'],
.ab-agent-browser-window[data-resizing='true'] { user-select: none; transition: none; }
.ab-agent-browser-toolbar {
  position: absolute;
  z-index: 5;
  top: clamp(6px, 1.2cqw, 12px);
  left: 50%;
  transform: translateX(-50%);
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: clamp(3px, 0.6cqw, 6px);
  width: min(92%, 760px);
  padding: clamp(4px, 0.8cqw, 7px);
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: clamp(8px, 1.4cqw, 12px);
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-1, #111827) 90%, transparent);
  box-shadow: 0 8px 24px rgb(0 0 0 / 18%);
  backdrop-filter: var(--ab-blur-lg);
  cursor: move;
  touch-action: none;
  transition: background-color var(--ab-motion), border-color var(--ab-motion), box-shadow var(--ab-motion), opacity var(--ab-motion-in);
}
@media (hover: hover) {
  .ab-agent-browser-window:not(:hover):not(:focus-within) .ab-agent-browser-toolbar {
    opacity: 0;
    pointer-events: none;
  }
}
.ab-agent-browser-toolbar[data-dragging='true'],
.ab-agent-browser-toolbar[data-resizing='true'] { transition: none; }
.ab-agent-browser-address {
  box-sizing: border-box;
  min-width: 0;
  height: clamp(24px, 3.2cqw, 30px);
  flex: 1;
  padding: 0 clamp(7px, 1cqw, 9px);
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: clamp(6px, 1cqw, 8px);
  outline: none;
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-1, #111827) 70%, transparent);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: clamp(12px, 1.4cqw, 13px);
  line-height: 18px;
  /* Codex 792150:27413 — same centred-at-rest / left-on-focus contract as the sidebar. */
  text-align: center;
  -webkit-mask-image: linear-gradient(to right, black calc(100% - 16px), transparent);
  mask-image: linear-gradient(to right, black calc(100% - 16px), transparent);
  transition: background-color var(--ab-motion), border-color var(--ab-motion), box-shadow var(--ab-motion), color var(--ab-motion);
}
.ab-agent-browser-address:hover { border-color: var(--dsw-alias-border-l4); }
.ab-agent-browser-address:focus {
  text-align: left;
  -webkit-mask-image: none;
  mask-image: none;
}
.ab-agent-browser-address:focus-visible {
  box-shadow: inset 0 0 0 1.5px var(--dsw-alias-border-l4);
}
.ab-agent-browser-address::placeholder { color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); }
.ab-agent-browser-form {
  display: flex;
  flex: 1;
  align-items: center;
  min-width: 0;
}
.ab-agent-browser-site {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary));
  opacity: 0;
}
.ab-agent-browser-site > svg { width: 12px; height: 12px; }
.ab-agent-browser-form:hover .ab-agent-browser-site,
.ab-agent-browser-form[data-ab-focused='true'] .ab-agent-browser-site { opacity: 1; }
.ab-agent-browser-button {
  min-height: 0;
  box-sizing: border-box;
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  gap: clamp(5px, 0.6cqw, 6px);
  min-width: clamp(24px, 3.2cqw, 28px);
  height: clamp(24px, 3.2cqw, 28px);
  padding: 0 clamp(5px, 0.8cqw, 7px);
  border: 0;
  border-radius: clamp(6px, 1cqw, 8px);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: clamp(12px, 1.2cqw, 13px);
  line-height: 18px;
  cursor: pointer;
  transition: background-color var(--ab-motion), color var(--ab-motion), box-shadow var(--ab-motion);
}
.ab-agent-browser-button > svg {
  flex: none;
  width: var(--ab-icon-size);
  height: var(--ab-icon-size);
}
.ab-agent-browser-button:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.ab-agent-browser-button:active,
.ab-agent-browser-button[aria-pressed='true'],
.ab-agent-browser-button[data-pressed='true'] { background: var(--dsw-alias-interactive-bg-active); }
.ab-agent-browser-button:focus-visible {
  outline: none;
  box-shadow: inset 0 0 0 1.5px var(--dsw-alias-border-l4);
}
.ab-agent-browser-button:disabled { opacity: 0.40; cursor: default; color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); }
.ab-agent-browser-button:disabled:hover { background: transparent; color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); }
/* Codex 842024:820 — while the agent works, the toolbar speaks in the accent colour. */
.ab-agent-browser-toolbar[data-ab-active='true'] .ab-agent-browser-button { color: var(--ab-business); }
.ab-agent-browser-toolbar[data-ab-active='true'] .ab-agent-browser-button:disabled { color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); }
.ab-agent-browser-control {
  min-height: 0;
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: clamp(5px, 0.6cqw, 6px);
  height: clamp(24px, 3.2cqw, 28px);
  padding: 0 clamp(6px, 0.9cqw, 8px);
  border: 0.5px solid color-mix(in srgb, var(--ab-business) 24%, transparent);
  border-radius: clamp(6px, 1cqw, 8px);
  background: color-mix(in srgb, var(--ab-business) 10%, transparent);
  color: var(--ab-business);
  transition: background-color var(--ab-motion), border-color var(--ab-motion), box-shadow var(--ab-motion), color var(--ab-motion);
  font-size: clamp(12px, 1.2cqw, 13px);
  line-height: 18px;
  white-space: nowrap;
}
/* .activity-glow — one soft halo now; the second layer waits for a real token. */
.ab-agent-browser-control[data-ab-active='true'],
.ab-agent-browser-toolbar[data-ab-active='true'] .ab-agent-browser-control {
  text-shadow: 0 0 4px color-mix(in srgb, var(--ab-business) 45%, transparent);
}
.ab-agent-browser-title {
  min-width: 0;
  max-width: clamp(80px, 18cqw, 220px);
  overflow: hidden;
  color: var(--dsw-alias-label-primary);
  font-size: clamp(12px, 1.2cqw, 13px);
  line-height: 18px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ab-agent-browser-status {
  transition: background-color var(--ab-motion), border-color var(--ab-motion), color var(--ab-motion);
  position: absolute;
  z-index: 4;
  top: clamp(44px, 7cqw, 64px);
  left: 50%;
  transform: translateX(-50%);
  box-sizing: border-box;
  max-width: min(92%, 560px);
  padding: 5px 10px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-1, #111827) 90%, transparent);
  color: var(--dsw-alias-label-secondary);
  box-shadow: 0 6px 18px rgb(0 0 0 / 14%);
  font-size: 12px;
  line-height: 16px;
  text-align: center;
  pointer-events: none;
  animation: ab-pop-in var(--ab-motion-out) both;
}
.ab-agent-browser-status[data-kind='ready'] {
  color: var(--ab-business);
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-1, #111827) 85%, transparent);
  border-color: color-mix(in srgb, var(--ab-business) 30%, transparent);
}
.ab-agent-browser-status[data-kind='error'] {
  color: var(--dsw-alias-state-error-primary, #ef4444);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #ef4444) 12%, transparent);
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #ef4444) 30%, transparent);
}
.ab-agent-browser-status[data-kind='approval'] {
  color: var(--dsw-alias-state-warn-primary, #f59e0b);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 12%, transparent);
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 30%, transparent);
}
.ab-agent-browser-summary {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
.ab-agent-browser-dialog {
  transition: opacity var(--ab-motion), background-color var(--ab-motion);
  position: absolute;
  z-index: 6;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: color-mix(in srgb, var(--dsw-alias-bg-base, #111827) 72%, transparent);
  animation: ab-fade-in var(--ab-motion-in) both;
}
.ab-agent-browser-dialog-panel {
  box-sizing: border-box;
  width: min(100%, 420px);
  padding: 16px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  box-shadow: 0 18px 50px rgb(0 0 0 / 28%);
  animation: ab-pop-in var(--ab-motion-in) both;
}
.ab-agent-browser-dialog-message {
  margin: 0 0 12px;
  font-size: 13px;
  line-height: 20px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.ab-agent-browser-dialog-input {
  box-sizing: border-box;
  width: 100%;
  margin-bottom: 12px;
  padding: 7px 9px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: 8px;
  outline: none;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 12px;
  transition: border-color var(--ab-motion), box-shadow var(--ab-motion);
}
.ab-agent-browser-dialog-input:focus-visible {
  border-color: var(--ab-business);
  box-shadow: inset 0 0 0 1.5px var(--dsw-alias-border-l4);
}
.ab-agent-browser-dialog-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
.ab-agent-browser-minimized {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  height: 100%;
  padding: 0 12px;
  border: 0;
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 12px;
  cursor: move;
  touch-action: none;
  overflow: hidden;
  white-space: nowrap;
}
.ab-agent-browser-minimized span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ab-agent-browser-stage {
  position: relative;
  min-width: 0;
  min-height: 0;
  flex: 1;
  overflow: hidden;
  background: var(--dsw-alias-bg-base);
}
.ab-agent-browser-canvas {
  display: block;
  width: 100%;
  height: 100%;
  outline: none;
  cursor: none;
  touch-action: none;
}
.ab-agent-browser-canvas:focus-visible {
  box-shadow: inset 0 0 0 2px var(--dsw-alias-border-l4);
}
.ab-agent-browser-keyboard {
  position: absolute;
  left: 0;
  bottom: 0;
  width: 1px;
  height: 1px;
  padding: 0;
  border: 0;
  opacity: 0;
  pointer-events: none;
}
.ab-agent-browser-resize { position: absolute; z-index: 3; touch-action: none; }
.ab-agent-browser-resize[data-dir='n'] { top: -3px; left: 8px; right: 8px; height: 8px; cursor: ns-resize; }
.ab-agent-browser-resize[data-dir='s'] { bottom: -3px; left: 8px; right: 8px; height: 8px; cursor: ns-resize; }
.ab-agent-browser-resize[data-dir='e'] { top: 8px; right: -3px; bottom: 8px; width: 8px; cursor: ew-resize; }
.ab-agent-browser-resize[data-dir='w'] { top: 8px; left: -3px; bottom: 8px; width: 8px; cursor: ew-resize; }
.ab-agent-browser-resize[data-dir='ne'] { top: -3px; right: -3px; width: 14px; height: 14px; cursor: nesw-resize; }
.ab-agent-browser-resize[data-dir='nw'] { top: -3px; left: -3px; width: 14px; height: 14px; cursor: nwse-resize; }
.ab-agent-browser-resize[data-dir='se'] { right: -3px; bottom: -3px; width: 14px; height: 14px; cursor: nwse-resize; }
.ab-agent-browser-resize[data-dir='sw'] { bottom: -3px; left: -3px; width: 14px; height: 14px; cursor: nesw-resize; }
.ab-agent-browser-dock {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 9px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12px;
  line-height: 18px;
  cursor: pointer;
  transition: background-color var(--ab-motion), color var(--ab-motion), box-shadow var(--ab-motion);
}
.ab-agent-browser-dock > svg { flex: none; width: 14px; height: 14px; }
.ab-agent-browser-dock:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.ab-agent-browser-dock:active { background: var(--dsw-alias-interactive-bg-active); }
.ab-agent-browser-dock:focus-visible {
  outline: none;
  box-shadow: inset 0 0 0 1.5px var(--dsw-alias-border-l4);
}
.ab-agent-browser-dock[data-open='true'] {
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-interactive-bg-active);
}
.ab-sidebar-root {
  --ab-blur-sm: blur(8px);
  --ab-blur-lg: blur(14px) saturate(1.1);
  --ab-motion: var(--ds-transition-duration, 0.2s) var(--ds-ease-in-out, cubic-bezier(0.4, 0, 0.2, 1));
  --ab-motion-in: var(--ds-transition-duration-fast, 0.1s) var(--ds-ease-in-out, cubic-bezier(0.4, 0, 0.2, 1));
  --ab-motion-out: var(--ds-transition-duration-slow, 0.3s) cubic-bezier(0.16, 1, 0.3, 1);
  --ab-icon-size: 12px;
  --ab-business: var(--dsw-alias-state-business-primary, #4d6bfe);
  position: relative;
  box-sizing: border-box;
  display: flex;
  /* The Dockkit pane sizes its body as a flex child; flex 1 1 auto plus
     min-height 0 is the same contract the shipped Browser pane uses, and
     without it a column-stretched pane can hand the canvas zero height. */
  flex: 1 1 auto;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  container-type: inline-size;
}
.ab-sidebar-toolbar {
  box-sizing: border-box;
  display: flex;
  flex: none;
  align-items: center;
  gap: clamp(3px, 1cqw, 6px);
  /* Codex h-8 = 32px fixed: the toolbar must not breathe with pane width.
     Content never overflows this budget (24px controls + 3px padding), so a
     wrap is a safety valve for pathological narrowness, not a two-row design. */
  height: 32px;
  flex-wrap: wrap;
  margin: 8px;
  padding: 3px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: 12px; /* Codex rounded-xl */
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-1, #111827) 90%, transparent);
  box-shadow: 0 6px 20px rgb(0 0 0 / 12%);
  backdrop-filter: var(--ab-blur-sm);
  transition: background-color var(--ab-motion), border-color var(--ab-motion), box-shadow var(--ab-motion);
}
.ab-sidebar-address {
  box-sizing: border-box;
  min-width: 0;
  height: 24px;
  flex: 1;
  padding: 0 clamp(7px, 1cqw, 9px);
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: 8px;
  outline: none;
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-1, #111827) 70%, transparent);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: clamp(12px, 1.4cqw, 13px);
  line-height: 18px;
  /* Codex 792150:27413 — the resting URL sits optically centred and flips to a
     left-aligned editable field the moment it takes focus. */
  text-align: center;
  -webkit-mask-image: linear-gradient(to right, black calc(100% - 16px), transparent);
  mask-image: linear-gradient(to right, black calc(100% - 16px), transparent);
  transition: background-color var(--ab-motion), border-color var(--ab-motion), box-shadow var(--ab-motion), color var(--ab-motion);
}
.ab-sidebar-address:hover { border-color: var(--dsw-alias-border-l4); }
.ab-sidebar-address:focus {
  text-align: left;
  -webkit-mask-image: none;
  mask-image: none;
}
.ab-sidebar-address:focus-visible {
  box-shadow: inset 0 0 0 1.5px var(--dsw-alias-border-l4);
}
.ab-sidebar-address::placeholder { color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); }
.ab-sidebar-form {
  display: flex;
  flex: 1;
  align-items: center;
  min-width: 0;
}
/* Codex 792150:22713 — site information is a hover-reveal, never a permanent
   padlock: silent at rest, it fades in when the pointer or focus arrives. */
.ab-sidebar-site {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary));
  opacity: 0;
}
.ab-sidebar-site > svg { width: 12px; height: 12px; }
.ab-sidebar-form:hover .ab-sidebar-site,
.ab-sidebar-form[data-ab-focused='true'] .ab-sidebar-site { opacity: 1; }
/* Codex 792150:23041 — back/forward share one capsule; 792150:23158 puts the
   loading shape on the toolbar's lower edge, 2px tall. One vocabulary per
   presentation, no shared selector lists: each rule is addressable on its own. */
.ab-sidebar-group {
  min-height: 0;
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 0;
  padding: 2px; /* Codex .capsule-uG_Zor: calc(--spacing*.5) */
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: 9999px;
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1)) 90%, transparent);
  box-shadow: 0 4px 16px rgb(0 0 0 / 5%);
  transition: background-color var(--ab-motion), border-color var(--ab-motion), box-shadow var(--ab-motion);
}
.ab-sidebar-divider {
  flex: none;
  width: 1px;
  height: 16px;
  margin: 0 2px;
  background: var(--dsw-alias-border-l2);
}
.ab-sidebar-progress {
  position: absolute;
  z-index: 6;
  left: 0;
  right: 0;
  height: 2px;
  overflow: hidden;
  pointer-events: none;
  bottom: 8px; /* rides the pill's bottom edge inside the 8px pane inset */
}
.ab-sidebar-progress-fill {
  display: block;
  width: 100%;
  height: 100%;
  border-radius: inherit;
  background: color-mix(in srgb, var(--ab-business) 45%, transparent);
  animation: ab-pulse 2s cubic-bezier(0.4, 0, 0.6, 1) infinite;
}
.ab-agent-browser-group {
  min-height: 0;
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 0;
  padding: 2px; /* Codex .capsule-uG_Zor: calc(--spacing*.5) */
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: 9999px;
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1)) 90%, transparent);
  box-shadow: 0 4px 16px rgb(0 0 0 / 5%);
  transition: background-color var(--ab-motion), border-color var(--ab-motion), box-shadow var(--ab-motion);
  height: clamp(28px, 3.6cqw, 32px);
}
.ab-agent-browser-divider {
  flex: none;
  width: 1px;
  height: 16px;
  margin: 0 2px;
  background: var(--dsw-alias-border-l2);
  height: clamp(14px, 2cqw, 18px);
}
.ab-agent-browser-progress {
  position: absolute;
  z-index: 6;
  left: 0;
  right: 0;
  height: 2px;
  overflow: hidden;
  pointer-events: none;
  bottom: clamp(4px, 0.8cqw, 7px);
}
.ab-agent-browser-progress-fill {
  display: block;
  width: 100%;
  height: 100%;
  border-radius: inherit;
  background: color-mix(in srgb, var(--ab-business) 45%, transparent);
  animation: ab-pulse 2s cubic-bezier(0.4, 0, 0.6, 1) infinite;
}
.ab-sidebar-button {
  min-height: 0;
  box-sizing: border-box;
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  gap: clamp(5px, 0.6cqw, 6px);
  min-width: 24px;
  height: 24px;
  padding: 0 clamp(5px, 0.9cqw, 7px);
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: clamp(12px, 1.4cqw, 13px);
  line-height: 18px;
  cursor: pointer;
  transition: background-color var(--ab-motion), color var(--ab-motion), box-shadow var(--ab-motion);
}
.ab-sidebar-button > svg { flex: none; width: var(--ab-icon-size); height: var(--ab-icon-size); }
.ab-sidebar-button:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.ab-sidebar-button:active,
.ab-sidebar-button[aria-pressed='true'],
.ab-sidebar-button[data-pressed='true'] { background: var(--dsw-alias-interactive-bg-active); }
.ab-sidebar-button:focus-visible {
  outline: none;
  box-shadow: inset 0 0 0 1.5px var(--dsw-alias-border-l4);
}
.ab-sidebar-button:disabled { opacity: 0.40; cursor: default; color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); }
.ab-sidebar-button:disabled:hover { background: transparent; color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); }
/* Codex 842024:820 — while the agent works, the toolbar speaks in the accent colour. */
.ab-sidebar-toolbar[data-ab-active='true'] .ab-sidebar-button { color: var(--ab-business); }
.ab-sidebar-toolbar[data-ab-active='true'] .ab-sidebar-button:disabled { color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); }
.ab-sidebar-control {
  min-height: 0;
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: clamp(5px, 0.6cqw, 6px);
  height: 24px;
  padding: 0 clamp(6px, 1cqw, 8px);
  border: 0.5px solid color-mix(in srgb, var(--ab-business) 24%, transparent);
  border-radius: 8px;
  background: color-mix(in srgb, var(--ab-business) 10%, transparent);
  color: var(--ab-business);
  transition: background-color var(--ab-motion), border-color var(--ab-motion), box-shadow var(--ab-motion), color var(--ab-motion);
  font-size: clamp(12px, 1.4cqw, 13px);
  line-height: 18px;
  white-space: nowrap;
}
/* .activity-glow — one soft halo now; the second layer waits for a real token. */
.ab-sidebar-control[data-ab-active='true'],
.ab-sidebar-toolbar[data-ab-active='true'] .ab-sidebar-control {
  text-shadow: 0 0 4px color-mix(in srgb, var(--ab-business) 45%, transparent);
}
.ab-sidebar-title {
  min-width: 0;
  max-width: clamp(60px, 22cqw, 200px);
  overflow: hidden;
  color: var(--dsw-alias-label-primary);
  font-size: clamp(12px, 1.4cqw, 13px);
  line-height: 18px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ab-sidebar-status {
  transition: background-color var(--ab-motion), border-color var(--ab-motion), color var(--ab-motion);
  position: absolute;
  z-index: 4;
  top: clamp(48px, 12cqw, 64px);
  left: 50%;
  transform: translateX(-50%);
  box-sizing: border-box;
  max-width: min(92%, 460px);
  padding: 5px 10px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-1, #111827) 90%, transparent);
  color: var(--dsw-alias-label-secondary);
  box-shadow: 0 6px 18px rgb(0 0 0 / 14%);
  font-size: 12px;
  line-height: 16px;
  text-align: center;
  pointer-events: none;
  animation: ab-pop-in var(--ab-motion-out) both;
}
.ab-sidebar-status[data-kind='ready'] {
  color: var(--ab-business);
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-1, #111827) 85%, transparent);
  border-color: color-mix(in srgb, var(--ab-business) 30%, transparent);
}
.ab-sidebar-status[data-kind='error'] {
  color: var(--dsw-alias-state-error-primary, #ef4444);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #ef4444) 12%, transparent);
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #ef4444) 30%, transparent);
}
.ab-sidebar-status[data-kind='approval'] {
  color: var(--dsw-alias-state-warn-primary, #f59e0b);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 12%, transparent);
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 30%, transparent);
}
.ab-sidebar-stage {
  position: relative;
  display: flex;
  flex: 1;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}
.ab-sidebar-summary {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
.ab-sidebar-canvas {
  display: block;
  flex: 1;
  width: 100%;
  height: auto;
  min-height: 0;
  outline: none;
  cursor: none;
  touch-action: none;
}
.ab-sidebar-canvas:focus-visible {
  box-shadow: inset 0 0 0 2px var(--dsw-alias-border-l4);
}
.ab-sidebar-keyboard {
  position: absolute;
  left: 0;
  bottom: 0;
  width: 1px;
  height: 1px;
  padding: 0;
  border: 0;
  opacity: 0;
  pointer-events: none;
}
.ab-sidebar-dialog {
  transition: opacity var(--ab-motion), background-color var(--ab-motion);
  position: absolute;
  z-index: 6;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background: color-mix(in srgb, var(--dsw-alias-bg-base, #111827) 72%, transparent);
  animation: ab-fade-in var(--ab-motion-in) both;
}
.ab-sidebar-dialog-panel {
  box-sizing: border-box;
  width: min(100%, 380px);
  padding: 14px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  box-shadow: 0 18px 50px rgb(0 0 0 / 28%);
  animation: ab-pop-in var(--ab-motion-in) both;
}
.ab-sidebar-dialog-message {
  margin: 0 0 12px;
  font-size: 13px;
  line-height: 20px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.ab-sidebar-dialog-input {
  box-sizing: border-box;
  width: 100%;
  margin-bottom: 12px;
  padding: 7px 9px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: 8px;
  outline: none;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 12px;
  transition: border-color var(--ab-motion), box-shadow var(--ab-motion);
}
.ab-sidebar-dialog-input:focus-visible {
  border-color: var(--ab-business);
  box-shadow: inset 0 0 0 1.5px var(--dsw-alias-border-l4);
}
.ab-sidebar-dialog-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
.ab-sidebar-flag {
  flex: none;
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary));
  font-size: 12px;
  line-height: 16px;
}
@keyframes ab-fade-in {
  from { opacity: 0; }
  to { opacity: 1; }
}
@keyframes ab-pop-in {
  from { opacity: 0; transform: translateY(-4px) scale(0.98); }
  to { opacity: 1; transform: none; }
}
/* Codex --animate-pulse: 2s cubic-bezier(.4,0,.6,1) infinite over opacity only
   (the track never travels; it breathes). Reduced motion kills it at the gate. */
@keyframes ab-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.45; }
}
/* Accessibility gates (Codex motion-reduce/forced-colors equivalents): the
   token layer rides the platform curve, then these two media queries turn it
   off or re-assert system contrast exactly where the platform has no variable. */
@media (prefers-reduced-motion: reduce) {
  .ab-agent-browser-window,
  .ab-agent-browser-window *,
  .ab-sidebar-root,
  .ab-sidebar-root * {
    transition: none !important;
    animation: none !important;
  }
}
@media (forced-colors: active) {
  .ab-agent-browser-window,
  .ab-agent-browser-toolbar,
  .ab-agent-browser-status,
  .ab-agent-browser-address,
  .ab-agent-browser-control,
  .ab-agent-browser-dialog-panel,
  .ab-agent-browser-dock,
  .ab-sidebar-root,
  .ab-sidebar-toolbar,
  .ab-sidebar-group,
  .ab-agent-browser-group,
  .ab-sidebar-status,
  .ab-sidebar-address,
  .ab-sidebar-control,
  .ab-sidebar-dialog-panel {
    border: 1px solid CanvasText;
    backdrop-filter: none;
    box-shadow: none;
  }
  /* A 45%-alpha tint is invisible against a system canvas; high contrast swaps
     the loading shape to a solid system colour so it still reads as progress. */
  .ab-sidebar-progress-fill,
  .ab-agent-browser-progress-fill { background: Highlight; }
  .ab-sidebar-divider,
  .ab-agent-browser-divider { background: CanvasText; }
  .ab-agent-browser-button,
  .ab-sidebar-button { outline: none; }
  .ab-agent-browser-button:focus-visible,
  .ab-agent-browser-dock:focus-visible,
  .ab-sidebar-button:focus-visible {
    outline: 2px solid CanvasText;
    outline-offset: -2px;
  }
}
`

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function finiteNumber(value, fallback = 0) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function clamp(value, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, value))
}

function viewportOf(viewport) {
  const width = Math.max(320, finiteNumber(viewport?.width, 1280))
  const height = Math.max(240, finiteNumber(viewport?.height, 800))
  return { width, height }
}

export function defaultGeometry(viewport) {
  const size = viewportOf(viewport)
  const width = clamp(Math.round(size.width * 0.72), MIN_WINDOW.width, Math.min(1100, size.width - 24))
  const height = clamp(Math.round(size.height * 0.72), MIN_WINDOW.height, Math.min(760, size.height - 24))
  return {
    x: clamp(Math.round(size.width - width - WINDOW_MARGIN), 0, Math.max(0, size.width - width)),
    y: clamp(WINDOW_MARGIN, 0, Math.max(0, size.height - height)),
    width,
    height,
  }
}

export function cascadeGeometry(geometry, index, viewport) {
  const base = clampGeometry(geometry, viewport)
  const size = viewportOf(viewport)
  const ordinal = Math.max(0, Math.floor(finiteNumber(index, 0)))
  const maxY = Math.max(0, size.height - base.height)
  const stepsX = Math.floor(base.x / CASCADE_OFFSET)
  const stepsY = Math.floor(maxY / CASCADE_OFFSET)
  const steps = Math.max(stepsX, stepsY)
  if (steps === 0) return base
  const slot = ordinal % (steps + 1)
  const offsetX = stepsX > 0 ? Math.min(slot, stepsX) * CASCADE_OFFSET : 0
  const offsetY = stepsY > 0 ? Math.min(slot, stepsY) * CASCADE_OFFSET : 0
  return clampGeometry({ ...base, x: base.x - offsetX, y: base.y + offsetY }, viewport)
}

function normalizeText(value) {
  return String(value ?? '').replace(/\s+/gu, ' ').trim()
}

function truncateText(value, maxChars) {
  const characters = Array.from(String(value ?? ''))
  if (characters.length <= maxChars) return characters.join('')
  if (maxChars <= 0) return ''
  if (maxChars === 1) return '…'
  return `${characters.slice(0, maxChars - 1).join('')}…`
}

export function boundedAxText(value, maxChars = MAX_AX_TEXT_CHARS) {
  const limit = Math.max(0, Math.floor(finiteNumber(maxChars, MAX_AX_TEXT_CHARS)))
  let entries
  if (Array.isArray(value)) {
    entries = value.map(item => {
      if (typeof item === 'string') return normalizeText(item)
      if (!isRecord(item)) return ''
      const role = normalizeText(item.role ?? item.type)
      const name = normalizeText(item.name ?? item.label ?? item.value)
      if (role && name) return `${role}: ${name}`
      return name || role
    }).filter(Boolean)
  } else {
    entries = [normalizeText(value)]
  }
  return truncateText(entries.filter(Boolean).join('; '), limit)
}

export function accessibleSummary(input, { maxChars = 4000 } = {}) {
  const limit = Math.max(0, Math.floor(finiteNumber(maxChars, 4000)))
  const url = normalizeText(input?.url) || 'about:blank'
  const title = normalizeText(input?.title) || normalizeText(input?.sessionTitle) || 'Untitled'
  const control = normalizeText(input?.control) || 'agent'
  const status = normalizeText(input?.status) || 'idle'
  const prefix = `URL: ${url} | Title: ${title} | Control: ${control} | Status: ${status}`
  const ax = boundedAxText(input?.axText, Math.max(0, limit - prefix.length - 6))
  return truncateText(ax ? `${prefix} | AX: ${ax}` : prefix, limit)
}

export function validateHostEnvelope(message, expected) {
  if (!isRecord(message) || !isRecord(expected)) return false
  if (typeof expected.sessionId !== 'string' || message.sessionId !== expected.sessionId) return false
  const targetId = message.targetId ?? message.metadata?.targetId
  const generation = message.generation ?? message.metadata?.generation
  return typeof targetId === 'string'
    && targetId.length > 0
    && targetId === expected.targetId
    && Number.isInteger(generation)
    && generation >= 0
    && generation === expected.generation
}

export function inputEnvelope(event, identity) {
  if (!isRecord(identity)
    || typeof identity.targetId !== 'string'
    || identity.targetId.length === 0
    || !Number.isInteger(identity.generation)
    || identity.generation < 0) {
    throw new Error('Input identity is missing targetId or generation')
  }
  return { type: 'input', event, targetId: identity.targetId, generation: identity.generation }
}

export function viewerHello(sessionId, visible) {
  return { type: 'hello', sessionId, receiveFrames: visible === true }
}

export function createRafCoalescer({ requestFrame, cancelFrame } = {}) {
  const request = requestFrame ?? globalThis.requestAnimationFrame?.bind(globalThis)
  const cancel = cancelFrame ?? globalThis.cancelAnimationFrame?.bind(globalThis)
  let frameId = null
  let pending = null
  const invoke = () => {
    frameId = null
    const current = pending
    pending = null
    current?.run(current.value)
  }
  return {
    schedule(value, run) {
      pending = { value, run }
      if (frameId === null) frameId = request(invoke)
    },
    flush() {
      if (frameId !== null) cancel?.(frameId)
      invoke()
    },
    cancel() {
      if (frameId !== null) cancel?.(frameId)
      frameId = null
      pending = null
    },
    get pending() { return pending !== null },
  }
}

export function sanitizeDialog(value) {
  if (value === null || value === undefined) return null
  if (!isRecord(value)) return null
  const type = typeof value.type === 'string' ? value.type : ''
  if (!['alert', 'confirm', 'prompt', 'beforeunload'].includes(type)) return null
  const dialog = { type, message: truncateText(normalizeText(value.message), MAX_DIALOG_MESSAGE_CHARS) }
  const defaultValue = value.defaultValue ?? value.defaultPrompt ?? value.promptText
  if (typeof defaultValue === 'string') dialog.defaultValue = truncateText(defaultValue, MAX_DIALOG_PROMPT_CHARS)
  return dialog
}

export function dialogResponseMessage(sessionId, { accept, promptText } = {}) {
  if (typeof accept !== 'boolean') throw new Error('Dialog accept must be boolean')
  const message = { type: 'dialog', sessionId, accept }
  if (typeof promptText === 'string') message.promptText = truncateText(promptText, MAX_DIALOG_PROMPT_CHARS)
  return message
}

export function clampGeometry(geometry, viewport) {
  const size = viewportOf(viewport)
  const width = clamp(finiteNumber(geometry?.width, MIN_WINDOW.width), MIN_WINDOW.width, Math.min(MAX_WINDOW.width, size.width))
  const height = clamp(finiteNumber(geometry?.height, MIN_WINDOW.height), MIN_WINDOW.height, Math.min(MAX_WINDOW.height, size.height))
  return {
    x: clamp(finiteNumber(geometry?.x, 0), 0, Math.max(0, size.width - width)),
    y: clamp(finiteNumber(geometry?.y, 0), 0, Math.max(0, size.height - height)),
    width,
    height,
  }
}

export function resizeGeometry(start, deltaX, deltaY, direction, viewport) {
  const size = viewportOf(viewport)
  let x = start.x
  let y = start.y
  let width = start.width
  let height = start.height
  if (direction.includes('e')) width = start.width + deltaX
  if (direction.includes('s')) height = start.height + deltaY
  if (direction.includes('w')) {
    width = start.width - deltaX
    x = start.x + deltaX
  }
  if (direction.includes('n')) {
    height = start.height - deltaY
    y = start.y + deltaY
  }
  width = clamp(width, MIN_WINDOW.width, Math.min(MAX_WINDOW.width, size.width))
  height = clamp(height, MIN_WINDOW.height, Math.min(MAX_WINDOW.height, size.height))
  if (direction.includes('w')) x = clamp(start.x + start.width - width, 0, Math.max(0, size.width - width))
  if (direction.includes('n')) y = clamp(start.y + start.height - height, 0, Math.max(0, size.height - height))
  x = clamp(x, 0, Math.max(0, size.width - width))
  y = clamp(y, 0, Math.max(0, size.height - height))
  return { x, y, width, height }
}

export function contentRect(containerWidth, containerHeight, frameWidth, frameHeight) {
  const cw = Math.max(0, finiteNumber(containerWidth))
  const ch = Math.max(0, finiteNumber(containerHeight))
  const fw = Math.max(1, finiteNumber(frameWidth, 1))
  const fh = Math.max(1, finiteNumber(frameHeight, 1))
  if (cw === 0 || ch === 0) return { x: 0, y: 0, width: 0, height: 0 }
  const scale = Math.min(cw / fw, ch / fh)
  const width = fw * scale
  const height = fh * scale
  return { x: (cw - width) / 2, y: (ch - height) / 2, width, height }
}

export function viewportSize(metadata, fallback) {
  const viewport = metadata?.viewport
  const width = finiteNumber(viewport?.width, finiteNumber(metadata?.width, finiteNumber(metadata?.deviceWidth, fallback?.width)))
  const height = finiteNumber(viewport?.height, finiteNumber(metadata?.height, finiteNumber(metadata?.deviceHeight, fallback?.height)))
  return { width: Math.max(1, width), height: Math.max(1, height) }
}

export function toPagePoint(clientX, clientY, canvasRect, metadata, fallback) {
  if (!canvasRect) return null
  const viewport = viewportSize(metadata, fallback)
  const fitted = contentRect(canvasRect.width, canvasRect.height, viewport.width, viewport.height)
  if (fitted.width <= 0 || fitted.height <= 0) return null
  const x = clientX - canvasRect.left - fitted.x
  const y = clientY - canvasRect.top - fitted.y
  if (x < 0 || y < 0 || x > fitted.width || y > fitted.height) return null
  return {
    x: clamp((x / fitted.width) * viewport.width, 0, viewport.width - 1),
    y: clamp((y / fitted.height) * viewport.height, 0, viewport.height - 1),
  }
}

export function modifierMask(event) {
  return (event?.altKey ? MODIFIER_ALT : 0)
    | (event?.ctrlKey ? MODIFIER_CTRL : 0)
    | (event?.metaKey ? MODIFIER_META : 0)
    | (event?.shiftKey ? MODIFIER_SHIFT : 0)
}

export function pointerButton(button) {
  if (button === 1) return 'middle'
  if (button === 2) return 'right'
  return 'left'
}

export function shouldSendText(event) {
  if (!event || event.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey) return false
  return typeof event.key === 'string' && Array.from(event.key).length === 1
}

export function keyPayload(action, event) {
  return {
    kind: 'key',
    action,
    key: String(event?.key ?? ''),
    code: String(event?.code ?? ''),
    modifiers: modifierMask(event),
  }
}

export function mousePayload(action, point, event) {
  const buttons = Number.isInteger(event?.buttons) ? event.buttons : action === 'move' ? 0 : event?.button === 2 ? 2 : event?.button === 1 ? 1 : 1
  return {
    kind: 'mouse',
    action,
    x: point.x,
    y: point.y,
    button: action === 'move' && buttons === 0 ? 'none' : pointerButton(event?.button),
    buttons,
    clickCount: action === 'press' || action === 'release' ? Math.max(1, finiteNumber(event?.detail, 1)) : 0,
    modifiers: modifierMask(event),
  }
}

export function wheelPayload(point, event) {
  return {
    kind: 'wheel',
    x: point.x,
    y: point.y,
    deltaX: finiteNumber(event?.deltaX),
    deltaY: finiteNumber(event?.deltaY),
    modifiers: modifierMask(event),
  }
}

export function textChunks(text, maxChars = 12_000, maxBytes = 48 * 1024) {
  const value = String(text ?? '')
  if (!value) return []
  const encoder = new TextEncoder()
  const chunks = []
  let current = ''
  let chars = 0
  let bytes = 0
  for (const character of value) {
    const size = encoder.encode(character).length
    if (current && (chars >= maxChars || bytes + size > maxBytes)) {
      chunks.push(current)
      current = ''
      chars = 0
      bytes = 0
    }
    current += character
    chars += 1
    bytes += size
  }
  if (current) chunks.push(current)
  return chunks
}

export function normalizeHttpUrl(input) {
  const raw = String(input ?? '').trim()
  if (!raw || Array.from(raw).some(character => character.charCodeAt(0) <= 0x20 || character.charCodeAt(0) === 0x7f)) {
    throw new Error('invalid-address')
  }
  if (/^[A-Za-z][A-Za-z\d+.-]*:\/\//u.test(raw) && !/^https?:\/\//iu.test(raw)) {
    throw new Error('invalid-address')
  }
  const candidate = /^https?:\/\//iu.test(raw) ? raw : `https://${raw}`
  let url
  try { url = new URL(candidate) } catch { throw new Error('invalid-address') }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('invalid-address')
  if (url.username || url.password) throw new Error('invalid-address')
  return url.href
}

export function cursorKind(value) {
  return typeof value === 'string' && CURSOR_KINDS.has(value) ? value : 'default'
}

export function parseHostMessage(raw) {
  if (typeof raw !== 'string') throw new Error('Host message must be text')
  let value
  try { value = JSON.parse(raw) } catch { throw new Error('Host message is not valid JSON') }
  if (!isRecord(value) || typeof value.type !== 'string') throw new Error('Host message has no type')
  if (value.type === 'frame') {
    if (typeof value.data !== 'string' || value.data.length > MAX_FRAME_CHARS) throw new Error('Invalid frame payload')
    if (value.mime !== undefined && value.mime !== 'image/jpeg') throw new Error('Unsupported frame MIME')
  }
  if (value.type === 'reveal' && (typeof value.sessionId !== 'string' || value.sessionId.length === 0)) {
    throw new Error('Invalid reveal payload')
  }
  return value
}

export function revealHello(sessionId) {
  return { type: 'hello', sessionId, receiveFrames: false }
}

export function applyReveal(store, sessionId, message) {
  if (message?.type === 'reveal' && message.sessionId === sessionId) store.open(sessionId, true)
}

export function connectRevealListener({ connection, sessionId, store, onError, onReveal }) {
  const reveal = typeof onReveal === 'function' ? onReveal : (id, message) => applyReveal(store, id, message)
  let disposed = false
  let socket
  let retry
  let attempt = 0
  const schedule = () => {
    if (disposed) return
    if (retry !== undefined) clearTimeout(retry)
    const delay = Math.min(5000, 250 * 2 ** attempt)
    attempt += 1
    retry = setTimeout(connect, delay)
  }
  const connect = () => {
    if (disposed) return
    if (retry !== undefined) clearTimeout(retry)
    try {
      socket = connection.openWebSocket(WS_PATH)
    } catch (error) {
      onError?.(error)
      schedule()
      return
    }
    socket.addEventListener('open', () => {
      attempt = 0
      socket.send(JSON.stringify(revealHello(sessionId)))
    }, { once: true })
    socket.addEventListener('message', event => {
      try {
        const message = parseHostMessage(event.data)
        if (message?.type === 'reveal' && message.sessionId === sessionId) reveal(sessionId, message)
      } catch (error) {
        onError?.(error)
      }
    })
    socket.addEventListener('error', () => {})
    socket.addEventListener('close', () => {
      if (!disposed) schedule()
    }, { once: true })
  }
  connect()
  return () => {
    disposed = true
    if (retry !== undefined) clearTimeout(retry)
    socket?.close(1000, 'Agent Browser reveal listener closed')
  }
}

/**
 * Bring one Session's page forward on the surface the user is actually using.
 *
 * The decision is pure (`pickOpenTarget`); this wrapper only performs it, and a
 * Sidebar that refuses the open degrades to the floating window instead of
 * swallowing the reveal. An absent `sidebarRight` service — the whole Web branch
 * without the right column, or a Host that never provides it — always lands on
 * the window, which is the historical behaviour.
 * @param options - `{ store, sidebarRight, sessionId, url, state }`.
 * @returns the band the reveal actually landed on.
 */
export function openAgentBrowser(options = {}) {
  const { store, sidebarRight, sessionId } = options
  const snapshot = store?.getSnapshot?.()
  const state = options.state ?? snapshot?.sessions?.[sessionId]
  // A Sidebar whose services resolved but whose body seat declined would open a tab
  // the column refuses to draw, so the store flag — set only when the body took —
  // is what says a Sidebar tab can actually be shown. Without a store snapshot at
  // all (a bare runtime call) the service face alone decides.
  const surfaceReady = snapshot ? snapshot.sidebarAvailable === true : true
  const target = pickOpenTarget({
    pinned: state?.dock ?? null,
    floatVisible: state?.open === true && state?.minimized !== true,
    sidebarMounted: options.sidebarMounted === true || state?.sidebar === true,
    sidebarAvailable: surfaceReady && typeof sidebarRight?.openTabIn === 'function',
  })
  if (target === 'sidebar') {
    try {
      sidebarRight.openTabIn(sessionId, SIDEBAR_TAB_KIND, options.url ? { params: { url: options.url } } : {})
      return 'sidebar'
    } catch {
      /* A Sidebar that cannot host this tab must not cost the user their page. */
    }
  }
  store?.open(sessionId, true)
  return 'float'
}

export function frameAck(sessionId, message) {
  return { type: 'frameAck', sessionId, frameId: message.frameId }
}

/**
 * Merge one viewer's three visibility sources into its own frame-stream state.
 *
 * A viewer stops wanting frames when the floating window is minimized, when the
 * document is hidden, or — for a right-Sidebar tab — when its tab is not the
 * foreground tab of an expanded pane. Each source is opt-in: an absent source
 * never hides a viewer on its own.
 * @param sources - `{ minimized, documentVisible, tabVisible }` flags.
 * @returns `true` while this viewer wants frames.
 */
export function composeViewerActive(sources = {}) {
  if (sources.minimized === true) return false
  if (sources.documentVisible === false) return false
  if (sources.tabVisible === false) return false
  return true
}

/**
 * Merge per-viewer states into the runtime-level frame-stream decision.
 *
 * Frames flow while at least one attached viewer is visible; the socket lives
 * while at least one viewer is attached, visible or not.
 * @param states - one entry per attached viewer, `null` entries are ignored.
 * @returns whether any viewer is attached and whether any wants frames.
 */
export function mergeViewerStates(states = []) {
  let attached = false
  let visible = false
  for (const state of states) {
    if (!state) continue
    attached = true
    if (state.visible === true) visible = true
  }
  return { attached, visible }
}

/**
 * Choose which surface an agent reveal should bring forward for one Session.
 *
 * The user's explicit band wins; otherwise an already-visible floating window is
 * revealed instead of opening a second surface, an open Sidebar tab is revealed
 * in place, and a Session with neither opens in the Sidebar when the Sidebar
 * exists. Without the Sidebar the behaviour is exactly the historical float.
 * @param state - `{ pinned, floatVisible, sidebarMounted, sidebarAvailable }`.
 * @returns the destination band, `'float'` or `'sidebar'`.
 */
export function pickOpenTarget(state = {}) {
  if (state.pinned === 'float') return 'float'
  const sidebarAvailable = state.sidebarAvailable === true
  if (!sidebarAvailable) return 'float'
  if (state.pinned === 'sidebar') return 'sidebar'
  if (state.floatVisible === true) return 'float'
  if (state.sidebarMounted === true) return 'sidebar'
  return 'sidebar'
}

/**
 * A frame identity marker the desktop shell's keyboard router already recognizes.
 *
 * `apps/desktop/src/preload-app.ts:41-51` decides whether a keystroke belongs to an
 * embedded page by matching `document.activeElement` against
 * `iframe[data-sidebar-browser-frame]` / `webview[data-sidebar-browser-frame]` plus a
 * `name` equality check. Our body is a canvas in the host document, so it never matches
 * today — this marker is the declarative half of the fix: an A1/A2 native-guest backend
 * that reuses the same value and `name` inherits the routing with no further change.
 */
export const SIDEBAR_FRAME_MARKER = 'agent-browser'

/**
 * The frame name a sidebar browser tab publishes for its own document.
 * @param sessionId - Session whose tab this is.
 * @param tabId - the Dockkit tab record id.
 * @returns a stable name the keyboard router can match on.
 */
export function sidebarFrameName(sessionId, tabId) {
  return `${SIDEBAR_FRAME_MARKER}:${sessionId}:${tabId ?? 'tab'}`
}

/**
 * Chords the DSH shortcut table binds that a live web page also wants.
 *
 * Every row is a registered DSH command, with the source that registers it named in the
 * comment; `reserved` marks the ones a browser (or Electron menu) grabs before any page
 * script can see them, so the guard is best-effort there and the real cure is a native
 * guest. Logical `primary` is Meta on macOS and Control elsewhere
 * (`packages/client/shortcuts/src/binding.ts:13`).
 *
 * - primary+KeyR  → `page.refresh` (ui-sidebar-right/src/client/shortcuts.ts:66)
 * - primary+KeyW  → `page.close`   (same row, close variant)
 * - primary+KeyT  → `browser.new`  (ui-sidebar-browser/src/client/index.ts:50, desktop binding)
 * - primary+KeyK  → `session.search` (ui-workspace/src/client/shortcuts.ts:86)
 * - primary+KeyN  → `session.new`    (ui-workspace/src/client/shortcuts.ts:85)
 * - primary+KeyO  → `workspace.add`  (ui-workspace/src/client/shortcuts.ts:87)
 * - primary+KeyP  → `workspace.files` (ui-sidebar-files/src/client/index.ts:134, desktop)
 * - primary+KeyB  → `layout.sidebar.toggle` (ui-layout/src/client/index.ts:209, desktop)
 * - primary+Comma → `settings.open`  (ui-settings-general/src/client/index.ts:216, desktop)
 * - primary+Slash → `shortcuts.open` (ui-shortcuts/src/client/index.ts:50)
 * - control+Backquote → `terminal.new` (ui-sidebar-terminal/src/client/index.ts:58)
 * Web variants moved off the browser's own chords to `primary+alt` / `primary+shift`
 * (`ui-sidebar-browser/src/client/index.ts:53`, `ui-sidebar-files/src/client/index.ts:137`,
 * `ui-sidebar-right/src/client/shortcuts.ts:67`) and are matched by `sidebarBinding`.
 */
export const HOST_SHORTCUT_CONFLICTS = Object.freeze([
  Object.freeze({ code: 'KeyR', shift: false, id: 'page.refresh', reserved: true }),
  Object.freeze({ code: 'KeyR', shift: true, id: 'forceReload', reserved: true }),
  Object.freeze({ code: 'KeyW', shift: false, id: 'page.close', reserved: true }),
  Object.freeze({ code: 'KeyT', shift: false, id: 'browser.new', reserved: true }),
  Object.freeze({ code: 'KeyN', shift: false, id: 'session.new', reserved: true }),
  Object.freeze({ code: 'KeyK', shift: false, id: 'session.search', reserved: false }),
  Object.freeze({ code: 'KeyO', shift: false, id: 'workspace.add', reserved: true }),
  Object.freeze({ code: 'KeyP', shift: false, id: 'workspace.files', reserved: true }),
  Object.freeze({ code: 'KeyB', shift: false, id: 'layout.sidebar.toggle', reserved: false }),
  Object.freeze({ code: 'Comma', shift: false, id: 'settings.open', reserved: false }),
  Object.freeze({ code: 'Slash', shift: false, id: 'shortcuts.open', reserved: false }),
  Object.freeze({ code: 'Backquote', shift: false, controlOnly: true, id: 'terminal.new', reserved: false }),
])

/**
 * Whether a key event is one of the conflicting chords, as DSH itself would match it.
 * @param event - a keyboard event (`code`, `metaKey`, `ctrlKey`, `shiftKey`).
 * @param platform - `'macos'` selects Meta as `primary`; anything else selects Control.
 * @returns the matching conflict row, or `undefined` when the key belongs to the page.
 */
export function hostShortcutConflict(event, platform = 'macos') {
  if (!event || event.altKey === true) return undefined
  for (const row of HOST_SHORTCUT_CONFLICTS) {
    if (row.code !== event.code) continue
    // `terminal.new` is bound to Control+Backquote on every platform, Meta included,
    // so it is matched before the platform's primary rule is consulted.
    if (row.controlOnly === true) {
      if (event.ctrlKey === true && row.shift === (event.shiftKey === true)) return row
      continue
    }
    const primary = platform === 'macos' ? event.metaKey === true : event.ctrlKey === true
    // A chord carrying the other side's modifier is not this platform's `primary` binding.
    const other = platform === 'macos' ? event.ctrlKey === true : event.metaKey === true
    if (!primary || other) continue
    if (row.shift === (event.shiftKey === true)) return row
  }
  return undefined
}

/**
 * The shared per-Session browser runtime.
 *
 * One runtime owns one WebSocket, the page identity, the newest decoded frame and
 * every Host-driven store field (status, control, history, dialog). Floating
 * windows and right-Sidebar tabs are *viewers* of the same runtime: attaching a
 * viewer opens the socket, the last detach closes it, and the frame stream pauses
 * only while no viewer is visible. Nothing here touches React, so the invariant
 * "one Session, one page state source, one socket" is testable on its own.
 * @param options - `{ sessionId, store, connection, getText, openWebSocket }`.
 * @returns the runtime face consumed by every presentation shell.
 */
export function createSessionRuntime(options = {}) {
  const sessionId = options.sessionId
  const store = options.store
  const getText = typeof options.getText === 'function' ? options.getText : key => key
  const openWebSocket = typeof options.openWebSocket === 'function'
    ? options.openWebSocket
    : path => options.connection.openWebSocket(path)
  const onEmpty = typeof options.onEmpty === 'function' ? options.onEmpty : () => {}

  const viewers = new Map()
  const frameListeners = new Set()
  const invalidateListeners = new Set()
  let viewerSequence = 0
  let socket = null
  let reconnectTimer = null
  let attempt = 0
  let disposed = false
  let identity = { targetId: null, generation: null }
  let frameToken = 0
  let frame = null
  let cursor = 'default'

  const statusOf = () => {
    const current = store.getSnapshot().sessions[sessionId]
    return (current && current.status) || { kind: 'idle' }
  }
  const controlOf = () => (store.getSnapshot().sessions[sessionId]?.control === 'user' ? 'user' : 'agent')

  const merged = () => mergeViewerStates([...viewers.values()])
  const wantsFrames = () => merged().visible

  const emitFrame = () => {
    for (const listener of [...frameListeners]) listener(frame)
  }
  const emitInvalidate = () => {
    for (const listener of [...invalidateListeners]) listener()
  }
  const dropFrame = () => {
    frameToken += 1
    frame?.bitmap?.close?.()
    frame = null
    emitFrame()
  }

  function send(message) {
    if (!socket || socket.readyState !== 1) {
      if (statusOf().kind !== 'offline') {
        store.setStatus(sessionId, {
          kind: 'offline',
          message: getText('offline'),
          url: statusOf().url,
          title: statusOf().title,
        })
      }
      return false
    }
    socket.send(JSON.stringify(message))
    return true
  }

  function sendInput(event) {
    let message
    try {
      message = inputEnvelope(event, identity)
    } catch (error) {
      store.setStatus(sessionId, {
        kind: 'error',
        message: error.message,
        url: statusOf().url,
        title: statusOf().title,
      })
      return false
    }
    return send(message)
  }

  function sendText(text) {
    let ok = true
    for (const chunk of textChunks(text)) {
      if (!sendInput({ kind: 'text', text: chunk })) {
        ok = false
        break
      }
    }
    return ok
  }

  function takeControl() {
    if (controlOf() === 'user') return
    store.setControl(sessionId, 'user')
    send({ type: 'takeControl', sessionId })
  }

  function resumeAgent() {
    store.setControl(sessionId, 'agent')
    send({ type: 'resumeAgent', sessionId })
  }

  function navigate(input) {
    let url
    try {
      url = normalizeHttpUrl(input)
    } catch {
      store.setStatus(sessionId, {
        kind: 'error',
        message: getText('invalidAddress'),
        url: statusOf().url,
        title: statusOf().title,
      })
      return false
    }
    send({ type: 'navigate', url })
    return true
  }

  function respondDialog(accept, promptText) {
    if (send(dialogResponseMessage(sessionId, { accept, promptText }))) {
      store.setDialog(sessionId, null)
      return true
    }
    return false
  }

  function clearReconnect() {
    if (reconnectTimer !== null) clearTimeout(reconnectTimer)
    reconnectTimer = null
  }

  function scheduleReconnect() {
    if (disposed || !merged().attached) return
    clearReconnect()
    const delay = Math.min(5000, 250 * 2 ** attempt)
    attempt += 1
    reconnectTimer = setTimeout(connect, delay)
  }

  async function handleMessage(event) {
    let message
    try {
      message = parseHostMessage(event.data)
    } catch (error) {
      store.setStatus(sessionId, { kind: 'error', message: error.message })
      return
    }
    if (message.sessionId !== undefined && message.sessionId !== sessionId) return
    if (message.type === 'status') {
      const previous = identity
      const targetId = typeof message.targetId === 'string' && message.targetId.length > 0 ? message.targetId : previous.targetId
      const generation = Number.isInteger(message.generation) && message.generation >= 0 ? message.generation : previous.generation
      if (targetId !== previous.targetId || generation !== previous.generation) {
        identity = { targetId, generation }
        dropFrame()
        cursor = 'default'
        emitInvalidate()
      }
      const current = statusOf()
      const approvalCode = message.code === 'APPROVAL_REQUIRED' || message.code === 'NAVIGATION_APPROVAL'
      const kind = message.ready === false && approvalCode ? 'approval' : message.ready ? 'ready' : 'connecting'
      const url = typeof message.url === 'string' ? message.url : current.url
      const axText = message.axText ?? message.summary ?? message.accessibility?.text ?? (url !== current.url ? '' : current.axText)
      store.setStatus(sessionId, {
        kind,
        url,
        title: typeof message.title === 'string' ? message.title : current.title,
        sessionTitle: typeof message.sessionTitle === 'string' ? message.sessionTitle : current.sessionTitle,
        message: typeof message.message === 'string' ? message.message : '',
        axText,
      })
      if (message.control === 'user' || message.control === 'agent') store.setControl(sessionId, message.control)
      const capabilities = isRecord(message.capabilities) ? message.capabilities : null
      if (capabilities) store.setHistory(sessionId, {
        ...(typeof capabilities.back === 'boolean' ? { back: capabilities.back } : {}),
        ...(typeof capabilities.forward === 'boolean' ? { forward: capabilities.forward } : {}),
      })
      if (message.dialog !== undefined) store.setDialog(sessionId, message.dialog)
      attempt = 0
      return
    }
    if (message.type === 'dialog') {
      store.setDialog(sessionId, message.open === false ? null : message.dialog ?? message)
      return
    }
    if (message.type === 'error') {
      const code = typeof message.code === 'string' ? message.code : 'ERROR'
      const operation = message.operation
      if (HISTORY_UNSUPPORTED.has(code) && operation === 'back') store.setHistory(sessionId, { back: false })
      if (HISTORY_UNSUPPORTED.has(code) && operation === 'forward') store.setHistory(sessionId, { forward: false })
      const approval = code === 'APPROVAL_REQUIRED' || code === 'NAVIGATION_APPROVAL'
      const current = statusOf()
      store.setStatus(sessionId, {
        kind: approval ? 'approval' : 'error',
        code,
        message: typeof message.message === 'string' ? message.message : code,
        url: current.url,
        title: current.title,
      })
      return
    }
    if (message.type !== 'frame') return
    if (!validateHostEnvelope(message, { sessionId, ...identity })) {
      send(frameAck(sessionId, message))
      return
    }
    const token = ++frameToken
    let bitmap
    try {
      bitmap = await decodeJpeg(message.data, message.mime)
    } catch (error) {
      store.setStatus(sessionId, {
        kind: 'error',
        message: error.message,
        url: statusOf().url,
        title: statusOf().title,
      })
      send(frameAck(sessionId, message))
      return
    }
    if (token !== frameToken || disposed || !validateHostEnvelope(message, { sessionId, ...identity })) {
      bitmap.close?.()
      send(frameAck(sessionId, message))
      return
    }
    const fallback = frame ? { width: frame.width, height: frame.height } : { width: 1280, height: 800 }
    const size = viewportSize(message.metadata, fallback)
    frame?.bitmap?.close?.()
    frame = { bitmap, width: size.width, height: size.height, metadata: message.metadata ?? {} }
    cursor = cursorKind(message.metadata?.cursor)
    const current = statusOf()
    if (current.kind !== 'ready' && current.kind !== 'error' && current.kind !== 'approval') {
      store.setStatus(sessionId, { kind: 'ready', url: current.url, title: current.title })
    }
    emitFrame()
    send(frameAck(sessionId, message))
  }

  function connect() {
    if (disposed || !merged().attached) return
    clearReconnect()
    store.setStatus(sessionId, { kind: 'connecting', url: statusOf().url, title: statusOf().title })
    let next
    try {
      next = openWebSocket(WS_PATH)
    } catch (error) {
      store.setStatus(sessionId, {
        kind: 'error',
        message: error.message,
        url: statusOf().url,
        title: statusOf().title,
      })
      scheduleReconnect()
      return
    }
    socket = next
    socket.addEventListener('open', () => {
      attempt = 0
      send(viewerHello(sessionId, wantsFrames()))
    }, { once: true })
    socket.addEventListener('message', handleMessage)
    socket.addEventListener('error', () => {
      const current = statusOf()
      store.setStatus(sessionId, {
        kind: 'offline',
        message: getText('offline'),
        url: current.url,
        title: current.title,
      })
    })
    socket.addEventListener('close', () => {
      if (socket === next) socket = null
      emitInvalidate()
      scheduleReconnect()
    }, { once: true })
  }

  function attachViewer(kind, visible) {
    if (disposed) return null
    const viewerKind = VIEWER_KINDS.includes(kind) ? kind : 'viewer'
    viewerSequence += 1
    const viewerId = `${viewerKind}:${viewerSequence}`
    const wasAttached = merged().attached
    viewers.set(viewerId, { kind: viewerKind, visible: visible === true })
    if (!wasAttached) {
      attempt = 0
      connect()
    } else {
      // The socket exists; the stream may still need waking for this viewer.
      syncViewerFrames()
    }
    return viewerId
  }

  function setViewerVisible(viewerId, visible) {
    const viewer = viewers.get(viewerId)
    if (!viewer || viewer.visible === (visible === true)) return
    viewers.set(viewerId, { ...viewer, visible: visible === true })
    syncViewerFrames()
  }

  function syncViewerFrames() {
    if (disposed || !socket || socket.readyState !== 1) return
    send(viewerHello(sessionId, wantsFrames()))
  }

  function detachViewer(viewerId) {
    if (!viewers.delete(viewerId)) return
    if (!merged().attached) {
      clearReconnect()
      const current = socket
      socket = null
      current?.close(1000, 'Agent Browser viewers detached')
      dropFrame()
      store.setStatus(sessionId, { kind: 'idle' })
      onEmpty(sessionId)
    }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    viewers.clear()
    clearReconnect()
    const current = socket
    socket = null
    current?.close(1000, 'Agent Browser runtime disposed')
    dropFrame()
    frameListeners.clear()
    invalidateListeners.clear()
  }

  return {
    sessionId,
    get frame() { return frame },
    get cursor() { return cursor },
    get identity() { return identity },
    get socketReady() { return socket?.readyState === 1 },
    get viewerCount() { return viewers.size },
    get disposed() { return disposed },
    viewerKinds: () => [...viewers.values()].map(viewer => viewer.kind),
    wantsFrames,
    send,
    sendInput,
    sendText,
    takeControl,
    resumeAgent,
    navigate,
    reload: () => send({ type: 'reload' }),
    back: () => send({ type: 'back', sessionId }),
    forward: () => send({ type: 'forward', sessionId }),
    respondDialog,
    dialogMessage: (accept, promptText) => dialogResponseMessage(sessionId, { accept, promptText }),
    attachViewer,
    detachViewer,
    setViewerVisible,
    syncViewerFrames,
    subscribeFrame(listener) {
      frameListeners.add(listener)
      return () => frameListeners.delete(listener)
    },
    subscribeInvalidate(listener) {
      invalidateListeners.add(listener)
      return () => invalidateListeners.delete(listener)
    },
    dispose,
  }
}

/**
 * The per-Session runtime table shared by every presentation surface.
 *
 * The registry is the only place that may build a runtime, so a floating window
 * and a right-Sidebar tab opened for the same Session provably share one socket
 * and one frame stream. Runtimes are dropped when their last viewer detaches.
 * @param options - `{ connection, store, getText, openWebSocket }`.
 * @returns `{ acquire, peek, sidebarMounted, disposeAll }`.
 */
export function createRuntimeRegistry(options = {}) {
  const store = options.store
  const runtimes = new Map()
  const getText = typeof options.getText === 'function' ? options.getText : key => key
  return {
    acquire(sessionId) {
      const existing = runtimes.get(sessionId)
      if (existing && !existing.disposed) return existing
      const runtime = createSessionRuntime({
        ...options,
        sessionId,
        store,
        getText,
        onEmpty: id => { if (runtimes.get(id) === runtime) runtimes.delete(id) },
      })
      runtimes.set(sessionId, runtime)
      return runtime
    },
    peek(sessionId) {
      const runtime = runtimes.get(sessionId)
      return runtime && !runtime.disposed ? runtime : undefined
    },
    sidebarMounted(sessionId) {
      return runtimes.get(sessionId)?.viewerKinds().includes(VIEWER_KINDS[1]) === true
    },
    count() { return runtimes.size },
    disposeAll() {
      for (const runtime of [...runtimes.values()]) runtime.dispose()
      runtimes.clear()
    },
  }
}

/**
 * One viewer's presence in the shared runtime across React renders.
 * @param sessionId - Session whose runtime is shared.
 * @param options - `{ kind, active, registry }`.
 * @returns the runtime the shell renders, or `undefined` without a registry.
 */
function useRuntimeViewer(sessionId, options) {
  const { kind, active, attach, registry } = options
  // Acquired every render, never cached across renders: the registry drops an
  // empty runtime, and a shell must attach to whichever entry currently owns the
  // Session's socket rather than to an orphan it remembered.
  const runtime = registry ? registry.acquire(sessionId) : undefined
  const viewerRef = React.useRef(null)
  const attached = attach !== false
  React.useEffect(() => {
    if (!runtime || !attached) return undefined
    viewerRef.current = runtime.attachViewer(kind, active !== false)
    return () => {
      const viewerId = viewerRef.current
      viewerRef.current = null
      if (viewerId !== null) runtime.detachViewer(viewerId)
    }
  }, [attached, kind, runtime])
  React.useEffect(() => {
    if (runtime && viewerRef.current !== null) runtime.setViewerVisible(viewerRef.current, active !== false)
  }, [active, runtime])
  return runtime
}

/**
 * Track whether the document is visible; a hidden tab wants no frames.
 * @returns `true` while the page can be seen.
 */
function useDocumentVisible() {
  const [visible, setVisible] = React.useState(() => !isDocumentHidden())
  React.useEffect(() => {
    if (typeof document === 'undefined') return undefined
    const update = () => setVisible(document.visibilityState !== 'hidden')
    document.addEventListener('visibilitychange', update)
    return () => document.removeEventListener('visibilitychange', update)
  }, [])
  return visible
}

/**
 * The presentation half of one Agent Browser surface: newest frame, cursor,
 * click ripple and every canvas input handler, driven by a shared runtime.
 *
 * Both the floating window and the right-Sidebar tab call this; neither owns a
 * socket, an identity, or a copy of the input pipeline.
 * @param options - `{ sessionId, store, runtime, t, status, onDropFrame }`.
 * @returns refs plus canvas/keyboard handlers and the accessible summary text.
 */
function useBrowserStage(options) {
  const { sessionId, store, runtime, t } = options
  const status = options.status
  const tRef = React.useRef(t)
  tRef.current = t
  const canvasRef = React.useRef(null)
  const keyboardRef = React.useRef(null)
  const frameRef = React.useRef(null)
  const cursorRef = React.useRef({ x: 0, y: 0, visible: false, kind: 'default', pressed: false })
  const rippleRef = React.useRef(null)
  const drawRafRef = React.useRef(null)
  const pointerMoveRef = React.useRef(null)
  const pressedKeysRef = React.useRef(new Map())
  const mouseDownRef = React.useRef(null)
  const composingRef = React.useRef(false)
  const compositionTextRef = React.useRef('')
  const compositionEndTextRef = React.useRef('')
  const skipInputRef = React.useRef(false)
  if (!pointerMoveRef.current) pointerMoveRef.current = createRafCoalescer()

  const scheduleDraw = React.useCallback(() => {
    if (drawRafRef.current !== null) return
    drawRafRef.current = requestAnimationFrame(() => {
      drawRafRef.current = null
      drawScene(canvasRef.current, frameRef.current, cursorRef.current, rippleRef.current)
    })
  }, [])

  const animateRipple = React.useCallback(() => {
    const ripple = rippleRef.current
    if (!ripple) return
    scheduleDraw()
    if (performance.now() - ripple.started < 180) requestAnimationFrame(animateRipple)
    else rippleRef.current = null
  }, [scheduleDraw])

  const clearHeldInputs = React.useCallback(() => {
    pressedKeysRef.current.clear()
    mouseDownRef.current = null
    canvasRef.current?.removeAttribute('data-key-active')
  }, [])

  const releaseHeldInputs = React.useCallback(() => {
    for (const payload of pressedKeysRef.current.values()) sendInputKey(payload)
    pressedKeysRef.current.clear()
    const mouse = mouseDownRef.current
    if (mouse) {
      runtime?.sendInput({
        kind: 'mouse', action: 'release', x: mouse.point.x, y: mouse.point.y,
        button: mouse.button, clickCount: 1, modifiers: mouse.modifiers,
      })
      mouseDownRef.current = null
    }
    canvasRef.current?.removeAttribute('data-key-active')
  }, [runtime])

  function sendInputKey(payload) {
    runtime?.sendInput({ ...payload, action: 'up' })
  }

  React.useEffect(() => {
    if (!runtime) return undefined
    frameRef.current = runtime.frame
    cursorRef.current = { ...cursorRef.current, kind: runtime.cursor }
    scheduleDraw()
    const unsubscribeFrame = runtime.subscribeFrame(next => {
      frameRef.current = next
      if (next) cursorRef.current = { ...cursorRef.current, kind: runtime.cursor }
      scheduleDraw()
    })
    const unsubscribeInvalidate = runtime.subscribeInvalidate(() => {
      frameRef.current = runtime.frame
      clearHeldInputs()
      pointerMoveRef.current.cancel()
      scheduleDraw()
    })
    return () => {
      unsubscribeFrame()
      unsubscribeInvalidate()
      releaseHeldInputs()
      pointerMoveRef.current.cancel()
      if (drawRafRef.current !== null) cancelAnimationFrame(drawRafRef.current)
      drawRafRef.current = null
    }
  }, [clearHeldInputs, releaseHeldInputs, runtime, scheduleDraw])

  React.useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return undefined
    const observer = new ResizeObserver(scheduleDraw)
    observer.observe(canvas)
    scheduleDraw()
    return () => observer.disconnect()
  }, [scheduleDraw])

  const sendInput = React.useCallback(event => runtime?.sendInput(event) ?? false, [runtime])
  const sendText = React.useCallback(text => runtime?.sendText(text) ?? false, [runtime])
  const takeControl = React.useCallback(() => runtime?.takeControl(), [runtime])

  const pointFromEvent = event => {
    const canvas = canvasRef.current
    if (!canvas) return null
    return toPagePoint(event.clientX, event.clientY, canvas.getBoundingClientRect(), frameRef.current?.metadata, frameRef.current)
  }

  const focusKeyboard = () => {
    keyboardRef.current?.focus({ preventScroll: true })
  }

  const onCanvasPointerDown = event => {
    if (event.button !== 0 && event.button !== 1 && event.button !== 2) return
    event.preventDefault()
    focusKeyboard()
    takeControl()
    const point = pointFromEvent(event)
    if (!point) return
    pointerMoveRef.current.flush()
    event.currentTarget.setPointerCapture(event.pointerId)
    cursorRef.current = { ...cursorRef.current, x: event.clientX - event.currentTarget.getBoundingClientRect().left, y: event.clientY - event.currentTarget.getBoundingClientRect().top, visible: true, pressed: true }
    rippleRef.current = { x: cursorRef.current.x, y: cursorRef.current.y, started: performance.now() }
    animateRipple()
    mouseDownRef.current = { point, button: pointerButton(event.button), modifiers: modifierMask(event) }
    sendInput(mousePayload('press', point, event))
  }

  const onCanvasPointerMove = event => {
    const rect = event.currentTarget.getBoundingClientRect()
    cursorRef.current = {
      ...cursorRef.current,
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
      visible: true,
      pressed: event.buttons !== 0,
    }
    scheduleDraw()
    const point = pointFromEvent(event)
    if (!point) return
    if (event.buttons !== 0) {
      takeControl()
      if (mouseDownRef.current) mouseDownRef.current.point = point
    }
    pointerMoveRef.current.schedule(mousePayload('move', point, event), payload => sendInput(payload))
  }

  const onCanvasPointerUp = event => {
    const point = pointFromEvent(event)
    pointerMoveRef.current.flush()
    cursorRef.current = { ...cursorRef.current, pressed: false }
    scheduleDraw()
    mouseDownRef.current = null
    if (point) sendInput(mousePayload('release', point, event))
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
  }

  const onCanvasPointerLeave = () => {
    pointerMoveRef.current.cancel()
    cursorRef.current = { ...cursorRef.current, visible: false, pressed: false }
    scheduleDraw()
  }

  const onCanvasWheel = event => {
    event.preventDefault()
    takeControl()
    const point = pointFromEvent(event)
    if (!point) return
    sendInput(wheelPayload(point, event))
  }

  // DSH binds chords a live web page also wants (`page.refresh` on primary+R,
  // `page.close` on primary+W, `browser.new` on primary+T, …; see
  // HOST_SHORTCUT_CONFLICTS). A Sidebar body that asked for the guard keeps those
  // chords out of the shell's window-level dispatcher while the page has focus, and
  // translates the two that mean something to a page: R reloads, W closes the tab.
  // The floating window passes no guard, so its keys keep flowing to `takeControl`
  // exactly as before.
  const guardHostShortcuts = options.hostShortcuts
  // Same rule DSH's own binding table uses: `primary` is Meta on macOS, Control
  // elsewhere (`packages/client/shortcuts/src/binding.ts:13`, applied at `:100`).
  const macHost = () => /Mac|iPhone|iPad|iPod/iu.test(
    String(globalThis.navigator?.userAgentData?.platform ?? globalThis.navigator?.platform
      ?? globalThis.navigator?.userAgent ?? ''),
  )
  const guardConflict = event => (
    guardHostShortcuts ? hostShortcutConflict(event, macHost() ? 'macos' : 'other') : undefined
  )

  const onKeyDown = event => {
    if (composingRef.current || event.isComposing || event.keyCode === 229) return
    const conflict = guardConflict(event)
    if (conflict !== undefined) {
      // Stop the chord before DSH's window listener can dispatch it, and never let the
      // browser's own default (reload, new tab, print) fire underneath the page either.
      event.preventDefault()
      event.stopPropagation()
      if (conflict.code === 'KeyR') guardHostShortcuts.onRefresh()
      else if (conflict.code === 'KeyW') guardHostShortcuts.onCloseTab()
      else sendInput(keyPayload('down', event))
      return
    }
    takeControl()
    if (shouldSendText(event)) {
      event.preventDefault()
      sendText(event.key)
      canvasRef.current?.setAttribute('data-key-active', 'true')
      return
    }
    const relay = event.key.length > 0 || event.key === 'Dead' || event.key === 'Process'
    if (!relay) return
    event.preventDefault()
    const payload = keyPayload('down', event)
    pressedKeysRef.current.set(event.code || event.key, payload)
    sendInput(payload)
    canvasRef.current?.setAttribute('data-key-active', 'true')
  }

  const onKeyUp = event => {
    const conflict = guardConflict(event)
    if (conflict !== undefined) {
      event.preventDefault()
      event.stopPropagation()
      const held = event.code || event.key
      if (pressedKeysRef.current.has(held)) {
        pressedKeysRef.current.delete(held)
        sendInput(keyPayload('up', event))
      }
      return
    }
    const held = event.code || event.key
    if (!pressedKeysRef.current.has(held)) return
    event.preventDefault()
    pressedKeysRef.current.delete(held)
    sendInput(keyPayload('up', event))
    if (pressedKeysRef.current.size === 0) canvasRef.current?.removeAttribute('data-key-active')
  }

  const onCompositionStart = () => {
    composingRef.current = true
    compositionTextRef.current = ''
  }

  const onCompositionUpdate = event => {
    compositionTextRef.current = event.data ?? ''
  }

  const onCompositionEnd = event => {
    composingRef.current = false
    takeControl()
    const text = event.data ?? compositionTextRef.current
    compositionTextRef.current = ''
    compositionEndTextRef.current = text
    skipInputRef.current = true
    if (text) sendText(text)
    if (keyboardRef.current) keyboardRef.current.value = ''
  }

  const onInput = event => {
    if (composingRef.current) {
      compositionTextRef.current = event.currentTarget.value
      return
    }
    if (skipInputRef.current) {
      skipInputRef.current = false
      const tail = /composition/iu.test(event.inputType ?? '')
        || (compositionEndTextRef.current !== '' && event.data === compositionEndTextRef.current)
      compositionEndTextRef.current = ''
      if (tail) {
        event.currentTarget.value = ''
        return
      }
    }
    const text = event.data ?? event.currentTarget.value
    if (text) {
      takeControl()
      const sent = sendText(text)
      if (!sent) {
        event.currentTarget.value = text
        return
      }
    }
    event.currentTarget.value = ''
  }

  const onPaste = event => {
    event.preventDefault()
    takeControl()
    const text = event.clipboardData?.getData('text') ?? ''
    if (text) sendText(text)
  }

  const onDrop = event => {
    event.preventDefault()
    store.setStatus(sessionId, {
      kind: 'error',
      message: t('fileDrop'),
      url: status?.url,
      title: status?.title,
    })
  }

  return {
    canvasRef,
    keyboardRef,
    frameRef,
    canvasHandlers: {
      onPointerDown: onCanvasPointerDown,
      onPointerMove: onCanvasPointerMove,
      onPointerUp: onCanvasPointerUp,
      onPointerCancel: onCanvasPointerUp,
      onPointerLeave: onCanvasPointerLeave,
      onWheel: onCanvasWheel,
      onContextMenu: event => event.preventDefault(),
      onDragOver: event => event.preventDefault(),
      onDrop,
    },
    keyboardHandlers: {
      onKeyDown,
      onKeyUp,
      onBlur: releaseHeldInputs,
      onCompositionStart,
      onCompositionUpdate,
      onCompositionEnd,
      onInput,
      onPaste,
    },
    releaseHeldInputs,
    scheduleDraw,
  }
}

/**
 * The toolbar, status line, accessible note, canvas, keyboard sink and dialog
 * overlay of one Agent Browser surface, parameterized by class names so the
 * floating window and the right-Sidebar tab share one markup pipeline.
 * @param config - the shared stage inputs plus this shell's class map.
 * @returns the elements to render inside the shell's stage container.
 */
function renderStageElements(config) {
  const { classes, t, status, state, stage, runtime, sessionId, store, control, sessionTitle, summaryId, toolbar } = config
  const historyBack = state.historyBack === true
  const historyForward = state.historyForward === true
  // `connecting` is the only kind the Host emits while a navigation is in flight;
  // it is the honest local stand-in for Codex's isLoading. `runtime.frame` is
  // deliberately *not* used here — it is a non-reactive getter that would pin the
  // glow on long after the last frame arrived.
  const loading = status.kind === 'connecting'
  const agentActivity = control === 'agent' && loading
  const button = (name, label, onClick, disabled = false, extra = null) => h('button', {
    type: 'button',
    className: classes.button,
    'aria-label': label,
    title: disabled ? t('unsupportedHistory') : label,
    disabled,
    onPointerDown: event => event.stopPropagation(),
    onClick,
    ...(extra ?? {}),
  }, icon(name))

  const addressForm = h('form', {
    className: classes.form,
    'data-ab-focused': toolbar.addressFocused === true ? 'true' : undefined,
    style: { display: 'flex', flex: 1, minWidth: 0 },
    onSubmit: toolbar.submitAddress,
  },
  h('span', { className: classes.site, 'aria-hidden': true }, icon('site')),
  h('input', {
    className: classes.address,
    value: toolbar.addressDraft,
    'aria-label': t('address'),
    placeholder: t('address'),
    spellCheck: false,
    autoCapitalize: 'off',
    autoCorrect: 'off',
    onPointerDown: event => event.stopPropagation(),
    onFocus: () => { toolbar.onAddressFocus(true) },
    onBlur: () => { toolbar.onAddressFocus(false) },
    onChange: event => toolbar.setAddressDraft(event.target.value),
  }),
  h('button', {
    type: 'submit',
    className: classes.button,
    'aria-label': t('go'),
    title: t('go'),
    onPointerDown: event => event.stopPropagation(),
  }, t('go')),
  )

  const toolbarItems = [
    // Codex wraps back/forward in one capsule and puts a hairline before reload (792150:23041).
    h('div', { className: classes.group, role: 'group', 'aria-label': t('navigation') },
    button('back', t('back'), () => runtime.back(), !historyBack),
    button('forward', t('forward'), () => runtime.forward(), !historyForward),
    ),
    h('span', { className: classes.divider, 'aria-hidden': true }),
    // Honest loading affordance: the Host has no abort verb yet, so this stays
    // a reload control (never a "stop" that would actually reload). While a
    // navigation is in flight it is disabled and marked busy, matching Codex's
    // aria-busy signal without pretending to cancel.
    button('reload', t('reload'), () => runtime.reload(), loading,
      loading ? { 'aria-busy': 'true' } : null),
    h('span', { className: classes.title, title: sessionTitle }, sessionTitle),
    control === 'user' && h(React.Fragment, null,
      h('span', { className: classes.control }, t('youHaveControl')),
      h('button', {
        type: 'button',
        className: classes.button,
        'aria-label': t('resumeAgent'),
        onPointerDown: event => event.stopPropagation(),
        onClick: () => runtime.resumeAgent(),
      }, t('resumeAgent')),
    ),
    addressForm,
    ...toolbar.trailing,
  ]

  const summaryText = accessibleSummary({
    url: status.url,
    title: status.title,
    sessionTitle,
    control,
    status: status.kind,
    axText: status.axText,
  })
  const statusText = status.message || statusLabel(status, t)

  return [
    h('div', {
      className: classes.toolbar,
      'data-ab-active': agentActivity ? 'true' : undefined,
      ...toolbar.handlers,
    }, ...toolbarItems),
    // Progress is the toolbar's sibling, exactly like Codex 792150:23152.
    loading ? h('div', { className: classes.progress, 'aria-hidden': true },
      h('span', { className: classes.progressFill })) : null,
    h('div', {
      className: classes.status,
      'data-kind': status.kind,
      role: 'status',
      'aria-live': status.kind === 'error' ? 'assertive' : 'polite',
      'aria-atomic': true,
    }, statusText),
    h('div', {
      id: summaryId,
      className: classes.summary,
      role: 'note',
      'aria-label': t('pageSummary'),
    }, summaryText),
    h('canvas', {
      ref: stage.canvasRef,
      className: classes.canvas,
      tabIndex: 0,
      role: 'application',
      'aria-label': t('canvas'),
      'aria-describedby': summaryId,
      ...config.frame,
      ...stage.canvasHandlers,
    }),
    h('textarea', {
      ref: stage.keyboardRef,
      className: classes.keyboard,
      'aria-label': t('keyboard'),
      autoCapitalize: 'off',
      autoCorrect: 'off',
      spellCheck: false,
      ...config.frame,
      ...stage.keyboardHandlers,
    }),
    state.dialog && h('div', {
      className: classes.dialog,
      role: 'alertdialog',
      'aria-modal': true,
      'aria-label': t('dialog'),
    },
    h('div', { className: classes.dialogPanel },
      h('p', { className: classes.dialogMessage }, state.dialog.message),
      state.dialog.type === 'prompt' && h('input', {
        className: classes.dialogInput,
        value: config.dialogPrompt,
        'aria-label': t('dialog'),
        onChange: event => config.setDialogPrompt(event.target.value),
      }),
      h('div', { className: classes.dialogActions },
        h('button', {
          type: 'button',
          className: classes.button,
          'aria-label': t('dismiss'),
          onClick: () => runtime.respondDialog(false),
        }, t('dismiss')),
        state.dialog.type !== 'beforeunload' && h('button', {
          type: 'button',
          className: classes.button,
          'aria-label': t('accept'),
          onClick: () => runtime.respondDialog(true, state.dialog.type === 'prompt' ? config.dialogPrompt : undefined),
        }, t('accept')),
      ),
    ),
    ),
  ]
}

/**
 * The right-Sidebar body: the agent's live page inside the Session's right column.
 *
 * It is presentation only. The page state arrives from the shared runtime the
 * floating window uses too, and its frame stream follows `tab.visible`.
 * @param props - the seat's runtime props and the sidebar inject face.
 * @returns the sidebar browser pane.
 */
function AgentBrowserSidebarBody(props) {
  const { sessionId, store, registry, t, useTabInfo, openFloat } = props
  const tabInfo = useTabInfo()
  const tab = tabInfo.tab
  const state = useStoreSelector(store, current => current.sessions[sessionId]) ?? EMPTY_SESSION_STATE
  const documentVisible = useDocumentVisible()
  // A disappeared occurrence aborts its signal; the viewer stops with it while
  // the socket survives any other surface that still holds one.
  const [aborted, setAborted] = React.useState(() => tab.signal?.aborted === true)
  React.useEffect(() => {
    const signal = tab.signal
    setAborted(signal?.aborted === true)
    if (!signal || signal.aborted) return undefined
    const onAbort = () => setAborted(true)
    signal.addEventListener('abort', onAbort, { once: true })
    return () => signal.removeEventListener('abort', onAbort)
  }, [tab.signal])
  // The Sidebar viewer owns one gate source: its tab is the foreground tab of an
  // expanded column (or lives in a floating panel), plus the shared document flag.
  const viewerActive = composeViewerActive({ documentVisible, tabVisible: tab.visible === true })
  const runtime = useRuntimeViewer(sessionId, { kind: 'sidebar', active: viewerActive, attach: !aborted, registry }) ?? inertRuntime()
  // This body claims the Sidebar band exactly once and releases it exactly once.
  // An aborted occurrence releases it eagerly (the record is gone and the next
  // agent reveal must not be steered to a tab nobody can see), and React unmounts
  // that body right after; without the latch the second release would clear a band
  // another Sidebar tab of the same Session still holds.
  const bandRef = React.useRef({ claimed: false })
  const releaseBand = React.useCallback(() => {
    if (!bandRef.current.claimed) return
    bandRef.current.claimed = false
    store.closeSidebar(sessionId)
  }, [sessionId, store])
  React.useEffect(() => {
    store.openSidebar(sessionId)
    bandRef.current.claimed = true
    return releaseBand
  }, [releaseBand, sessionId, store])
  React.useEffect(() => {
    if (aborted) releaseBand()
  }, [aborted, releaseBand])
  // The seat's own command channel is the page-side fix for the desktop branch: the
  // shell resolves the focused tab from DOM ancestry (`ui-sidebar-right/src/client/focus.ts:31-46`),
  // and `page.refresh` only runs when the body bound it (`ui-sidebar-right/src/client/shortcuts.ts:82-87`).
  // Binding it turns the shell's primary+R from `blocked: noRefresh` into a reload of
  // the page the user is looking at; primary+W still closes this tab, which is right.
  React.useEffect(() => {
    if (typeof tab.actions?.bindCommands !== 'function') return undefined
    return tab.actions.bindCommands({ refresh: () => runtime.reload() })
  }, [runtime, tab.actions])
  // The Sidebar body owns the chord guard; the floating window passes none and keeps
  // its historical behaviour (DSH shortcuts reach the shell exactly as before).
  const stage = useBrowserStage({
    sessionId,
    store,
    runtime,
    t,
    status: state.status,
    hostShortcuts: {
      onRefresh: () => runtime.reload(),
      onCloseTab: () => { if (typeof tab.actions?.close === 'function') tab.actions.close() },
    },
  })
  const [addressDraft, setAddressDraft] = React.useState(state.status.url ?? '')
  const [dialogPrompt, setDialogPrompt] = React.useState(state.dialog?.defaultValue ?? '')
  const addressFocusedRef = React.useRef(false)
  const sessionTitle = state.title || state.status.sessionTitle || sessionId
  const control = state.control === 'user' ? 'user' : 'agent'
  const summaryId = `ab-sidebar-summary-${safeKey(sessionId)}`
  React.useEffect(() => {
    if (!addressFocusedRef.current) setAddressDraft(state.status.url ?? '')
  }, [state.status.url])
  React.useEffect(() => {
    setDialogPrompt(state.dialog?.defaultValue ?? '')
  }, [state.dialog])
  // A tab opened by the Sidebar itself with a URL navigates once per navigation
  // revision; a reveal that only re-selected the tab sends no new navigation.
  const consumedRevisionRef = React.useRef(-1)
  React.useEffect(() => {
    const navigation = tab.navigation
    if (!navigation || navigation.revision === consumedRevisionRef.current) return
    consumedRevisionRef.current = navigation.revision
    const url = navigation.params?.url
    if (typeof url === 'string' && url.length > 0) runtime.navigate(url)
  }, [runtime, tab.navigation])
  return h('div', {
    className: 'ab-sidebar-root',
    'data-agent-browser-sidebar': sessionId,
    // Keyboard-routing marker: `apps/desktop/src/preload-app.ts:41-51` grants a page the
    // shell's chords only to `iframe`/`webview[data-sidebar-browser-frame]` whose `name`
    // equals the frame it came from. A canvas in the host document does not match today,
    // so this is the declarative half of the fix; the A1/A2 native-guest backend inherits
    // the same marker and `name` and gets the routing with no further change.
    'data-sidebar-browser-frame': SIDEBAR_FRAME_MARKER,
    name: sidebarFrameName(sessionId, tab.id),
    'data-tab': tab.id,
    'data-visible': tab.visible === true ? 'true' : 'false',
    'data-aborted': aborted ? 'true' : 'false',
    role: 'region',
    'aria-label': `${t('title')}: ${sessionTitle}`,
  },
  ...renderStageElements({
    classes: SIDEBAR_CLASSES,
    frame: { 'data-sidebar-browser-frame': SIDEBAR_FRAME_MARKER, name: sidebarFrameName(sessionId, tab.id) },
    t,
    status: state.status,
    state,
    stage,
    runtime,
    sessionId,
    control,
    sessionTitle,
    summaryId,
    dialogPrompt,
    setDialogPrompt,
    toolbar: {
      addressDraft,
      setAddressDraft,
      onAddressFocus: focused => { addressFocusedRef.current = focused },
      addressFocused: addressFocusedRef.current === true,
      submitAddress: event => {
        event.preventDefault()
        runtime.navigate(addressDraft)
      },
      handlers: {},
      trailing: [
        // The tab is in the strip but not the foreground (or the whole column is
        // collapsed): say so, because the canvas keeps the last drawn frame.
        viewerActive ? null : h('span', { className: 'ab-sidebar-flag' }, t('framesPaused')),
        openFloat && h('button', {
          type: 'button',
          className: SIDEBAR_CLASSES.button,
          'aria-label': t('dockFloat'),
          title: t('dockFloat'),
          onClick: () => openFloat(sessionId),
        }, icon('browser')),
      ],
    },
  }))
}

/**
 * The live chip title of a Sidebar browser tab: page title, else Session title.
 * @param props - the title seat's runtime props.
 * @returns the title text.
 */
function AgentBrowserSidebarTitle(props) {
  const { store, t, useTabInfo } = props
  const { tab } = useTabInfo()
  const state = useStoreSelector(store, current => current.sessions[tab.sessionId ?? props.sessionId])
  return h(React.Fragment, null, state?.title || state?.status.sessionTitle || state?.status.title || t('tabType'))
}

function isDocumentHidden() {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden'
}

/**
 * The state a Session carries before any surface has opened it.
 *
 * One frozen object keeps the reference stable: a body that mounts for a Session
 * nobody opened yet must not see a fresh identity on every render.
 */
const EMPTY_SESSION_STATE = Object.freeze({
  open: false,
  minimized: false,
  sidebar: false,
  sidebarViewers: 0,
  dock: null,
  status: Object.freeze({ kind: 'idle' }),
  title: '',
  control: 'agent',
  historyBack: false,
  historyForward: false,
  dialog: null,
})

/**
 * The runtime a Sidebar body renders when no Sidebar service reached the shell.
 *
 * The seat can outlive its service in a half-loaded page; a body then shows the
 * last known chrome and sends nothing, instead of throwing on every input.
 * @returns a runtime-shaped object whose every send declines.
 */
function inertRuntime() {
  const decline = () => false
  const noop = () => {}
  return {
    frame: null,
    cursor: 'default',
    identity: { targetId: null, generation: null },
    socketReady: false,
    viewerCount: 0,
    wantsFrames: () => false,
    send: decline,
    sendInput: decline,
    sendText: decline,
    takeControl: noop,
    resumeAgent: noop,
    navigate: decline,
    reload: noop,
    back: noop,
    forward: noop,
    respondDialog: decline,
    subscribeFrame: () => noop,
    subscribeInvalidate: () => noop,
  }
}

function safeKey(value) {
  return Array.from(String(value ?? '')).map(character => character.charCodeAt(0).toString(16)).join('-')
}

export function sanitizeStoredWindow(value) {
  if (!isRecord(value)) return null
  const result = {}
  for (const key of ['x', 'y', 'width', 'height']) {
    if (typeof value[key] !== 'number' || !Number.isFinite(value[key])) return null
    result[key] = value[key]
  }
  if (typeof value.minimized === 'boolean') result.minimized = value.minimized
  if (typeof value.open === 'boolean') result.open = value.open
  if (typeof value.sessionTitle === 'string') result.sessionTitle = value.sessionTitle.slice(0, 160)
  return result
}

function storageGet(storage, key) {
  try { return storage?.getItem(key) ?? null } catch { return null }
}

function storageSet(storage, key, value) {
  try { storage?.setItem(key, value); return true } catch { return false }
}

export function loadWindowState(sessionId, storage) {
  const raw = storageGet(storage, `${STORAGE_PREFIX}${sessionId}`)
  if (!raw) return null
  try { return sanitizeStoredWindow(JSON.parse(raw)) } catch { return null }
}

export function saveWindowState(sessionId, state, storage) {
  const safe = sanitizeStoredWindow(state)
  if (!safe) return false
  return storageSet(storage, `${STORAGE_PREFIX}${sessionId}`, JSON.stringify(safe))
}

export function browserViewport() {
  if (typeof window === 'undefined') return { width: 1280, height: 800 }
  const screen = window.screen
  return {
    width: Math.max(1, Math.min(window.innerWidth, screen?.availWidth || window.innerWidth)),
    height: Math.max(1, Math.min(window.innerHeight, screen?.availHeight || window.innerHeight)),
  }
}

function defaultStorage() {
  try { return typeof localStorage === 'undefined' ? undefined : localStorage } catch { return undefined }
}

export function createWindowStore(options = {}) {
  const storage = options.storage === undefined ? defaultStorage() : options.storage
  const getViewport = options.getViewport ?? browserViewport
  // `sidebar` is the shared page state; `sidebarAvailable` records whether the
  // right-Sidebar seats took on this page at all. Neither is persisted: the tab
  // layout is Dockkit's job, and a reload re-derives both from what mounts.
  let state = { activeSessionId: null, cascadeSequence: 0, sidebarAvailable: false, sessions: Object.create(null) }
  const listeners = new Set()
  const emit = () => { for (const listener of [...listeners]) listener() }
  const update = fn => {
    const next = fn(state)
    if (next !== state) {
      state = next
      emit()
    }
  }
  const createSession = (id, ordinal) => {
    const stored = loadWindowState(id, storage)
    const viewport = getViewport()
    const geometry = clampGeometry(stored ?? cascadeGeometry(defaultGeometry(viewport), ordinal, viewport), viewport)
    return {
      open: stored?.open === true,
      minimized: stored?.minimized === true,
      // The Sidebar band is live-only: the tab record itself is persisted by the
      // Dockkit layout, so a reload re-derives it when the body mounts again.
      // `dock` is the user's explicit band choice for the next agent reveal.
      sidebar: false,
      sidebarViewers: 0,
      dock: null,
      geometry,
      status: { kind: 'idle' },
      title: stored?.sessionTitle ?? '',
      control: 'agent',
      historyBack: false,
      historyForward: false,
      dialog: null,
    }
  }
  const withSession = (current, id) => {
    if (current.sessions[id]) return current
    return {
      ...current,
      cascadeSequence: current.cascadeSequence + 1,
      sessions: { ...current.sessions, [id]: createSession(id, current.cascadeSequence) },
    }
  }
  return {
    getSnapshot: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    /**
     * Record whether the right Sidebar surface resolved on this page.
     * @param available - `true` only when the Sidebar body seat actually took.
     */
    setSidebarAvailable(available) {
      const next = available === true
      update(current => (current.sidebarAvailable === next ? current : { ...current, sidebarAvailable: next }))
    },
    setActive(id) {
      if (typeof id !== 'string' || id.length === 0) return
      update(current => {
        if (current.activeSessionId === id && current.sessions[id]) return current
        return { ...withSession(current, id), activeSessionId: id }
      })
    },
    open(id, minimized = false) {
      update(current => {
        const next = withSession(current, id)
        const existing = next.sessions[id]
        const startMinimized = minimized === true
        const geometry = startMinimized && !existing.open ? clampGeometry(defaultGeometry(getViewport()), getViewport()) : existing.geometry
        saveWindowState(id, { ...geometry, minimized: startMinimized, open: true, sessionTitle: existing.title }, storage)
        return {
          ...next,
          activeSessionId: id,
          sessions: {
            ...next.sessions,
            [id]: {
              ...existing,
              geometry,
              open: true,
              minimized: startMinimized,
              dialog: null,
              status: existing.open ? existing.status : { kind: 'idle' },
            },
          },
        }
      })
    },
    close(id) {
      update(current => {
        const existing = current.sessions[id]
        if (!existing) return current
        saveWindowState(id, { ...existing.geometry, minimized: existing.minimized, open: false, sessionTitle: existing.title }, storage)
        // Closing the floating window must not idle a Session the Sidebar is
        // still showing: page state belongs to the shared runtime, not to one shell.
        const kept = existing.sidebar === true
        return {
          ...current,
          activeSessionId: kept ? current.activeSessionId : (current.activeSessionId === id ? null : current.activeSessionId),
          sessions: {
            ...current.sessions,
            [id]: {
              ...existing,
              open: false,
              status: kept ? existing.status : { kind: 'idle' },
              dialog: kept ? existing.dialog : null,
            },
          },
        }
      })
    },
    /**
     * Record that this Session has a mounted right-Sidebar browser tab.
     *
     * Counted, because `multiple: true` lets one Session carry several tabs;
     * the band stays until the last body unmounts.
     * @param id - Session whose Sidebar tab mounted.
     */
    openSidebar(id) {
      update(current => {
        const next = withSession(current, id)
        const existing = next.sessions[id]
        const viewers = Math.max(0, finiteNumber(existing.sidebarViewers, 0)) + 1
        return {
          ...next,
          sessions: { ...next.sessions, [id]: { ...existing, sidebarViewers: viewers, sidebar: true } },
        }
      })
    },
    /**
     * Forget one Sidebar body; the band clears when the last one unmounts.
     * @param id - Session whose Sidebar tab unmounted.
     */
    closeSidebar(id) {
      update(current => {
        const existing = current.sessions[id]
        if (!existing || existing.sidebar !== true) return current
        const viewers = Math.max(0, finiteNumber(existing.sidebarViewers, 1) - 1)
        return {
          ...current,
          sessions: { ...current.sessions, [id]: { ...existing, sidebarViewers: viewers, sidebar: viewers > 0 } },
        }
      })
    },
    /**
     * Pin the presentation band a reveal should prefer for one Session.
     * @param id - Session to pin.
     * @param dock - `'float'`, `'sidebar'`, or an empty value to unpin.
     */
    setDock(id, dock) {
      const band = DOCK_BANDS.includes(dock) ? dock : null
      update(current => {
        const next = withSession(current, id)
        if (next.sessions[id].dock === band) return current
        return { ...next, sessions: { ...next.sessions, [id]: { ...next.sessions[id], dock: band } } }
      })
    },
    toggleMinimize(id) {
      update(current => {
        const next = withSession(current, id)
        const existing = next.sessions[id]
        const minimized = !existing.minimized
        saveWindowState(id, { ...existing.geometry, minimized, open: true, sessionTitle: existing.title }, storage)
        return {
          ...next,
          activeSessionId: id,
          sessions: { ...next.sessions, [id]: { ...existing, open: true, minimized } },
        }
      })
    },
    setGeometry(id, geometry, persist = true) {
      update(current => {
        const next = withSession(current, id)
        const clamped = clampGeometry(geometry, getViewport())
        if (persist) saveWindowState(id, { ...clamped, minimized: next.sessions[id].minimized, open: next.sessions[id].open, sessionTitle: next.sessions[id].title }, storage)
        return { ...next, sessions: { ...next.sessions, [id]: { ...next.sessions[id], geometry: clamped } } }
      })
    },
    setTitle(id, title) {
      if (typeof title !== 'string' || title.length === 0) return
      update(current => {
        const next = withSession(current, id)
        if (next.sessions[id].title === title) return current
        const existing = next.sessions[id]
        saveWindowState(id, { ...existing.geometry, minimized: existing.minimized, open: existing.open, sessionTitle: title }, storage)
        return { ...next, sessions: { ...next.sessions, [id]: { ...existing, title } } }
      })
    },
    setStatus(id, patch) {
      update(current => {
        const next = withSession(current, id)
        const previous = next.sessions[id].status
        const safe = isRecord(patch) ? patch : {}
        const kind = ['idle', 'connecting', 'ready', 'offline', 'approval', 'error'].includes(safe.kind) ? safe.kind : previous.kind
        const status = { ...previous, kind }
        for (const key of ['url', 'title', 'sessionTitle', 'message', 'code']) {
          if (typeof safe[key] === 'string') status[key] = safe[key]
        }
        if (safe.kind !== undefined && safe.message === undefined) delete status.message
        if (safe.kind !== undefined && safe.code === undefined) delete status.code
        if (safe.axText !== undefined) status.axText = boundedAxText(safe.axText)
        if (status === previous && Object.keys(status).every(key => Object.is(status[key], previous[key]))) return current
        return { ...next, sessions: { ...next.sessions, [id]: { ...next.sessions[id], status } } }
      })
    },
    setControl(id, control) {
      if (control !== 'agent' && control !== 'user') return
      update(current => {
        const next = withSession(current, id)
        if (next.sessions[id].control === control) return current
        return { ...next, sessions: { ...next.sessions, [id]: { ...next.sessions[id], control } } }
      })
    },
    setHistory(id, patch) {
      update(current => {
        const next = withSession(current, id)
        const existing = next.sessions[id]
        const back = typeof patch?.back === 'boolean' ? patch.back : existing.historyBack
        const forward = typeof patch?.forward === 'boolean' ? patch.forward : existing.historyForward
        if (back === existing.historyBack && forward === existing.historyForward) return current
        return {
          ...next,
          sessions: {
            ...next.sessions,
            [id]: { ...existing, historyBack: back, historyForward: forward },
          },
        }
      })
    },
    setDialog(id, dialog) {
      update(current => {
        const next = withSession(current, id)
        const safe = sanitizeDialog(dialog)
        if (next.sessions[id].dialog === safe) return current
        return { ...next, sessions: { ...next.sessions, [id]: { ...next.sessions[id], dialog: safe } } }
      })
    },
    dispose() { listeners.clear() },
  }
}

function useStoreSelector(store, selector) {
  const subscribe = React.useCallback(listener => store.subscribe(listener), [store])
  const getSnapshot = React.useCallback(() => selector(store.getSnapshot()), [store, selector])
  return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

function useViewport() {
  const [viewport, setViewport] = React.useState(browserViewport)
  React.useEffect(() => {
    const update = () => setViewport(browserViewport())
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [])
  return viewport
}

function icon(name) {
  const common = { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.25, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }
  if (name === 'back') return h('svg', common, h('path', { d: 'M10 3L5 8l5 5' }))
  // forward has no path of its own: Codex mirrors back with -scale-x-100 (792150:31391).
  if (name === 'forward') return h('svg', { ...common, style: { transform: 'scaleX(-1)' } }, h('path', { d: 'M10 3L5 8l5 5' }))
  if (name === 'reload') return h('svg', common, h('path', { d: 'M13 6a5 5 0 1 0 .1 4M13 2v4H9' }))
  // Loading swaps reload for a stop square in the same slot (Codex 792150:22975).
  if (name === 'stop') return h('svg', common, h('rect', { x: 4.5, y: 4.5, width: 7, height: 7, rx: 1.2 }))
  // Site info, not a padlock: Codex paints a slider glyph at rest (42289:145122).
  if (name === 'site') return h('svg', common,
    h('path', { d: 'M3 5h7M13 5h0M3 11h0M9 11h4' }),
    h('circle', { cx: '11.75', cy: '5', r: '1.25' }),
    h('circle', { cx: '5.25', cy: '11', r: '1.25' }),
  )
  if (name === 'close') return h('svg', common, h('path', { d: 'M4 4l8 8M12 4l-8 8' }))
  if (name === 'minimize') return h('svg', common, h('path', { d: 'M3 8h10' }))
  if (name === 'restore') return h('svg', common, h('rect', { x: 3, y: 5, width: 10, height: 8, rx: 1 }))
  return h('svg', common, h('rect', { x: 2, y: 3, width: 12, height: 9, rx: 1.5 }), h('path', { d: 'M5 14h6M8 12v2' }))
}

function statusLabel(status, t) {
  if (status?.kind === 'ready') return t('ready')
  if (status?.kind === 'connecting') return t('connecting')
  if (status?.kind === 'approval') return t('approval')
  if (status?.kind === 'error') return t('error')
  return t('offline')
}

function drawCursor(context, cursor, color) {
  const { x, y, kind, pressed } = cursor
  context.save()
  context.translate(x, y)
  context.strokeStyle = color
  context.fillStyle = color
  context.lineWidth = 1.4
  context.shadowColor = 'rgba(0,0,0,0.55)'
  context.shadowBlur = 2
  context.shadowOffsetY = 1
  if (kind === 'text') {
    context.beginPath()
    context.moveTo(0, -9); context.lineTo(0, 9)
    context.moveTo(-4, -9); context.lineTo(4, -9)
    context.moveTo(-4, 9); context.lineTo(4, 9)
    context.stroke()
  } else if (kind === 'crosshair') {
    context.beginPath()
    context.moveTo(-8, 0); context.lineTo(8, 0)
    context.moveTo(0, -8); context.lineTo(0, 8)
    context.stroke()
  } else if (kind === 'not-allowed') {
    context.beginPath(); context.arc(0, 0, 7, 0, Math.PI * 2); context.stroke()
    context.beginPath(); context.moveTo(-5, -5); context.lineTo(5, 5); context.stroke()
  } else {
    context.beginPath()
    context.moveTo(0, 0)
    context.lineTo(0, 15)
    context.lineTo(4, 11)
    context.lineTo(7, 17)
    context.lineTo(10, 15.5)
    context.lineTo(7, 10)
    context.lineTo(12, 10)
    context.closePath()
    context.fill()
    context.stroke()
    if (pressed) {
      context.beginPath(); context.arc(0, 0, 3, 0, Math.PI * 2); context.stroke()
    }
  }
  context.restore()
}

function drawScene(canvas, frame, cursor, ripple) {
  if (!canvas) return
  const rect = canvas.getBoundingClientRect()
  const dpr = Math.min(2, Math.max(1, globalThis.devicePixelRatio || 1))
  const width = Math.max(1, Math.round(rect.width * dpr))
  const height = Math.max(1, Math.round(rect.height * dpr))
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width
    canvas.height = height
  }
  const context = canvas.getContext('2d')
  if (!context) return
  context.setTransform(dpr, 0, 0, dpr, 0, 0)
  context.clearRect(0, 0, rect.width, rect.height)
  const background = getComputedStyle(canvas).getPropertyValue('--dsw-alias-bg-base').trim()
  context.fillStyle = background || '#111827'
  context.fillRect(0, 0, rect.width, rect.height)
  if (frame?.bitmap && frame.width > 0 && frame.height > 0) {
    const fitted = contentRect(rect.width, rect.height, frame.width, frame.height)
    context.imageSmoothingEnabled = true
    context.imageSmoothingQuality = 'high'
    context.drawImage(frame.bitmap, fitted.x, fitted.y, fitted.width, fitted.height)
  }
  const accent = getComputedStyle(canvas).getPropertyValue('--dsw-alias-state-business-primary').trim() || '#60a5fa'
  if (cursor?.visible) drawCursor(context, cursor, accent)
  if (ripple) {
    const progress = clamp((performance.now() - ripple.started) / 180, 0, 1)
    if (progress < 1) {
      context.save()
      context.globalAlpha = 1 - progress
      context.strokeStyle = accent
      context.lineWidth = 2
      context.beginPath()
      context.arc(ripple.x, ripple.y, 4 + progress * 14, 0, Math.PI * 2)
      context.stroke()
      context.restore()
    }
  }
}

async function decodeJpeg(data, mime) {
  const binary = atob(data)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
  const blob = new Blob([bytes], { type: mime || 'image/jpeg' })
  if (typeof createImageBitmap === 'function') return createImageBitmap(blob)
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob)
    const image = new Image()
    image.onload = () => { URL.revokeObjectURL(url); resolve(image) }
    image.onerror = () => { URL.revokeObjectURL(url); reject(new Error('JPEG decode failed')) }
    image.src = url
  })
}

function AgentBrowserOverlay(props) {
  const { store, connection, t, registry, openSidebarTab } = props
  const activeSessionId = useStoreSelector(store, state => state.activeSessionId)
  const sidebarAvailable = useStoreSelector(store, state => state.sidebarAvailable === true)
  const sessions = useStoreSelector(store, state => state.sessions)
  const viewport = useViewport()
  const openSessions = Object.entries(sessions)
    .filter(([, state]) => state?.open === true)
    .sort(([left], [right]) => Number(left === activeSessionId) - Number(right === activeSessionId))
  if (openSessions.length === 0) return null
  if (openSessions.length === 1) {
    const [sessionId, state] = openSessions[0]
    return h(AgentBrowserWindow, { key: sessionId, sessionId, state, store, connection, registry, openSidebarTab: sidebarAvailable ? openSidebarTab : undefined, t, viewport, active: sessionId === activeSessionId })
  }
  return h(React.Fragment, null, ...openSessions.map(([sessionId, state]) => h(AgentBrowserWindow, {
    key: sessionId,
    sessionId,
    state,
    store,
    connection,
    registry,
    openSidebarTab: sidebarAvailable ? openSidebarTab : undefined,
    t,
    viewport,
    active: sessionId === activeSessionId,
  })))
}

function AgentBrowserWindow(props) {
  const { sessionId, state, store, t, viewport, active, registry, openSidebarTab } = props
  const geometry = state.geometry
  const status = state.status
  const minimized = state.minimized
  const [addressDraft, setAddressDraft] = React.useState(status.url ?? '')
  const [dragging, setDragging] = React.useState(false)
  const [resizing, setResizing] = React.useState(false)
  const [dialogPrompt, setDialogPrompt] = React.useState(state.dialog?.defaultValue ?? '')
  const windowRef = React.useRef(null)
  const documentVisible = useDocumentVisible()
  const addressFocusedRef = React.useRef(false)
  const geometryRef = React.useRef(geometry)
  const dragRef = React.useRef(null)
  const resizeRef = React.useRef(null)
  const suppressClickRef = React.useRef(false)
  const geometryCommitRef = React.useRef(null)
  if (!geometryCommitRef.current) geometryCommitRef.current = createRafCoalescer()

  // The viewer gate has three sources; the floating window owns two of them.
  const viewerActive = composeViewerActive({ minimized, documentVisible })
  const runtime = useRuntimeViewer(sessionId, {
    kind: 'float',
    active: viewerActive,
    attach: !minimized,
    registry,
  }) ?? inertRuntime()
  const stage = useBrowserStage({ sessionId, store, runtime, t, status })
  const historyBack = state.historyBack === true
  const historyForward = state.historyForward === true
  const control = state.control === 'user' ? 'user' : 'agent'
  const sessionTitle = state.title || status.sessionTitle || sessionId
  const summaryId = `ab-agent-browser-summary-${safeKey(sessionId)}`

  if (!dragRef.current && !resizeRef.current) geometryRef.current = geometry

  React.useEffect(() => {
    if (!addressFocusedRef.current) setAddressDraft(status.url ?? '')
  }, [status.url])

  React.useEffect(() => {
    setDialogPrompt(state.dialog?.defaultValue ?? '')
  }, [state.dialog])

  React.useEffect(() => {
    const next = clampGeometry(geometryRef.current, viewport)
    if (next.x !== geometryRef.current.x || next.y !== geometryRef.current.y || next.width !== geometryRef.current.width || next.height !== geometryRef.current.height) {
      geometryRef.current = next
      store.setGeometry(sessionId, next, false)
    }
  }, [sessionId, store, viewport])

  const commitGeometry = React.useCallback(next => {
    store.setGeometry(sessionId, next, false)
  }, [sessionId, store])

  const beginDrag = (event, allowButton = false) => {
    if (event.button !== 0 || (!allowButton && event.target.closest('button, input'))) return
    event.preventDefault()
    suppressClickRef.current = false
    event.currentTarget.setPointerCapture(event.pointerId)
    dragRef.current = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, geometry: geometryRef.current }
    setDragging(true)
  }

  const moveDrag = event => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    const next = clampGeometry({ ...drag.geometry, x: drag.geometry.x + event.clientX - drag.startX, y: drag.geometry.y + event.clientY - drag.startY }, viewport)
    if (minimized) next.y = clamp(next.y, 0, Math.max(0, viewport.height - MINIMIZED_WINDOW.height))
    if (next.x !== drag.geometry.x || next.y !== drag.geometry.y) suppressClickRef.current = true
    geometryRef.current = next
    geometryCommitRef.current.schedule(next, commitGeometry)
  }

  const endDrag = event => {
    if (!dragRef.current || dragRef.current.pointerId !== event.pointerId) return
    dragRef.current = null
    setDragging(false)
    geometryCommitRef.current.flush()
    store.setGeometry(sessionId, geometryRef.current, true)
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
  }

  const beginResize = (event, direction) => {
    if (event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    event.currentTarget.setPointerCapture(event.pointerId)
    resizeRef.current = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, geometry: geometryRef.current, direction }
    setResizing(true)
  }

  const moveResize = event => {
    const resize = resizeRef.current
    if (!resize || resize.pointerId !== event.pointerId) return
    const next = resizeGeometry(resize.geometry, event.clientX - resize.startX, event.clientY - resize.startY, resize.direction, viewport)
    geometryRef.current = next
    geometryCommitRef.current.schedule(next, commitGeometry)
  }

  const endResize = event => {
    if (!resizeRef.current || resizeRef.current.pointerId !== event.pointerId) return
    resizeRef.current = null
    setResizing(false)
    geometryCommitRef.current.flush()
    store.setGeometry(sessionId, geometryRef.current, true)
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
  }

  const windowButton = (name, label, onClick) => h('button', {
    type: 'button',
    className: FLOAT_CLASSES.button,
    'aria-label': label,
    title: label,
    onPointerDown: event => event.stopPropagation(),
    onClick,
  }, icon(name))
  const minimizedWidth = Math.min(geometry.width, MINIMIZED_WINDOW.width)

  return h('section', {
    ref: windowRef,
    className: 'ab-agent-browser-window',
    'data-agent-browser-window': sessionId,
    'data-active': active ? 'true' : 'false',
    'data-dragging': dragging ? 'true' : undefined,
    'data-resizing': resizing ? 'true' : undefined,
    'data-minimized': minimized ? 'true' : undefined,
    'aria-label': `${t('title')}: ${sessionTitle}`,
    role: 'region',
    onPointerDownCapture: () => store.setActive(sessionId),
    onFocusCapture: () => store.setActive(sessionId),
    onBlur: event => { if (!event.currentTarget.contains(event.relatedTarget)) stage.releaseHeldInputs() },
    style: {
      left: minimized ? geometry.x + geometry.width - minimizedWidth : geometry.x,
      top: geometry.y,
      width: minimized ? minimizedWidth : geometry.width,
      height: minimized ? MINIMIZED_WINDOW.height : geometry.height,
      zIndex: active ? 1002 : 1000,
    },
  },
    minimized
      ? h('button', {
        type: 'button',
        className: 'ab-agent-browser-minimized',
        'aria-label': `${t('restore')}: ${sessionTitle}`,
        title: sessionTitle,
        onPointerDown: event => beginDrag(event, true),
        onPointerMove: moveDrag,
        onPointerUp: endDrag,
        onPointerCancel: endDrag,
        onClick: () => {
          if (suppressClickRef.current) {
            suppressClickRef.current = false
            return
          }
          store.toggleMinimize(sessionId)
        },
      },
      icon('browser'),
      h('span', null, sessionTitle),
      )
      : h('div', { className: 'ab-agent-browser-stage' },
        ...renderStageElements({
          classes: FLOAT_CLASSES,
          t,
          status,
          state,
          stage,
          runtime,
          sessionId,
          control,
          sessionTitle,
          summaryId,
          dialogPrompt,
          setDialogPrompt,
          toolbar: {
            addressDraft,
            setAddressDraft,
            onAddressFocus: focused => { addressFocusedRef.current = focused },
      addressFocused: addressFocusedRef.current === true,
            submitAddress: event => {
              event.preventDefault()
              runtime?.navigate(addressDraft)
            },
            handlers: {
              onPointerDown: beginDrag,
              onPointerMove: moveDrag,
              onPointerUp: endDrag,
              onPointerCancel: endDrag,
              onDoubleClick: () => store.toggleMinimize(sessionId),
            },
            trailing: [
              openSidebarTab && h('button', {
                type: 'button',
                className: FLOAT_CLASSES.button,
                'aria-label': t('dockSidebar'),
                title: t('dockSidebar'),
                'data-agent-browser-dock-sidebar': sessionId,
                onPointerDown: event => event.stopPropagation(),
                onClick: () => openSidebarTab(sessionId),
              }, icon('browser')),
              windowButton('minimize', t('minimize'), () => store.toggleMinimize(sessionId)),
              windowButton('close', t('close'), () => store.close(sessionId)),
            ],
          },
        }),
      ),
    !minimized && ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'].map(direction => h('div', {
      key: direction,
      className: 'ab-agent-browser-resize',
      'data-dir': direction,
      'aria-hidden': true,
      onPointerDown: event => beginResize(event, direction),
      onPointerMove: moveResize,
      onPointerUp: endResize,
      onPointerCancel: endResize,
    })),
  )
}

function AgentBrowserDockButton(props) {
  const { sessionId, store, t, useSessions } = props
  const state = useStoreSelector(store, current => current.sessions[sessionId])
  const displayTitle = typeof useSessions === 'function' ? useSessions(current => current.byId[sessionId]?.displayTitle) : undefined
  React.useEffect(() => {
    if (typeof displayTitle === 'string' && displayTitle.length > 0) store.setTitle(sessionId, displayTitle)
  }, [displayTitle, sessionId, store])
  const open = state?.open === true && state.minimized !== true
  const label = open ? t('hide') : state?.minimized ? t('restore') : t('open')
  return h('button', {
    type: 'button',
    className: 'ab-agent-browser-dock',
    'data-agent-browser-toggle': sessionId,
    'data-open': open ? 'true' : 'false',
    'aria-pressed': open,
    'aria-label': label,
    title: label,
    onClick: () => {
      store.setActive(sessionId)
      if (open || state?.minimized) store.toggleMinimize(sessionId)
      else store.open(sessionId, true)
    },
  }, icon('browser'), h('span', null, open ? t('title') : t('open')))
}

function AgentBrowserRevealListener(props) {
  const { sessionId, store, connection, registry, sidebar } = props
  React.useEffect(() => connectRevealListener({
    connection,
    sessionId,
    store,
    onReveal: (id, message) => openAgentBrowser({
      store,
      registry,
      sessionId: id,
      url: typeof message?.url === 'string' ? message.url : undefined,
      sidebarRight: sidebar?.service,
      sidebarMounted: registry?.sidebarMounted(id),
    }),
  }), [connection, registry, sessionId, sidebar, store])
  return null
}

/**
 * The right-Sidebar tab type definition.
 *
 * It claims a kind of its own (`agent-browser`) at the `extension` band, so it
 * never shadows the product's `browser` tab, and it asks the Sidebar to keep the
 * body mounted through hiding because re-attaching a viewer to the shared
 * runtime costs a frame request, not a page.
 * @param t - the `agentBrowser` copy binder.
 * @returns a `SidebarRightTabDefinition`-shaped record.
 */
export function sidebarTabDefinition(t) {
  const text = typeof t === 'function' ? t : key => key
  return {
    id: SIDEBAR_TAB_ID,
    kind: SIDEBAR_TAB_KIND,
    multiple: true,
    keepMounted: true,
    priority: 'extension',
    title: () => text('tabType'),
  }
}

/**
 * Install the right-Sidebar seats onto a context that already resolved them.
 *
 * Each registration goes through its own `ctx.effect` and its own `try`, so a
 * Sidebar that refuses one seat leaves the floating window standing. The order
 * is the disposal order reversed: seats go before the type that dispatches them.
 * @param scope - context carrying `sidebarRight` and `sidebarRightTabs`.
 * @param deps - `{ store, registry, t, sidebar }` shared presentation inputs.
 * @returns `true` only when the body seat took, i.e. when a tab can be drawn.
 */
export function installSidebarSeats(scope, deps) {
  const { store, registry, t, sidebar } = deps
  const openFloat = sessionId => {
    store.setDock(sessionId, 'float')
    store.open(sessionId, true)
  }
  // Registration order is the disposal order reversed, so the seats go before the
  // type that dispatches them: a tab is never left pointing at a body that already
  // left, and no body is ever drawn for a type that is no longer in force.
  let typeInstalled = false
  try {
    scope.effect(() => scope.sidebarRightTabs.register(sidebarTabDefinition(t)))
    typeInstalled = true
  } catch (error) {
    if (sidebar) sidebar.error = error
  }
  // The surface exists only when both halves took: a type with no body opens a tab
  // the Sidebar can only refuse to draw, and a body without a type never dispatches.
  let bodyInstalled = false
  if (typeInstalled) {
    try {
      scope.effect(() => scope.slots.inject('sidebar.right.pane.tab', () => scope.slots.register({
        name: 'sidebar.right.pane.tab',
        key: SIDEBAR_TAB_ID,
        locale: 'agentBrowser',
        inject: sessionId => ({ store, registry, openFloat }),
      }, AgentBrowserSidebarBody)))
      bodyInstalled = true
    } catch (error) {
      if (sidebar) sidebar.error = error
    }
  }
  if (bodyInstalled) {
    try {
      scope.effect(() => scope.slots.inject('sidebar.right.pane.tab.title', () => scope.slots.register({
        name: 'sidebar.right.pane.tab.title',
        key: SIDEBAR_TAB_ID,
        locale: 'agentBrowser',
        inject: sessionId => ({ store, registry }),
      }, AgentBrowserSidebarTitle)))
    } catch (error) {
      if (sidebar) sidebar.error = error
    }
  }
  return bodyInstalled
}

function installStyles() {
  if (typeof document === 'undefined') return () => {}
  const existing = document.querySelector('style[data-dsh-agent-browser-style]')
  if (existing) return () => {}
  const style = document.createElement('style')
  style.setAttribute('data-dsh-agent-browser-style', '')
  style.textContent = CSS
  document.head.appendChild(style)
  return () => style.remove()
}

function registerClient(reactModule, ctx) {
  React = reactModule
  h = React.createElement
  const store = createWindowStore()
  const t = ctx.locale.bind('agentBrowser')
  // One runtime table per client instance: a floating window and a Sidebar tab
  // opened for the same Session provably share one socket through it.
  const registry = createRuntimeRegistry({ connection: ctx.connection, store, getText: key => t(key) })
  // The Sidebar is an optional half of the page. Asking for its services in a
  // nested context means an unsatisfied dependency leaves only that child
  // pending: the overlay, the dock button and the reveal listener keep working.
  const sidebar = { service: null, error: null }
  // Moving the floating window into the Sidebar pins the band first, so a later
  // agent reveal keeps landing where the user chose. Without the Sidebar service
  // this is a no-op and the button is not even rendered.
  const openSidebarTab = sessionId => {
    store.setDock(sessionId, 'sidebar')
    try {
      if (typeof sidebar.service?.openTabIn === 'function') sidebar.service.openTabIn(sessionId, SIDEBAR_TAB_KIND, {})
    } catch (error) {
      sidebar.error = error
    }
  }
  ctx.effect(() => ctx.locale.register('agentBrowser', LOCALES))
  ctx.effect(installStyles)
  ctx.effect(() => () => {
    registry.disposeAll()
    store.dispose()
  })
  // Each seat registers under its own guard. A slot this build no longer offers, or a
  // host API that changed shape, must cost exactly that one seat: one failing
  // registration used to abort the whole apply, which made every other entry point
  // disappear along with it. Keep the failures on `surfaceErrors` so a future
  // diagnostic can report which seat was refused instead of only "nothing rendered".
  const surfaceErrors = []
  const seat = (label, register) => {
    try {
      register()
      return true
    } catch (error) {
      surfaceErrors.push({ seat: label, error })
      // Never fail silently: a refused seat used to leave a blank page and nothing
      // else, which reads as "the whole plugin is broken" to whoever is looking.
      try {
        console.error('[agent-browser] seat refused: ' + label, error)
        if (typeof window !== 'undefined' && window.__DSH_AGENT_BROWSER_ERRORS__ === undefined) {
          window.__DSH_AGENT_BROWSER_ERRORS__ = surfaceErrors
        }
      } catch { /* reporting must never be the thing that throws */ }
      return false
    }
  }
  seat('shell.overlay', () => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'agent-browser.window',
    order: 900,
    locale: 'agentBrowser',
    inject: () => ({ store, connection: ctx.connection, registry, openSidebarTab }),
  }, AgentBrowserOverlay)))
  seat('composer.dock.toggle', () => ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
    name: 'conversation.composer.dock',
    id: 'agent-browser.toggle',
    order: 100,
    locale: 'agentBrowser',
    inject: () => ({ store }),
  }, AgentBrowserDockButton)))
  seat('composer.dock.reveal', () => ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
    name: 'conversation.composer.dock',
    id: 'agent-browser.reveal-listener',
    order: 101,
    inject: () => ({ store, connection: ctx.connection, registry, sidebar }),
  }, AgentBrowserRevealListener)))
  try {
    if (typeof ctx.inject !== 'function') return
    ctx.inject(['sidebarRight', 'sidebarRightTabs'], scope => {
      sidebar.service = scope.sidebarRight
      const installed = installSidebarSeats(scope, { store, registry, t, sidebar })
      store.setSidebarAvailable(installed)
      scope.effect(() => () => store.setSidebarAvailable(false))
    })
  } catch (error) {
    sidebar.error = error
  }
}

if (typeof window !== 'undefined' && window.__ModuleLoader__) {
  window.__ModuleLoader__.load({
    id: 'codex-for-dsh-agent-browser',
    factory(require) {
      const React = require('react')
      return {
        inject: ['slots', 'locale', 'connection'],
        apply(ctx) { registerClient(React, ctx) },
      }
    },
  })
}
