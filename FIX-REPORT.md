# FIX-REPORT · 任务书 G（gh-fixes-renewal 收口）

- 执行线：gh-fixes-renewal（接棒 gh-p0-fixes 停摆现场）
- 开工现场：HEAD `7ea4b7e`；工作树两笔在途改动（`pretest` 行、`tabsListRequest`）**非我产生、未提交、未回滚、未覆盖**——已通报 lead，commit 全程只 stage 显式路径。
- 收口时 HEAD：`4ea1907`（含 audit-closeout 线两笔 `94bef95`/`6289849` + 我 13 笔）。
- 边界遵守：禁 push ✓；绝对禁删（helper 出 git = `git update-index --force-remove`，盘上文件完好）✓；根 `.gitignore` 全程未碰（closeout 的 15 行忽略在其 commit 内，我用 per-directory ignore）✓；不碰 `~/.dsh`/`项目源码/**` ✓；一切对外停在就绪 ✓。

> ### lead 复核章（2026-12-13 10:1x，第二双眼独立验证）
> 执行者两度断气，lead 逐项实盘核，**未发现虚报**，且两处独立确认：
> 1. **D 族根因复现**：lead 亲跑 `node -e "'  4242 /Applications/x\n'.match(/^\s*(\d+)\s+(.*)$/)"` → **`null`**，证实"JS `$` 不带 `/m` 不匹配行尾 `\n`、ps 每行带 `\n` ⇒ 身份探针在 ps 真能跑的机器上恒 null"。前执行者"清理不彻底=fail-closed 设计"的判词，**对设计半句、对结果全错**——本 lead 一度也接受了该说法，被接棒者纠正，记账。
> 2. **两笔无主改动收编**：报告第 4 行的 `pretest`/`tabsListRequest` 已由 lead 核为正确修复并本地提交 `e4e7760`（`tabsListRequest` 与真源 `packages/contracts/src/methods.ts` 逐字一致、非死代码〔271/373 两处调用〕、`pretest` 不成环；contracts workspace 现跑 **74/74 绿**）。
> **HEAD 完整性**：18 条待推 commit 经 `git merge-base --is-ancestor` 逐验**全在 HEAD 祖先**（含 `b8bf794` 默认档修正、`6289849` 发布闸门、`7bfd2ac` A族定时器、`90e36ca`/`dcc169e` D族、`8b715d4` client去重）。
> **证据路径归位**：`FIX-REPORT.md` 与 `AUDIT-EVIDENCE/`（12 份 `ci-sim-*.log`）已由 `staging/` 根 `mv` 入本仓库根；正文中 `staging/AUDIT-EVIDENCE/…` 一律读作仓库内 `AUDIT-EVIDENCE/…`。
> **发布闸门仍待主令**：① push 这 18 commit → 看 GitHub Actions 是否转绿（审核员"HEAD 红"这条**只有真 CI 绿才算闭**）；② 建 Release 挂三 tgz（本地 pack 已双次同哈希）。P1-5 已由 `8b715d4` 去重：agent-browser 的重复投影合一，现 `git ls-files packages/agent-browser/client.js packages/agent-browser/packages/client/client.js` → **仅根 1 份**（另 `native-client.js` 属 browser-bridge，非本次去重对象）。

## 一、终态三态表（套件×命令×pass/fail/skip）

命令一律为干净 clone（`git clone staging/codex-for-dsh`，无 node_modules）内的：
`npm install --ignore-scripts && npm run build && npm run check && npm test`（原始输出见 `staging/AUDIT-EVIDENCE/ci-sim-*.log`）。

| # | 套件（× 命令） | tests | pass | fail | skipped |
|---|---|---|---|---|---|
| 1 | dsh-codex-computer-use | 29 | 29 | 0 | 0 |
| 2 | dsh-agent-browser-tools（`tsx --test tests/*.test.ts`） | 49 | 49 | 0 | 0 |
| 3 | dsh-agent-browser-client（`node --test tests/*.test.mjs`） | 107 | 105 | 0 | 2（reveal 无 GUI 会话、multi-session 无 React UMD，均打印原因） |
| 4 | dsh-agent-browser-host（`node --test test/*.test.mjs`） | 305 | 305 | 0 | 0 |
| 5 | bridge-bundle / contracts / provider / installer | 4 / 74 / 14 / 24 | 全过 | 0 | 0 |
| **合计** | | **606** | **604** | **0** | **2** |

缺席形态（模拟 ubuntu 腿；`DSH_AB_FORCE_BROWSER_ABSENT=1 DSH_AB_FORCE_HELPER_ABSENT=1 npm test`）：
**606 tests / 561 pass / 0 fail / 45 skipped**——45 条 skip 每根打印缺失原因（无 LaunchServices helper 28、无 Chromium 浏览器 15、reveal/multi-session 2）。原始日志 `ci-sim-absent-test.log`。

Node 矩阵验证（官方 tarball SHA256 验签）：host 套件 v24.20.0=**305/305**、v22.21.1=**305/305**、v20.20.0=**305/305**（日志 `host-suite-node{20,22,24}.log`；QUIC 用例含 `QUIC_EVIDENCE result:PASS` 行）。

## 二、失败族全解（前执行者断点之后测到根因）

CI run 48992440469 失败面：**macos-22 41 根**（25 `fail` + 16 `cancelledByParent`；host 套件 tests=295 pass=254 → 41 非过）+ **ubuntu-22 1 根**（codesign，&& 链此后 agent-browser/bridge 未跑）= 42 根。A+B+C+D=41 恰为 macos-22 全失败面，E=1 为 ubuntu。本机 Node 22 确定性复现 A 族全 16；`taskpolicy -b` 4 核饥饿复现 B/C 族。逐族：机制判词 → 修复/skip 判定。

### A 族（16）cancelledByParent：`Promise resolution is still pending but the event loop has already resolved`
- 用例：cdp-pipe 3（rejects non-allowlisted / rejects pending after close / startup-only rejected）+ contract-020 13（navigation timeout … egressProxy fail-closed）。
- **最小复现**：本机装官方 Node 22.21.1 → `node --test test/cdp-pipe.test.mjs test/contract-020.test.mjs` → 16 ✖ **本机即复现**；20 行脚本 `/tmp/repro-a.mjs` 钉死机制：「await 一个仅由 `timer.unref()` 定时器决议的 promise + 无其它 ref'd 句柄」→ Node 22/20 判死（runner 子进程的 IPC 通道不保活循环），Node 24 runner 持保活句柄 → 定时器照触发 → 作者机永远绿。
- **判定：修实现（非 skip）**——`cdp-pipe.js:125` 与 `service.js:1552` 两处 timeout **去 unref**（有界计时器，settle 全路径 clearTimeout，不延迟正常退出；且修复生产语义：Host 空闲时 pending CDP 调用此前会被静默吞掉）。commit `7bfd2ac`。

### B 族（17）`HELPER_LAUNCH_TIMEOUT: Timed out waiting for a valid helper ready record`
- 用例：sandbox-launch 8 + runtime-regression 5 + security-boundary 3 + network-proxy 1。
- **复现**：10 核机跑不出来（单发/4×Chrome 并发均 ~1-2s）→ `taskpolicy -b -l 5`（macOS background QoS 节流）+ `--test-concurrency=4` → **19s/35s 同款超时本机复现**；且 CI 时间线自证冷热交替：15:38:31-15:39:08 首波全灭（8.2s 超时 = launchTimeoutMs 8000），15:39:17 后同码 250ms 过。
- 机制：每测每次 `open` 一个**唯一 CFBundleIdentifier 的 launcher.app** → LaunchServices 冷注册/lsd 首启在新鲜 4 核 runner 上 >8s；固定 8s 预算是作者机热缓存值。
- **判定：加预算，不 skip**——preflight 暖启动（60s 宽容）实测一次，依赖用例预算 = max(CI×6, 4×实测)；真不能跑才 skip 且打印原因。commit `90e36ca`/`e9407b3`。

### C 族（5）`CDP command timed out`（真 Chrome）
- 用例：network-proxy 171/172、runtime-regression 181/182、webtransport-quic 284（21.7-24.9s，`cdp-pipe.js:123`）。
- 机制：同 B——真 Chrome（CI 自带 /Applications/Google Chrome.app）首包 `Browser.getVersion` 在冷 session+饥饿下 >10s（`cdpTimeoutMs` 默认 10_000）。QUIC 另叠 python3 venv+pypi 前置。
- **判定：预算+诚实 skip 双轨**——`createRealChromiumGate` 一次冷启动实测缩放四组超时；**只有环境能力缺失**（无浏览器/无 open/无 python）才 skip 并打印原因；能力在而两次冷启动失败 → **响亮 fail**（不许假绿）。commit `e9407b3`/`0de846f`。
- 另修 QUIC 在 Node 20 的独立根因：`X509Certificate.validToDate` 是 **Node 22+ 才有的 Date getter**（本机实测 node20 `undefined`→断言恒假），改 `new Date(x509.validTo)`（15.6+ 字符串字段）——node20 host 由 294/295 → 305/305。

### D 族（3）`CLEANUP_INCOMPLETE` ×2 + helper SIGKILL reap 超时 ×1 —— **真根因不在设计，在正则**
- CI details 铁证：`{helperStopped:false, chromiumStopped:false, helperAlive:true, chromiumAlive:true}` @250ms（远小于 grace 1200ms）→ terminate 阶段**根本没发信号**。
- 根因：`processInfo` 解析 `/bin/ps` 输出用 `/^\s*(\d+)\s+(.*)$/`——**JS 的 `$` 不吞行尾 `\n`**（无 `m` flag 时要求串尾），而 ps 每行必以 `\n` 结尾。实测：`'  4242 /Applications/… --headless=new\n'.match(/^\s*(\d+)\s+(.*)$/)` → **null**。即 **ps 真能跑的机器上 processInfo 恒 undefined → terminate 拒发信号 → 终闸裸 pid 判"仍活着"→ CLEANUP_INCOMPLETE**。作者机 295 绿**纯属沙箱把 /bin/ps spawn 拦成 EPERM** 落入 unverifiable→照发信号→测试碰巧全绿。我的复现脚本第一版被同一 EPERM 误导（外族 sleep 被当真 helper 杀掉），逼出注入式探针才把三分支钉死。
- 修复（产品码，非 skip）：① psResult 取首物理行 + 行内锚定（`ceac69f`/`dcc169e`）；② `createProcessInfo` 工厂：**瞬态失败（EAGAIN/超时）重试 3 次**，**EPERM 终局**，持久失败→undefined→保留现场（fail-closed 不变）；③ 终闸身份感知 `residentIsOurs`/`processGroupHasOurs`：pid 活着≠"我的"，**确属外族（pid 回收）才放行**，验不了照旧保留；④ 7 根 F2P 回归钉死三分支，**不依赖 /bin/ps 权限**（Node 20/22/24 ×3 次确定性全绿）。
- 前执行者口头遗产"清理不彻底→保留现场是 fail-closed 设计"——**对设计半句，对结果全错**：闸门语义保留了，但它此前在 CI 上从未基于真身份工作过。

### E 族（1）ubuntu `fixture codesign failed: undefined`
- 根因：`/usr/bin/codesign` 是 macOS-only；Linux 上 spawnSync ENOENT → status null → `fixture codesign failed: undefined`。
- 修复：`cua-fixture-identity` 平台闸（非 darwin 打印 skip 原因）+ 错误文案带真实 spawn error。commit `35228d9`。

### F（隐藏第 6 族）reveal.e2e natural-exit code=2 —— 无显示会话
- 复现：本机（屏幕锁/无 window server）`Browser.close` 后 Chromium **10.4s 自终止 exit 2**，stderr 签名 `CVDisplayLinkCreateWithCGDisplay failed. CVReturn: -6670` + `SetApplicationIsDaemon … paramErr (-50)` + `Teardown watchdog expired`；CI macos runner 有 GUI 会话（run 48992440469 reveal=ok 42 绿）。
- **判定：环境缺失 → 诚实 skip**，且**只认这个签名组合**：`exit.code!==0 ∧ CVReturn-6670 ∧ (paramErr|Teardown watchdog)` 才 skip；任何其它非零码仍 RED；预算 10s→25s 防 OS teardown 下限冒烟。commit `be00b78`。ubuntu 腿（无 Chrome/无 GUI）：reveal 走既有 BROWSER_UNAVAILABLE skip 路径。

## 三、P0 三条逐项

### P0-1 README firewallMode 两处对齐 `required` ✅（commit `b8bf794`）
- 证据命令：`grep -n firewallMode README.md` → L25/L63/L74 三处均 `required`；对照代码真值 `packages/agent-browser/packages/host/index.js:30 .default('required')` + `cordis.patch.yml:17 firewallMode: required`（grep 亲验）。新增两向说明：无 root→`config: firewallMode: best-effort`（保留全部非内核层、报 `UNVER`）；root 档安装指向**真实存在**的 `packages/agent-browser/scripts/install-firewall.sh` 与 `docs/firewall-install.md`（audit #7 的"引用不存在"教训已核：两者 git ls-files 均在）。L25 "optional"→"on by default"。测试计数同步 461/305/606（`AUDIT-EVIDENCE/ci-sim-present-test.log`）。

### P0-2 CI 三改 ✅（commits `89f1d42`/`ceac69f`/`17bdafb`）
1. `npx playwright@1.57.0 install --with-deps chromium`（apt 名漂移 libasound2→t64 时 warn+回退无 deps 版——原始 CI 日志亲见该失败模式）；`PLAYWRIGHT_BROWSERS_PATH=${{ github.workspace }}/.pw-browsers` 让 discoverChromium 两 OS 同一根；删除 `DSH_AGENT_BROWSER_CHROMIUM: ""`。
2. 清理族：见 §二D——**修闸不假绿**；环境缺失才 skip 且逐根打印原因（`test/helpers/environment.mjs` 单一真值源）。
3. 占位包 `deepseek-harness@0.0.1` 移出 CI（npm 实测：真实 `@deepseek-ai/*` 由 lockfile 从 npmjs 解析，占位包与本仓 peer 解析无关）；README Development 如实声明 peer 真实性="需已装 DSH 的宿主"。
4. 矩阵 [20,22]→[22,24]：host `engines >=24.9.0`（= 真实 DSH 0.2.2-rc.5 的 engines，亲验 ${DSH_CHECKOUT}/package.json（本机 DSH checkout 根，发布形态以占位符表示）），20 腿是低于自身声明的虚构配置（audit #10 半中项）。
5. 附带：每套件独立步骤化（原 `&&` 链一败全盲——ubuntu 的 agent-browser/bridge 从未跑过即此故）。

### P0-3 Quick Start ✅（commit `89f1d42`）
- 现状核过：`gh api repos/.../releases` = 0、tags = 0（我接手时亲查）。
- 改两步可用：① **From source（今日可用）**：clone → `npm install --ignore-scripts && npm run build` → `npm pack --workspace codex-for-dsh-agent-browser` → `dsh plugin --profile web add ./…tgz`；② **From Release（发布后启用）**：三 tgz + `shasum -a 256 -c SHA256SUMS.txt` 再 add。"npm-installed DSH"标题去掉（peer 真实现实见 P0-2③）。
- `docs/` 引用处置：layout 块改述 root `docs/`=README preview assets only + 各包 docs 指真路径。**风险注**：closeout 正把真截图 commit 进 `docs/assets/`（其写域，`4ea1907` 已落），若其忽略规则与 pack 组合有变，404 归因看 closeout 的图链行。

## 四、P1 四条逐项

### P1-4 helper 预编译件出 git ✅（commit `8b715d4`）
- `git update-index --force-remove` 三件（`Info.plist`/`SandboxChromiumHelper`/`CodeResources`）——**非删除**，盘上 183,840B Mach-O 完好，`git status=D`+`check-ignore=IGNORED` 双证；登记：commit message 写明三路径与动机。
- 复现链：`scripts/helper-app.mjs` 统一 build/check 的 helper 存在性——macOS 缺失即跑既有 `build.sh`（swiftc -O arm64-apple-macos13.0 + adhoc codesign + verify --strict），非 mac 返回 `{present:false, reason}` 不炸。
- **干净 clone 实证**：`ci-sim-present-build.log` 可见 `building SandboxChromiumHelper from source (build.sh)` → check `OK (helper built/present)`；`file`=Mach-O arm64、`codesign -dv`=adhoc。
- 打包不丢：per-dir `helper/.gitignore`=`build/` + `helper/.npmignore` 反向放行**仅** `build/SandboxChromiumHelper.app/**`（排除 .staging/quarantine）；`npm pack --dry-run` 亲验 app 三件入包（183.8kB 二进制在列）。根 `.gitignore` 未碰（closeout 域）。
- arm64-only 写明（helper/README.md：x86_64 需改 target 或 lipo universal，未发版承诺）。

### P1-5 client.js 三份合一 ✅（commit `8b715d4`）
- 实测真相：`files:["client.js"]` 是**无斜杠 glob**，任意层级 `client.js` 全命中 → 根投影 + `packages/client/client.js`（build 中间件）双 137.7kB 入 tgz。
- 改：锚定 `"/client.js"` + 中间件 per-package gitignore（`/client.js`）+ `git update-index --force-remove`（盘上留，e2e `../client.js` 读取由 pretest/CI build 步骤保证）。
- 证据：`npm pack --dry-run` client.js=**1 份**；`md5 9493bdf9…` 与 HEAD 投影仍字节一致（build 不变式）；client 套件绿。

### P1-6 版本统一 0.2.12 ✅（commits `b8bf794`/`f1142ce`）
- root 0.1.0→0.2.12（版本行单独 stage，**他人 `pretest` 行未裹挟**）；agent-browser 0.2.11→、computer-use 0.4.0→、browser-bridge 0.1.0→、**bridge-bundle 0.1.0→0.2.12**（README 安装件即它，首笔漏网后补）。
- README 三处引用同步（451/596→461/606；`0.2.8 runtime`→0.2.12）；badge `DSH ≥0.2.2` 保留（那是 host 下限非本包版本）。**风险注**：computer-use 0.4.0 历史线被折叠进 0.2.12 发布火车，其独立变更史需在 Release note 说明一行。

### P1-7 Release 前构建链自证 ✅（三 tgz + checksums + 复现链；**停在就绪，未发**）
干净 clone（HEAD=本收口点）实跑链：
```
git pull → npm install --ignore-scripts → npm run build（含 helper 源码自编译）
→ npm run check → npm test → npm pack ×3
```
产物与哈希（`shasum -a 256 -c SHA256SUMS.txt` 全 OK；原始 `AUDIT-EVIDENCE/RELEASE-SHA256SUMS.txt`）：
- `codex-for-dsh-agent-browser-0.2.12.tgz` **fb3d5c1c65b4a8853a43a4a518f64343c900fc3521cba231caf517c801c715f3**（412,321B）
- `dsh-codex-computer-use-0.2.12.tgz` **d11aabf9ac9f2e83c48be6d2111dc93dfd6ecb7f82047e7ddd43a768395edabe**（25,565B）
- `dsh-browser-bridge-bundle-0.2.12.tgz` **f2039e760df56132740a06e0efd380bf1d04a7dd8077756539b1b781fa027ea4**（37,631B）
- 双次独立 pack（A/B 目录）三件 sha256 **逐字节一致**（可复现构建自证）。
- 安装性抽验：解包 `node --check` 全入口通过；helper 在包内 **exec 位保留 + adhoc 签名 verify 通过**；`cordis.patch.yml` 含 `firewallMode: required`。
- 注：agent-browser tgz 含 build/check 脚本（files 白名单），与 closeout 的 Release 命令单若附 helper 资产需以**其 pack 现场哈希**为准（README 链 Release 前由 lead 对账一次）。
- `gh release create`（对外）停在就绪：命令单归 closeout 线（其写域），推送+发布由 lead 验后亲手执行。

## 五、剩余风险与未覆盖项（如实）

1. **CI 双形态 = 本地等价模拟**，真 runner 未跑（禁 push）：ubuntu 腿以 `DSH_AB_FORCE_*` 开关 + codesign 平台闸 + sandbox/lib-absence 分类逼近；push 后首跑如出**我未分类的新签名**，按 §二 方法补类（不预设全对）。
2. **B/C 族预算修复依赖"失败=饥饿"假设**：真 CI 上若 60s preflight 仍失败（极端冷 LaunchServices），行为是**响亮红**（已定策略），届时需产品侧 default 提升（10s→15s ready）——未在本轮动产品默认，属 lead 决策。
3. **reveal 的 GUI 签名判定**基于本机实测 stderr；若 Chrome 版本改变签名文案（如 -6670 变体），skip 会退化为 RED——保守失败方向正确，可接受。
4. D 族 `groupHasMatchingMember`（leader-gone-组活）在 ps 不可用时 fail-closed 保留——该分支在沙箱机不可确定性测（已注入探针覆盖决策，真 ps 行为靠 CI 兜）。
5. 他人两笔未提交改动（pretest、tabsListRequest）原样留在工作树待裁决，**未带入本线任何 commit**。
6. audit #7 的根 `docs/`：pack 里 `files` 含 `docs`——closeout 落 `4ea1907` 截图 commit 后，README 图链 404 是否清零归其验收。
7. Node 22 在 CI 矩阵保留但**低于 host engines 24.9**——npm 默认 engine-strict=false 仅告警；若未来 CI 开 strict，删 22 腿即可（22 腿的价值=证明 timer 修复跨版本，已由本地 20/22/24 三绿替代覆盖）。
8. `/tmp/ci-sim-$`、`/tmp/repro-a.mjs`、`/tmp/rel-*` 为本轮临时物（git 树外、零入库、可再生）；按禁删红线**原地留存**，lead 验后可投垃圾桶统一处置。

## 六、commit 序列（origin/main..HEAD，本线 14 笔 + audit-closeout 3 笔 = 17，全部本地未 push）

```
dcc169e fix(agent-browser): repair the ps identity probe that never worked on CI      ← D 族根因
ceac69f ci+test: tolerate renamed OS packages on ubuntu-26, classify sandbox/lib absence
17bdafb test(agent-browser): CI-leg simulation switches to exercise the absent branches
f1142ce fix(browser-bridge): align the installable bundle version to 0.2.12
8b715d4 fix(agent-browser): reproducible helper build + de-duplicate client projection  ← P1-4/P1-5
b8bf794 fix(docs): correct firewallMode default to `required` and unify version 0.2.12  ← P0-1/P1-6
89f1d42 ci: run real-browser E2E, drop fake peer provider, align Node matrix           ← P0-2/P0-3
be00b78 test(agent-browser): skip reveal E2E when headless Chromium has no display session
0de846f test(agent-browser): gates skip only on absent capability, never on a stalled launch
35228d9 test(computer-use): skip macOS-only CUA fixture identity test on Linux CI       ← E 族
e9407b3 test(agent-browser): preflight + measured budgets for the real-Chromium suites  ← B/C 族
90e36ca fix(agent-browser): make cleanup final gate identity-aware …                    ← D 族（第一层）
7bfd2ac fix(agent-browser): keep pending CDP/nav timers ref'd … Node 20/22               ← A 族
f0d0d8e docs: test counts 599->606 after the ps-probe regressions land
```
（中间 `94bef95`/`4ea1907`/`6289849` 为 audit-closeout 线，无冲突。）

## 七、证据索引（staging/AUDIT-EVIDENCE/）

| 文件 | 内容 |
|---|---|
| `ci-sim-present-{build,check,test}.log` | 干净 clone 全链在场形态原始输出 |
| `ci-sim-absent-test.log` | 缺席形态 606 全链原始输出（45 skip 含原因行） |
| `ci-sim-npm-install.log` | 真实 @deepseek-ai/* peer 解析（无占位包） |
| `host-suite-node{20,22,24}.log` | host 套件三 Node 版本 305/305 原始输出 |
| `RELEASE-SHA256SUMS.txt` | 三 tgz SHA256（双次 pack 一致） |
| `repro-cleanup-pid.mjs` | D 族最初复现脚本（ps EPERM 沙箱下保留作方法记录；最终由 F2P 注入探针接管确定性） |
