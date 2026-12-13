# f2p/ — 冻结期红测（F2P 先行，实现待解冻）

> 任务 **T012**。对应本包 `docs/CODEX_IAB_PARITY.md` 行为契约清单的 **21 条**（契约编号 A1…C2）；
> 2026-12-13 整合轮又自原始工程树移植入 **d 系 25 根**（0.2.12 修复杆与常设护栏，索引见 §8）。
> 本目录**只新增文件**，`packages/host/src/**` 与 `client.js`/`index.js` 的改动只随产品修复发生（见 §8/§9）。
> 目的：把"改完之后应该是什么样"先钉成可执行断言；解冻后改实现，红的自己变绿。

## 1. 怎么跑（⚠ 请用下面这条，不是目录式）

```bash
# 唯一推荐形式
cd dsh-agent-browser && node --test packages/host/test/f2p/*.f2p.mjs

# 单条
node --test packages/host/test/f2p/a02-i2-move-neutral.f2p.mjs
```

⚑ **`node --test packages/host/test/f2p/`（传目录）在本机 Node v24.20.0 下跑不起来**：
Node 会把目录当模块解析并报 `Cannot find module '…/test/f2p'`，结果是 `tests 1 / fail 1`
—— 那**不是红测，是加载失败**，会被误读成"套件炸了"。故必须用 shell glob 展开成文件列表。

## 2. 为什么不会污染绿色基线（防「假绿疲劳」的反向工程纪律）

`packages/host/package.json` 的测试脚本是：

```json
"test": "node --test test/*.test.mjs"
```

静态核对（**没有真的执行 npm test**——其中 `webtransport-quic.test.mjs` 会起真实 Chromium，违反本任务红线）：

| 检查 | 结果 |
|---|---|
| `ls test/*.test.mjs` 收集数 | **22 个文件，来自 f2p/ 的 = 0** |
| f2p 文件是否可能被 `test/*.test.mjs` 命中 | **0**（该 glob 不跨目录；且我们的后缀是 `.f2p.mjs`，**两道都不匹配**） |
| 结论 | 主仓跑 `npm test`（含打包产物路径）**永远收集不到本目录**；交付树保持全绿 |

双保险是刻意的：**目录不同 + 后缀不同**，任一生效即可保证不被误收；两条同时用，防的是将来有人改 glob。

## 3. 当前红/绿分布（本轮实测）

```
tests 57   pass 29   fail 27   skipped 1
（**本表为 a/b/c 独占期旧分母，已被 §9 取代**）
```

| 类别 | 数量 | 期望状态 |
|---|---|---|
| **F2P 断言（描述解冻后行为）** | **27 条，全红** | ✅ 预期红——红在"缺的行为"上 |
| **反向样本（P2P，描述不得改变的既有事实）** | **28 条，全绿** | ✅ 必须绿；一条红就说明桩或假设有错 |
| **反证记录**（B1 里断言 `DOMSnapshot` 尚不在 allowlist） | 1 条，绿 | ✅ 它是**扩面闸门**：将来有人偷偷放开 allowlist，这条会红 |
| **skip** | 1 条 | ✅ 见 §4 |

⇒ **21 条里 20 条可测**，每条至少 1 个 F2P + 1 个反向样本（A2/A3/A9/A12/A13/B1/B2/B3/B5/C1/C2 给了 2-3 个反向样本）。

## 4. skip 的条目与原因（不假装能测）

| 文件 | 测试 | skip 原因 |
|---|---|---|
| `b05-i7-focus-token.f2p.mjs` | 「B5 桌面分支不可测（诚实标注）」 | 需 **A2 桌面壳 CDP 中继**（`desktop-patch/A2-DESKTOP-CDP-RELAY.md` L1 明确「未应用，等维护者拍板」）。焦点漂移在 host 侧没有对应通道，**写了也是空断言**。D3 拍板前保持 skip；拍板后这条要在壳侧另立测试 |

⚠ 另有两条**部分可测**，已如实标注在文件头，未伪装成整条可测：
- `b01/b02`（N-1/N-2 批量快照）：断言的是**CDP 往返次数**与**不再逐节点查几何**这两个可观测性质，
  没有断言具体实现（因为实现需要**先扩 allowlist**——`DOMSnapshot.captureSnapshot` ∉ 46 条白名单，
  属安全面扩张，须 lead + 维护者知情）。所以这两条 F2P 现在红，
  但**变绿的前提之一是 allowlist 扩面被批准**，不是纯代码改动。

## 5. 文件 ↔ 行为契约 ↔ 契约行 对照

| 文件 | 契约 | 契约行 | 一句话（F2P 钉住的行为） |
|---|---|---|---|
| `a01-r5-allowlist-hint` | A1 | R-5 | 拒绝消息携带替代 API 指引 |
| `a02-i2-move-neutral` | A2 | I-2 | 纯移动 `button:'none'` + `buttons:0`，且不残留按下态 |
| `a03-i3-held-drag-move` | A3 | I-3 | 装配层可前传 `buttons` 位掩码；tracker 暴露同源位图 |
| `a04-i4-wheel-preamble` | A4 | I-4 | wheel 前一次同点 `mouseMoved`（**修 hover 态，不是修落点**） |
| `a05-c3-frame-attribution` | A5 | C-3 | 非本流 sessionId 的帧不 ack、不广播 |
| `a06-c4-retired-sessions` | A6 | C-4 | stop 后留有 TTL 的退役 sessionId 记录 |
| `a07-c8-screenshot-timeout-tier` | A7 | C-8 | 视口/带 clip 两档超时分离 |
| `a08-c9-credential-precheck-nonfatal` | A8 | C-9 | 预检不可用与检出凭据**错误码可区分**（**不放宽 fail-closed**） |
| `a09-n5-ref-backendnode` | A9 | N-5 | 对外 ref 含 backendNodeId，候选顺序变化后仍可解析 |
| `a10-n7-opacity-invisible` | A10 | N-7 | `opacity:0` 节点不得当可见元素 |
| `a11-n8-name-source` | A11 | N-8 | 输出 `nameSource`，缺来源时不得凭空造 |
| `a12-f3-sufficiency-floor` | A12 | F-3 | 元素过少标 `sufficient:false`（与 `truncated` 独立） |
| `a13-f4-oversized-page` | A13 | F-4 | 超预算 3 倍标 `degraded:true`，普通页不得误标 |
| `a14-r6-param-shape-deny` | A14 | R-6 | 参数级判定谓词存在且拒危险形状 |
| `b01-n1-batch-snapshot` | B1 | N-1 | 快照 CDP 往返数不随元素数线性增长 |
| `b02-n2-geometry-source` | B2 | N-2 | 几何不再来自逐节点 `DOM.getBoxModel` |
| `b03-f1-document-identity` | B3 | F-1 | 文档身份变更即 stale（6 字段校验 + TTL 一条不松） |
| `b04-f2-observation-counters` | B4 | F-2 | 快照携带 `documentId` 与独立导航计数 |
| `b05-i7-focus-token` | B5 | I-7 | 键/鼠装配携带焦点令牌；无令牌时逐字向后兼容（桌面分支 skip） |
| `c1-n6-credential-fail-closed` | C1 | N-6 | 用途不明的可编辑字段按凭据处理（**未知即凭据**） |
| `c2-t7-beforeunload-selfclose` | C2 | T-7 | 仅自发起关闭的 beforeunload 放行，其它弹窗仍拒 |

## 6. 转正流程（合流后逐条做）

1. 实现改完后，把对应文件**移动**进正式 glob：`mv test/f2p/aXX-*.f2p.mjs test/aXX.test.mjs`
2. 移入后立即复跑 `npm --prefix packages/host test`，该条必须全绿（F2P + 反向样本一起绿）
3. 从本 README §3 的计数里扣掉；21 条全部移完即删除 `test/f2p/` 目录
4. **禁止**为了变绿而放宽反向样本——反向样本一旦改动，等于把"不得回归的既有事实"改了口径，
   该条要重新走 lead 复核

## 7. 本轮写测试时抓到的一处实质纠正（重要）

`a08`（C-9）初稿写的是「预检自身失败 ⇒ 打标记并继续截图」，即把"截图可缺省"
当成无条件规则。**反向样本把它拦下了**：DSH 的
`assertNoVisibleCredentials` 抛的是
`Screenshot blocked because sensitive fields could not be ruled out`
—— 连"排除不掉"都按有凭据处理，是**故意的 fail-closed**。
照初稿实现等于把一条安全线拆成可用性优先。

已收窄为：**要求两种失败给出可区分的错误码**（让辅助截图路径**自己**选择缺省），
主截图路径仍阻断；并把"检出凭据必须继续阻断"和"干净页面必须通过"两条反向样本钉死。

⚑ 教训：**"截图可缺省"只适用于审批缩略图，不适用于主截图。**
平移对方行为时必须先确认"这条容错发生在哪一个调用面上"，否则会把安全默认一起搬过来。


## 8. d 系列（1204 线成果，2026-12-13 由整合轮自原始工程树移植入本仓）

`d01`~`d25` 覆盖 0.2.12 的七根产品修复与常设护栏；逐杆语义如下（内部锚点登记在战役侧，不随本仓发货）：

| 文件 | 钉的行为 | 0.2.12 终态 |
|---|---|---|
| `d01-r1-live-screencast-guard` | live 帧缺失必须抛错，不得静默回退静态截图 | ✅ 绿（`service.js` 守卫 + 新错误码 `NO_LIVE_SCREENCAST_FRAME`） |
| `d02-r2-attachment-generation-guard` | 异步 hop 后必须重验附着身份 | ✅ 绿（`cdp-pipe.js` 世代表由事件流自喂，零新调用点） |
| `d03-r4-wait-attribution` | 等待结算后会话可查 `{event,frame,at}` | ✅ 绿 |
| `d04-r5-frame-target-distinguishable` | 目标帧/别的帧结束必须给出不同可见结果 | ✅ 绿 |
| `d05-r6-waiter-navigation-identity` | waiter 须带导航身份 | ✅ 绿（只补可观测性；「同名等待是否一锅端」候维护者裁，见 §10） |
| `d06`~`d09` | 尾点 origin 的**不变式**四杆（不锁修法） | ✅ 绿（d06/d08/d09 移植时一字未动；d07 重取锚点，见 §10） |
| `d10`~`d14`、`d17`、`d18` | 凭据词表 tel/mobile/passcode 该拦 + hotel/motel/template/`q` 不该误伤 | ✅ 绿（词表补丁既有成果，本轮回归未退化） |
| `d15-c08-credential-underscore` | `api_key` 等下划线词形的值必须脱敏 | ✅ 绿 |
| `d16-c09-credential-sk-prefix` | 值形如 `sk-…` 必须按值判抹掉 | ✅ 绿（⚠ 移植时随杆带来**夹具接线纠正**，见 §10） |
| `d19`~`d21` | 注入类方法参数必须是宿主固定字面量（G1/G2/G3 常设护栏） | ✅ 绿（纯护栏） |
| `d22`~`d24` | 管道 spawn 形状 / 启动自检 / 传输信任模型 | ✅ 绿（纯护栏） |
| `d25-a-prime-origin-normalization` | 尾点补丁由「无条件拒绝」重造为**归一化比较**：合法 FQDN 必须绿、绕过必须红、不得放宽成前缀匹配 | ✅ 8/8 绿 |

**样本依赖的处理（发布硬闸）**：`d01`/`d02` 的原稿在模块顶层 `readFileSync` 第三方产品盘上路径——
本仓一律改为 `process.env.DSH_SAMPLE_DIR`（指向含 `browser-service.mjs` 的目录），
**缺席即诚实 skip 并打印原因，不假绿**；DSH 侧的守卫断言不受样本缺席影响，照跑。
反向自证命令（期望 0 个样本类 fail，skip 均带原因）：

```bash
cd packages/agent-browser/packages/host
env -u DSH_SAMPLE_DIR node --test test/f2p/d01*.f2p.mjs test/f2p/d02*.f2p.mjs 2>&1 | grep -E 'skip|fail'
```

## 9. 计数（本树实测，2026-12-13 整合轮；取代 §3 的 a/b/c 旧分母）

```
tests 89   pass 59   fail 27   skipped 3
```

| 类别 | 数 | 说明 |
|---|---|---|
| 设计冻结候解冻（a/b/c 系） | **27 红 / 21 文件**（a 19 + b 6 + c 2） | 整合轮**一律不动 src**；解冻钥匙（设计稿 / allowlist 扩面批准 / 语义拍板）在本仓外 |
| 本轮靶（d 系缺陷杆） | 7 → **0 红** | d01~d05、d15、d16 全绿 |
| 反向样本 / 常设护栏 | 52 绿 | 含 d25 的 8 条与 d07 重锚后的断言 |
| skip | 3 | `b05` 桌面分支（候 D3 拍板）+ `d01`/`d02` 样本前提（`DSH_SAMPLE_DIR` 缺席） |

与原始工程树（89/61/27/1）的两处差异及原因，逐条登记在整合交令册
`INTEGRATION-20261213.md`，此处不重复数字之外的判断。

## 10. 整合轮对杆本身动过的三处（透明登记）

1. **`d16` 夹具接线纠正**（非放宽）：原稿把 AX `value` 写死成电话号码，而测试体传给 `leaky()` 的
   被测值实参**被函数签名丢弃** ⇒ 该杆在任何 src 状态下都不可能变绿。改法是让夹具真的接收被测值。
   诚实性双向复验：旧 src + 新夹具 ⇒ 仍红且红因逐字为「值 sk-proj-abcdefgh 被原样带进快照」；
   新 src + 新夹具 ⇒ 绿。
2. **`d07` T2 ② 重取锚点**（杆内自述授权的动作）：旧锚钉的是「带尾点一律被拒」这条**副作用记录**，
   并在原文写明「若此处变绿 ⇒ 须重取锚点并复核语义」。A′ 重造为归一化后变绿是预期事件。
   新锚 5 条断言：FQDN 放行、归一化落同一 origin 串、前缀匹配不误伤、子域不误伤、双尾点仍 fail-closed。
3. **`d05` 的刻意未做**：本轮只把错配做成**可观测**（`mismatched` 旗标 + 双 epoch 并列），
   行为语义一字未动——「同名等待是否一锅端」是一条待维护者裁决的语义；若判定本就该一锅端，
   须在行为契约里显式写下并关杆，不许留成静默分歧。生产树护栏 `test/wait-and-frame-guards.test.mjs`
   把这条边界钉住。

另：d01/d02/d03~d05 本轮已落地实现，其**行为面**改由生产测试树的常设护栏承载
（`packages/host/test/wait-and-frame-guards.test.mjs`，`npm test` 天天跑），本目录的杆保留
「样本前提 + 源码形态」两层核验，语义不重叠。
