# Codex CUA 高价值 facade 契约

日期：2026-12-01  
范围：`codex-cua-facade.js`、`ax-diff.js`、`cua-provider.js`。  
边界：只包装现有 DSH `tools.cua` binding；不直接调用 macOS API，不伪造 AX、截图或系统使用频率。

## 1. 入口

```ts
var { connectCodexCua } = await import(
  'dsh-codex-computer-use/codex-cua-facade'
)
var cua = connectCodexCua(() => tools.cua)
var state = await cua.getAppState('Safari', { windowId: 7 })
```

`connectCodexCua(getTool, options?)` 的 `getTool` 在**每次原生操作前**重新求值，不会捕获某一次已结束 PTC execution 的 binding。原生拒绝、超时和取消原样向上抛出，不重试。

`options.now` 仅用于测试注入时钟；生产默认使用当前时间。

## 2. `getAppState(selector, options?)`

### 输入

| 字段 | 类型 | 默认 | 含义 |
|---|---|---|---|
| `selector` | `string` | 必填 | DSH `getApp` 接受的应用名、bundle id、路径或 PID 字符串 |
| `windowId` | `positive integer` | 省略 | 省略时先读应用级 AX，再选 focused / on-screen / sole window 截图 |
| `screenshot` | `boolean` | `true` | `false` 时只返回 AX/state |
| `diff` | `boolean` | `true` | `false` 时仍返回 revision，但 `diff = null` |
| `includeScreenshotBytes` | `boolean` | `false` | 是否额外返回 `Uint8Array`；默认保持 JSON-safe |
| `maxElements` / `maxDepth` | `positive integer` | 省略 | 透传给 DSH `getState` |
| `includeMenus` / `details` | `boolean` | 省略 | 透传给 DSH `getState` |

非法 option 在任何原生调用前失败。

### 实际 binding 调用

默认成功路径严格调用：

1. `getCapabilities`
2. `getApp`
3. `getState`
4. `screenshot`

没有并行猜测，没有绕过 DSH 的应用同意、附件管线、取消或新鲜度检查。截图失败时整个 `getAppState` 失败，不发布部分 snapshot，也不增加使用计数。

### 返回

```ts
{
  app: { appHandle, name?, bundleId?, pid?, running? },
  windowId,                 // getState 的作用域；应用级读取时为 null
  screenshotWindowId,       // 实际截图窗口
  state: {
    appHandle,
    windowId,
    focusedWindowId,
    snapshotId,             // 原生 snapshot 身份
    tree,                   // 原始 AX 文本
    windows,
    truncated
  },
  screenshot: null | {
    mimeType,
    data,                   // canonical base64；通常不要直接 return/print
    pixelWidth,
    pixelHeight,
    windowId,
    coordinateSpace,
    bounds,
    attachment,
    encodedBytes,
    bytes?                  // 仅 includeScreenshotBytes=true
  },
  revision: {
    revision,               // facade 本地语义 revision，从 1 开始
    revisionHash,           // sha256:<hex>
    nativeSnapshotId,       // 本次原生 snapshotId
    changed,                // 与上一次同 app/window 内容相比
    diff,
    observedAt
  },
  usage: {
    local: null | { frequency, firstUsedAt, lastUsedAt, source: 'facade-local' },
    system: { status: 'UNVER', reason: '...' }
  }
}
```

## 3. AX snapshot diff / revision

- revision 的输入是 `tree + windows + truncated` 的规范化 JSON。
- 原生 `snapshotId` 每次读取都可能变化；内容不变时 facade revision 保持不变，避免把“重新读取”误报成界面变化。
- 第一次观察返回 `diff.kind = 'baseline'`。
- 后续返回 `diff.kind = 'delta'`，字段为 `added`、`removed`、`changed`、`unchanged`、`truncated`、`metadataChanged`。
- diff 来自 [`ax-diff.js`](../ax-diff.js)，最多比较 400 行；超出即 `truncated=true`，不会静默宣称完整。
- 该 revision 是** facade 本地内容 revision**，不是 Codex 的 `UIElementTreeRevision`，也不是 macOS 原生 AX revision。元素操作仍必须使用本次 `state.snapshotId` 和最新 AX 读取。

## 4. 应用最近使用 / 频率

```ts
var apps = await cua.listApps()
var matches = await cua.findApps('Safari')
var usage = cua.getAppUsage('Safari')
```

- `listApps` / `findApps` 保留 DSH 的 running / installed 发现结果，并附 `usage`。
- `usage.local.frequency`、`firstUsedAt`、`lastUsedAt` 只统计**当前 facade 实例**通过 `getAppState` 成功观察到的次数。
- `usage.system.status` 恒为 `UNVER`。当前 DSH CUA binding 没有暴露 macOS 最近使用或频率 API；本包没有 verified 的本机 API 可调用。
- 因此不能宣称实现了 Codex `list_apps` 的“最近 14 天 + 系统频率”语义。该部分保持 UNVER，不用本地计数冒充系统数据。

## 5. stale socket 修复

旧实现只等待 `/tmp/dsh-cua-<uid>/<runtimeKey>.sock` 文件存在。helper 已死但文件残留时，会立即 `connect` 并收到 `ECONNREFUSED`。

现在 `managedChannel`：

1. spawn 前记录旧 `.ready` / `.sock` 的 inode 与 mtime；
2. spawn 后要求 `.ready` 为普通文件、`.sock` 为 socket；
3. 校验 `.ready` 的 `type=ready`、`protocol=1`、`runtimeKey`；
4. 接受以下任一真实就绪证据：
   - 两个文件均由本次 spawn 新产生（mtime 新于启动且 inode/mtime 变化）；或
   - `.ready.pid` 对应进程仍存活（兼容同版本 shared helper 已服务其他 Agent 的情况）；
5. 只有满足条件后才 `connect`；超时和 helper 提前退出语义保留。

## 6. 验证

```bash
cd bundle
npm test
node --test tests/managed-channel.test.mjs
node --test tests/codex-cua-facade.test.mjs
node --test tests/codex-cua-integration.test.mjs
```

覆盖：

- 默认 `getAppState` 的 binding 调用顺序、AX + screenshot 返回；
- 内容不变 / 变化时的 revision 与 diff；
- 截图失败不发布部分状态；
- 非法 window、非法 option、缺失 app 等负样本；
- 每次操作重新解析 current binding；
- 本地 frequency 与 system UNVER；
- stale socket 0 连接、fresh ready 后握手、超时与提前退出；
- 真实 DSH `cua` tool + 受管 helper channel + 附件管线的集成路径。集成 helper 是确定性协议 fixture，不读屏、不控桌面。

最终机械复跑：`npm test` 连续 10 次均为 **26/26 PASS**（新增 fixture 身份回归后）。后续独立复跑曾出现一次集成 fixture `NATIVE_EXITED`；重新调查后确认代码级根因是**测试 fixture 身份碰撞**：确定性 helper 内容产生相同 runtimeKey/socket，多个独立测试进程并行时会互相 unlink/连接对方的 socket。10 路并行复现为 5/10 失败（`NATIVE_EXITED`、`connect ENOENT`、跨实例状态污染）。修复为每次安装 helper 追加唯一 run 标记，并在 fixture exit 时清理自己的 socket/ready；新增 runtimeKey 唯一性回归测试。修复后：20 路并行集成 20/20 PASS、10 次全量 26/26 PASS、3 组双全量并发 6/6 PASS。此前生产 row 切换造成的外部 helper 清理是一次可能因素，但不是唯一根因。

真实 macOS Accessibility/TCC 状态属于每台机器各自的授权现状，必须在本机用系统设置或 `tccutil` 现场核验；本仓库不代填结论。

## 7. 剩余 UNVER

- macOS 系统级最近使用 / 频率 API：UNVER。
- Codex 原生 `UIElementTreeRevision` 语义：UNVER；本包只提供内容 hash + 本地单调 revision。
- 生产权限授予后的真实 Safari / 微信等 AX 与截图行为：UNVER；本轮集成测试使用确定性 helper。
- 真实模型任务成功率、token 变化、峰值内存：UNVER。
- 共享 helper 已存活时的 PID 复用极端边界：未构造真实 PID 复用攻击；正常路径由 ready runtimeKey、socket 类型和 fresh 文件身份共同约束。
