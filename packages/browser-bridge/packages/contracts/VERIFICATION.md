# packages/contracts P0/P1 与复审修复验证记录

验证时间：2026-12-01T01:40:00Z（本地时间 2026-12-01 09:40:00 +08:00）  
范围：仅修改 `packages/contracts/**`。未修改 provider、extension、native host、installer 或项目根配置。

## 复审输入

已读取：

- 架构评审的**实施复审**记录（不在产品仓内维护，见根 README 的 Method & provenance）。
- 架构评审文档第 5–8 节（同上，仓外）。
- contracts 全部源码、测试、`package.json`、`tsconfig.json` 与旧 `VERIFICATION.md`。

本轮关闭的复审项：`CR-P0-01/02/03`、`CR-P1-01/02/03/04/05/08/09`。installer 相关项不在本包范围。

## 红测证据

在修改实现前新增 `tests/review-regressions.test.mjs` 并运行：

```text
node --import ./tests/register.mjs --test tests/review-regressions.test.mjs

tests 14
pass 2
fail 12
```

失败项直接复现：approval-once 可重复使用、lease 接受旧 policyVersion、navigate/reconnect 可扩大能力、credential 明文可透传、policyVersion 2 不可用、弱 approval 强度被接受、retryable 可错标、asset 名称/MIME 无限制、limits/deadline 无上限、decoder 无输入内存上限、browser 入口缺失、方法级 registry 缺失。

## 修复内容

### CR-P0-01 · approval-once 权威消费

- `evaluateOrigin()` 默认拒绝原始 `approval-once` grant，返回 `deny/APPROVAL_REQUIRED`。
- 只有 `ApprovalGrantConsumer` 在同时注入稳定 `consumerId` 与共享 `ApprovalReplayStore` 时产生的 `authority:true/replayScope:'shared'` token 才能满足 origin policy。
- 无参 consumer 仍可用作进程内测试/辅助，但其 token 为 `authority:false/replayScope:'process'`，不能授权 origin。
- 共享 store 的 `tryConsume(approvalRequestId, nonce)` 是跨进程 single-use 权威边界；本地 Set 只作快速失败与测试辅助。

### CR-P0-02 · lease policyVersion 与能力收紧

- `LeaseCommandContext` 新增必需 `policyVersion`；`validateLeaseCommand()` 在当前版本与 lease 版本不同时抛 `POLICY_VERSION_MISMATCH`。
- `LeaseTransitionOptions` 新增 `currentPolicyVersion`；提供时同样校验。
- `navigate`/`reconnect` 只允许保留或收紧能力；任何能力扩大抛 `CAPABILITY_DENIED`。扩大只能走显式 claim/审批并生成新 lease/fence。
- 其他非 claim transition 不允许改能力。

### CR-P0-03 · credential 隐私边界

- `credential:true` 节点禁止携带 `name` 或 `value`。
- `credential:true` 节点禁止敏感 attributes：password/passwd/pwd/otp/token/secret/credential/username/user/email/phone/autocomplete。
- 无害 metadata（例如 `type:'password'`）仍可用于标识控件类型。

### CR-P1-01 · policyVersion 参数化

- `evaluateOrigin()` 新增第 6 参数 `currentPolicyVersion`；`evaluateRedirectChain()` 同样支持。
- `grantAllowsAction()` 新增第 4 参数 `currentPolicyVersion`。
- `INITIAL_POLICY_VERSION=1` 仅作旧调用兼容默认值；新签发 version 2 grant 在传入当前版本 2 时可正常 allow，旧版本 grant 被拒绝。

### CR-P1-02 · browser-safe 入口与构建产物

- 新增 `src/core.ts`：常量、类型、错误码、严格 JSON、schema、policy、lease、approval、method registry，不依赖 Node。
- 新增 `src/framing-core.ts`：纯 `Uint8Array`/`DataView`/`TextEncoder`/`TextDecoder` 实现。
- 新增 `src/browser.ts`，只从 browser-safe 模块导出。
- 根 `src/index.ts` 保持 Node 兼容：继续导出 Buffer 版 `encodeFrame`/`FrameDecoder`，同时导出全部 core API。
- 新增 `tsconfig.browser.json`、`check:browser` 与 `build:browser`。
- 已生成 `dist/browser.js` 及配套 ESM 文件；扫描 `dist/*.js` 无 `Buffer` 或 `node:` 依赖。
- 扩展最终导入路径：`dsh-browser-contracts/browser`（默认解析到 `dist/browser.js`）。

### CR-P1-03 · 方法级 schema registry

新增 `src/methods.ts`：

- `METHODS` 覆盖架构方法表，包括 `system.hello`、browsers/tabs、policy、assets、cdp、content 与 sidepanel。
- 每个方法定义 direction、capability、idempotency、enabledByDefault、requiredParams、request/response/notification schema。
- 导出 `MethodName`、`P1_METHOD_NAMES`、`getMethodDefinition`、`validateMethodRequest`、`validateMethodResponse`、`validateMethodNotification`。
- `tabs.act` 按 click/type/scroll/press 分支严格校验；`cdp.send` 校验默认 CDP allowlist；`assets.put` 复用 asset 名称/MIME/大小限制；`system.hello` 校验 welcome limits。
- TypeScript 方法名类型与测试均从同一 registry 派生。

### CR-P1-04 · approval 强度与阶段约束

- `ApprovalGrant` 新增必需 `createdAt` 与 `policyVersion`。
- `nonce` 必须为 32 随机字节的 canonical unpadded base64url（43 字符，末字符受 canonical bit 约束）。
- `actionHash` 必须为 `sha256:<64 lowercase hex>`。
- TTL 最大 60 秒；恰好 60 秒通过，60 秒 + 1ms 拒绝。
- `ApprovalConsumeRequest.stage` 必需为 `claim` 或 `action`：claim 阶段不得带 leaseId，action 阶段必须与 grant 绑定同一 leaseId。
- 创建时间晚于当前时间的 grant 不可消费。

### CR-P1-05 · 资源、隐私与重试约束

- `ProtocolError.retryable` 必须与 `isRetryableErrorCode(code)` 一致。
- 快照 20k 字符预算覆盖 role、name、value 与 attributes 的键和值。
- asset 名称拒绝路径分隔符、控制字符、`.`/`..` 与可执行/active-content 扩展名；MIME 必须位于安全 allowlist。
- protocol limits 不得超过 frame/tab/snapshot/asset/heartbeat 硬上限，并要求 heartbeat timeout 大于 interval。
- request deadline 最大 120 秒。

### CR-P1-08 · endian 与输入内存上限

- `encodeFrameBytes(value, byteOrder)` 与 `FrameDecoder({ byteOrder })` 支持 `little`、`big`、`native`。
- Node `encodeFrame(value, byteOrder)` 保持 Buffer 返回类型。
- decoder 在拼接前检查 `maxChunkBytes` 与 `maxBufferedBytes`；默认硬上限为 8 MiB body + 4 bytes header，即 `8 MiB + 4 bytes`。
- 超限抛 `INPUT_TOO_LARGE`，首次致命错误后 decoder 保持失败状态。

### CR-P1-09 · 红测与回归

- 新增 `tests/review-regressions.test.mjs` 固化本轮复审红测。
- 新增 `tests/methods.test.mjs` 覆盖方法级正反例。
- 扩充 approval、schema、framing、policy、lease 测试，覆盖权威 token、共享重放、阶段约束、TTL、credential、browser dist、endian 与内存上限。

## API 兼容性与需要调用方适配的点

保持根导出兼容：`PROTOCOL_VERSION`、`NATIVE_HOST_NAME`、`MAX_*`、`ERROR_CODES` 原键值、envelope/类型名称、Buffer 版 `encodeFrame`/`FrameDecoder`、`normalizeOrigin`/`evaluateOrigin`、`transition`/`isLeaseActive` 均保留。

需要调用方显式提供的新安全字段：

- `ApprovalGrant.createdAt`、`ApprovalGrant.policyVersion`。
- `ApprovalConsumeRequest.stage`。
- `LeaseCommandContext.policyVersion`。
- 新逻辑应传入 `evaluateOrigin(..., now, blockedOrigins, currentPolicyVersion)` 的当前 policyVersion。
- response error 的 `retryable` 必须与错误码表一致。
- asset MIME/名称必须符合新 allowlist。

## 最终验证命令

```text
npm test
npm run check
npm run check:browser
```

结果：

- `npm test`：exit 0，73 tests / 73 pass / 0 fail。
- `npm run check`：exit 0（`tsc --noEmit`）。
- `npm run check:browser`：exit 0（browser lib、`types:[]`、无 Node 类型）。
- `npm run build:browser`：exit 0，生成 `dist/browser.js` 及配套 ESM/声明文件。

### 最终 `npm test` 日志

```text
> dsh-browser-contracts@0.1.0 test
> npm run build:browser && node --import ./tests/register.mjs --test tests/*.test.mjs

> dsh-browser-contracts@0.1.0 build:browser
> tsc -p tsconfig.browser.json

✔ approval grant is consumed once and returns the validated grant (1.9285ms)
✔ expired approval fails closed and is not marked consumed (0.136ms)
✔ approval binding rejects session call tab lease and action mismatches (0.226625ms)
✔ approval origin must be valid and exactly match the grant (0.130ms)
✔ approval cannot be escalated beyond its capability set (0.107125ms)
✔ nonce reuse is treated as replay even with a different approval id (0.099ms)
✔ a malformed attempt does not burn an otherwise valid grant (0.091541ms)
✔ claim-stage approval may omit leaseId but action-stage approval may not (0.101042ms)
✔ approval TTL accepts exactly 60 seconds and rejects one millisecond more (0.116958ms)
✔ approval cannot be consumed before its creation time (0.272916ms)
✔ only an authoritative shared-consumer token can satisfy origin policy (0.276791ms)
✔ encodeFrame and FrameDecoder round-trip a JSON object (2.604083ms)
✔ decoder handles sticky packets in one chunk (0.291709ms)
✔ decoder handles fragmented headers and bodies (0.593416ms)
✔ decoder preserves a partial trailing frame after complete frames (0.598375ms)
✔ declared oversize frame fails immediately from the header (0.704ms)
✔ encodeFrame rejects a body larger than the frame budget (10.664458ms)
✔ decoder rejects duplicate keys instead of letting JSON.parse overwrite them (0.2365ms)
✔ decoder rejects non-lossless numbers and non-object roots (0.287583ms)
✔ decoder rejects malformed JSON and invalid UTF-8 (0.1415ms)
✔ strict encoder rejects values JSON.stringify would silently coerce (0.160791ms)
✔ lease state machine follows the documented P1 lifecycle (0.583875ms)
✔ invalid lease transitions fail with a stable error code (0.267292ms)
✔ transition rejects a stale expected fence before mutating the lease (0.073459ms)
✔ navigation and reconnect raise the fence and invalidate old commands (0.532084ms)
✔ user takeover moves an active lease to handoff and raises the fence (0.05725ms)
✔ heartbeat updates liveness without changing the command fence (0.055417ms)
✔ validateLeaseCommand accepts only current active matching commands (0.131666ms)
✔ expired and revoked leases reject commands and expireIfNeeded is idempotent (0.111792ms)
✔ method registry covers the P1 RPC surface with security metadata (0.445458ms)
✔ tabs.claim validates origin capabilities and required call identity (0.749125ms)
✔ tabs.navigate validates both current and target origins (0.171834ms)
✔ tabs.act enforces action-specific fields (0.137167ms)
✔ cdp.send rejects methods outside the default allowlist (0.138709ms)
✔ assets.put reuses asset name MIME and size restrictions (0.295875ms)
✔ method response schemas validate handshake limits and snapshots (0.263958ms)
✔ method notification schema validates lease revocation identity (0.113708ms)
✔ normalizeOrigin canonicalizes scheme host IDNA and default ports (6.18875ms)
✔ normalizeOrigin rejects credentials malformed input and non-HTTP origins (0.109834ms)
✔ origin matching is exact and never suffix-based (0.082708ms)
✔ evaluateOrigin allows only active grants with the requested capability (0.201042ms)
✔ evaluateOrigin fails closed for illegal and blocklisted origins (0.074208ms)
✔ redirect chains re-check every hop and stop at the first failure (0.465208ms)
✔ grantAllowsAction enforces policy version expiry capability and scope (0.075083ms)
✔ CR-P0-01: raw approval-once origin grants are never reusable (0.836792ms)
✔ CR-P0-02: lease commands reject a stale policyVersion (0.2975ms)
✔ CR-P0-02: navigate and reconnect cannot expand lease capabilities (1.6445ms)
✔ CR-P0-03: credential nodes reject plaintext name/value and sensitive attributes (0.541458ms)
✔ CR-P1-01: policyVersion is supplied by the caller and version 2 grants work (0.17475ms)
✔ CR-P1-04: approval grants enforce nonce/actionHash strength and maximum TTL (0.693042ms)
✔ CR-P1-05: retryable must match the error-code table (0.23ms)
✔ CR-P1-05: snapshot character budget includes role and attributes (0.376209ms)
✔ CR-P1-05: asset names and MIME types are restricted (0.45675ms)
✔ CR-P1-05: protocol limits and request deadlines have hard ceilings (0.725125ms)
✔ CR-P1-08: framing supports explicit endian adaptation (0.516291ms)
✔ CR-P1-08: decoder bounds input memory before concatenation (0.09225ms)
✔ CR-P1-02: browser source and dist entries are importable without Node globals (15.665958ms)
✔ CR-P1-08: native-endian framing round-trips on the current platform (0.188708ms)
✔ CR-P1-03: P1 method registry and method validation are exported (0.074959ms)
✔ request envelope accepts the canonical P1 shape (1.059042ms)
✔ request envelope rejects unknown fields and missing data (0.274583ms)
✔ request envelope rejects wrong version and invalid deadline (0.083791ms)
✔ request data must be lossless JSON (0.099416ms)
✔ response envelope accepts result or error but not both (0.173292ms)
✔ response error codes are strict and retryability is centralized (0.067ms)
✔ notification envelope has no id and validates its params (0.099708ms)
✔ parseEnvelope discriminates all three envelope kinds (0.124333ms)
✔ origin grant schema enforces canonical origin and scope consistency (0.692958ms)
✔ lease schema rejects zero fence and non-canonical origin (0.265981ms)
✔ snapshot schema enforces node and visible-text budgets (5.359625ms)
✔ asset schema enforces byte budget and sha256 shape (0.305667ms)
✔ approval grant schema requires singleUse true (0.367292ms)
✔ credential nodes allow harmless metadata but reject sensitive attributes independently (0.217417ms)
ℹ tests 73
ℹ suites 0
ℹ pass 73
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 310.782167
```

### TypeScript 日志

```text
> dsh-browser-contracts@0.1.0 check
> tsc --noEmit

> dsh-browser-contracts@0.1.0 check:browser
> tsc --noEmit -p tsconfig.browser.json
```

两条命令均 exit 0。

## 边界

- 本包不访问 Chrome、DSH Context、文件系统或网络。
- `ApprovalReplayStore` 是权威边界接口；本包不实现跨进程持久化。生产消费者必须注入共享 store，进程内 consumer 不能独自承担跨进程 single-use。
- 方法级 registry 覆盖架构方法表；具体工具参数仍由 provider 做面向模型的 schema/提示词校验，但 transport 边界可直接使用本 registry 防止三层漂移。
