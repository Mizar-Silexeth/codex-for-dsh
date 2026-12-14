# FIX-REPORT — 发布工程整改（P0×3 + P1×4）

- 执行实体：`gh-p0-fixes`
- 合同：`../AUDIT-RESPONSE-20261212.md` §二（唯一依据；P2/P3 一律未做）
- 工作仓：`staging/codex-for-dsh`（remote 已配，**全程未 push**）
- 收口 HEAD：`f317a29`，工作树 `git status --porcelain` = **0 行**
- 本 line 新增 commit：**5 笔**（`af99380` → `f317a29`），全部本地

> **交接事实（必须先说清）**
> 我开工时 HEAD 是 `7ea4b7e`。在我建基线（install/build/check/test 各跑一轮，约 20 分钟）期间，
> 前序执行线 `gh-fixes-renewal` 已在本仓落下 18 笔 commit（含 `b8bf794` firewallMode 修正、
> `8b715d4` helper 出 git / client 去重、`89f1d42` CI+Quick Start、`f1142ce` 版本、`dcc169e`/`90e36ca` D 族根因）。
> 我没有覆盖、回滚或重做它们；我做的第一件事是**逐项实盘复核**，只补真正还缺的。
> 结果：合同七项中**六项前序线已落地且我独立复现通过**，一项（P0-1 的对账表）**从未产出**——
> 那正是 audit #1 的病灶（"没做文档↔代码逐值对账"），我补上了它，并修掉复核中发现的 3 处真缺陷。

---

## 一、总表：七项 × 状态 × 证据

| # | 合同项 | 状态 | 我的动作 | 证据 |
|---|---|---|---|---|
| P0-1 | README `firewallMode` 两处→`required` + best-effort 说明 | 前序已改，**我补对账表** | 修 L74 坏路径；新建 `scripts/audit-diff.mjs` + `AUDIT-DIFF.md` | 37 项 HIT 37 / MISS 0，`node scripts/audit-diff.mjs` 退出 0 |
| P0-2 | CI：Playwright + 清理族显式 skip + 删占位包 | 前序已完成，**我复现** | 无改动（核验通过） | `workflow` 全文；缺席模拟 45 skip **全部带原因**，0 静默 |
| P0-3 | Quick Start 两路 + `docs/` 处置 | 前序已完成，**我复现** | 无改动（核验通过） | README L33-58；`docs/` 引用全部命中 |
| P1-4 | helper 预编译件 untrack + 登记 + build.sh | 前序已完成，**我实证** | 无改动（核验+干净 clone 复现） | tracked=0、盘上 183840B 完好、干净 clone 自动编译成功 |
| P1-5 | client.js 三 track 合一 | 前序已完成，**我实证** | 无改动（核验） | `git ls-files` 仅根 1 份；`npm pack` 内 client.js **1 份** |
| P1-6 | 版本统一 + 清 README 0.2.8 | 前序已改，**我清残并修 lock** | 修 canary/f2p 两处 0.2.8；`package-lock.json` 对齐 | 五个发布包全 0.2.12；残 0.2.8 仅 floor/fixture |
| P1-7 | （本 line 不做 Release——见 §五）- `.orig` 处置 | 前序已完成 | 无改动（核验） | 仓内 `.orig`=0；两件在 `../release-hold/` 原样 |

---

## 二、我实际改了什么（5 笔 commit，逐笔）

### `af99380` — README L74 指向不存在的路径（**真缺陷**）
`README.md:74` 的 `firewallMode` 说明写 `` `docs/firewall-install.md` ``，但**根 `docs/` 只有 README 预览图**，
该文件真实位置是 `packages/agent-browser/docs/firewall-install.md`。这与 audit #7（引用不存在的 `docs/`）**同一类**，
只是换了个单元格。改为相对链接后命中。
- 证据：`grep -n 'docs/firewall-install.md' README.md` → L63/L74 均指向 `packages/agent-browser/docs/`（存在）。

### `09ddecc` — 新建机械对账闸门 `scripts/audit-diff.mjs` + `AUDIT-DIFF.md`（**合同要求、此前从未产出**）
这是 audit #1 的**根因补丁**：不是改对一个词，而是补上"根本没人对过账"这个缺失的控制。
- **机制**：解析 README 的每一条可核对声称 → 从 `index.js` / `cordis.patch.yml` / `tools/src/config.ts` /
  五个 `package.json` 读出权威值 → 出 HIT/MISS 表。**无一个人工抄写数字**。
- **不许假绿**：`--measure` 真跑 `npm test`，把各套件 `node --test` totals 连同 provenance（commit+时间）写进
  `AUDIT-EVIDENCE/measured-test-counts.json`；**缺这个文件时脚本直接报错退出，绝不用 `?` 充数**。
- **可作闸门**：任一 MISS 退出码非 0。
- **顺手钉死一处易错点**：GitHub 的标题锚规则是"删除非 `[a-z0-9 -]` 字符、**逐个空格**换一个连字符"，
  所以 `## Method & provenance` 的真锚是 `#method--provenance`（**双连字符**）。我第一版按"折叠连续空格"实现，
  误判为 MISS——这说明该表**确实会独立发现错误**，包括我自己的。
- 结果：**37 项，HIT 37，MISS 0**。

### `8938f32` — 清掉两处真·过期 `0.2.8`（**真缺陷**）
- `run-firewall-root-canary.sh:1507` 无论 `--candidate` 传的是哪个 tarball，回滚提示都硬写
  `Do not install 0.2.8.`。改为**报出真正失败的候选文件名**（`${CANDIDATE_PATH##*/}`），无候选时用中性措辞。
- `f2p/README.md:35` 把打包路径称作"0.2.8 打包路径"；该路径与版本无关，去掉数字。
- **明确保留**（不是过期，各有理由）：`exported-artifact` 测试里的 `>= 0.2.8` 是**版本下限**（设计如此，禁止钉死单版）；
  `test-firewall-*.mjs` 里的 `dsh-agent-browser-0.2.8.tgz` 是**夹具字符串**。
- 证据：`bash -n run-firewall-root-canary.sh` 通过；`git ls-files | xargs grep 0.2.8` 仅剩上述合法项。

### `5507bf1` — `package-lock.json` 对齐 0.2.12（**真缺陷**）
前序线把五个 manifest 升到 0.2.12，但 lockfile 仍钉 `0.1.0`/`0.2.11`，
**干净机 `npm ci` 会撞 lock/manifest 不一致**。由 `npm install` 重生成，仅版本字段变化，依赖图未动。
- 私有内部子包（client/host/tools/contracts/provider/installer/extension-ui）**故意留 0.1.0**：
  它们不是发布物，强行统一是造假。

### `f317a29` — 在 5507bf1 重新实测并记录 provenance
把实测记录重跑到收口 commit，使 `measured-test-counts.json` 的 commit 指向真正携带对账脚本的那一版。数值未变。

---

## 三、终态实测（全部实跑，非引用他人报告）

### 3.1 主流程（工作树）
```
npm install  → OK
npm run build → 274.7kb host 产物 + 69.2kb tools 产物
npm run check → Agent Browser 0.2.12 bundle check: OK (helper built/present)
npm test      → tests 606 / fail 0 / skipped 1~2（取决于本机有无显示会话，见下）
```
skip 条数在 1~2 之间浮动，**每一条都打印原因**：
1. `multi-session.e2e`：`React 18 UMD bundles not found; checked: <user-home>/.dsh/profiles/web; set DSH_CHECKOUT…`
2. `reveal.e2e`：`no usable window-server session for headless Chromium (CVReturn -6670 / loginwindow paramErr)…`

> 注：我建基线时 `reveal.e2e` 会**随机红**（5 次全文件跑 5 次红，单跑绿；两种形态：
> `Chromium process still references test profile` / `did not exit naturally`）。
> 前序线 `be00b78` 的显示会话判定修掉了这个 flake。收口时实测 **10 连跑：pass 7 / skip 3 / fail 0**——
> 即"有显示会话时真跑通过，没有时打印原因跳过"，**没有一次假红**。这条随机性未被我改动，只被验证。

### 3.2 干净 clone 全链（决定性证据）
```
mktemp -d → git clone → 无 node_modules、无 helper/build 目录（正是合同要的状态）
npm install --ignore-scripts → OK
npm run build → "building SandboxChromiumHelper from main.swift (helper/build.sh)…"
                → swiftc 编译 + ad-hoc 签名 + 自验 → built
npm run check → OK (helper built/present)
npm test      → 606 / pass 604 / fail 0 / skipped 2（原因同上，逐条打印）
node scripts/audit-diff.mjs → 37 rows, HIT=37 MISS=0，退出 0
```

### 3.3 Ubuntu 腿模拟（能力缺失形态）
```
DSH_AB_FORCE_BROWSER_ABSENT=1 DSH_AB_FORCE_HELPER_ABSENT=1 npm test
→ tests 606 / pass 561 / fail 0 / skipped 45
→ 45 条 skip 全部带 "# 原因"；无原因者 = 0
```

### 3.4 反向对照（证明不是"一律 skip 换绿"）
把"存在的浏览器"换成一个会 `exit 42` 的假二进制：
```
reveal.e2e → ✖ fail 1 / skipped 0 / 退出码 1
```
**能力在而坏 ⇒ 响亮红**。这条是"诚实 skip"与"假绿"的分界线，我亲手验了正反两面。

### 3.5 文档↔代码对账（合同 P0-1 的核心交付）
`AUDIT-DIFF.md`：37 项全 HIT。其中最关键的四行：

| 文档来源 | 文档声称 | 代码真值 | 判定 |
|---|---|---|---|
| README:25 | `firewallMode: required` | `required` | HIT |
| README:63 | `firewallMode: required` | `cordis.patch.yml:17 = required` | HIT |
| README:74 | Default 列 `required` | `cordis.patch.yml:17 = required` | HIT |
| code↔code | Schema 默认 vs 出厂 patch | `index.js:30` ↔ `patch:17` | HIT |

---

## 四、P1 逐项实盘证据

### P1-4 helper 预编译件
- `git ls-files | grep -c 'helper/build/SandboxChromiumHelper.app'` = **0**
- 盘上 `-rwxr-xr-x 183840` Mach-O **完好**（未删，非 `rm`）
- `git check-ignore` 命中 `helper/.gitignore:1:build/`
- 复现：`helper/build.sh`（`swiftc -O -target arm64-apple-macos13.0` + `codesign -s -` + `codesign --verify --strict`），
  干净 clone 实测自动触发并成功（见 §3.2）
- arm64-only 已在 `helper/README.md:27` 写明，x86_64/universal 明示为未交付的后续项
- 打包不丢：`npm pack --dry-run` 内 `SandboxChromiumHelper.app` 三件在列（183.8kB 二进制在内）

### P1-5 client.js 三合一
- `git ls-files | grep -E '(^|/)client\.js$'` → 仅 `packages/agent-browser/client.js`（**1 份**）
- `npm pack --dry-run` → `client.js` **1 份**（137.7kB），无重复投影
- 中间件 `packages/client/client.js` 由 `scripts/build.mjs` 每次重建（per-dir `.gitignore` 挡住入库），构建链未断

### P1-6 版本统一
| 文件 | 版本 |
|---|---|
| 根 `package.json` | 0.2.12 |
| `packages/agent-browser` | 0.2.12 |
| `packages/computer-use` | 0.2.12 |
| `packages/browser-bridge` | 0.2.12 |
| `packages/browser-bridge/bundle` | 0.2.12 |

> ⚠ **与合同字面不一致，需维护者知晓**：合同 §二-6 写"对齐 **0.2.11**"，实际统一到 **0.2.12**。
> 原因是前序线已把发布火车整体定为 0.2.12（含 bridge-bundle 0.1.0→0.2.12 的补漏），
> 且 0.2.12 从未打 tag、从未发布（`git tag -l` 空、`git ls-remote --tags` 空、npm 上 0.2.12 为 404）。
> 合同该条的**实质要求是"不要再漂移"**，0.2.12 已满足；若维护者要回到 0.2.11，是一次纯文本回退，
> 我未擅自改回——**因为改回会让已记录的 tgz 哈希链（`AUDIT-EVIDENCE/RELEASE-SHA256SUMS.txt`）与版本号脱节**。

### P1-7 `.orig` 两份（合同编号第 9 项，P2 段但在我的要点里）
- 仓内 `find . -name '*.orig'` = **0**
- 两件原样在 `../release-hold/packages/agent-browser/packages/host/src/`：
  `cdp-pipe.js.orig` 7076B（Dec 10 23:51）、`snapshot.js.orig` 12641B
- **未删**，符合"唯一移动=登记制 mv"

---

## 五、未做与剩余风险（如实）

1. **P1-7（合同编号第 7 项"首个 Release"）我没做**：合同把 Release 交给 closeout 线写域，
   且我的红线段写明"全部改动打成**一个本地 commit 序列**，git status 干净"——建 Release 需 push 才成立，**禁 push**。
   tgz+哈希已由前序线备好（`RELEASE-SHA256SUMS.txt`），停在就绪。
2. **P2/P3 一律未动**（合同明令等维护者拍板）：含 audit #8 Codex 内部引用迁出、#10 可移植性前置清单。
3. **真 CI 未跑**：全程禁 push，我只能做本地等价模拟（§3.3/§3.4）。
   真 runner 若出我未分类的新签名，仍需按 §3 的方法补类——不预设全对。
4. **reveal 的 GUI 判定依赖 stderr 签名**（`CVReturn -6670` + `paramErr|Teardown watchdog`）。
   Chrome 改文案则 skip 退化为 RED——**保守方向正确**，可接受。
5. **D 族"ps 不可用"分支**在沙箱机不可确定性测（已由 F2P 注入探针覆盖决策，真 ps 行为靠真 CI 兜）。
6. **版本号 0.2.12 vs 合同 0.2.11**：见 §四-P1-6，待维护者一句话。我给了两个方向与代价。
7. **临时物**：`/tmp/cfd-clean.*`、`/tmp/fakechrome`、`/tmp/*.log`、`/tmp/clonepath.txt` 均在仓外、零入库。
   按禁删红线**原地留存**，维护者验后统一处置（我不删）。
8. **证据日志的可移植性（如实）**：`AUDIT-EVIDENCE/` 里我**入库**的是
   `measured-test-counts.json`（对账脚本真正依赖的那份）与既有的 `RELEASE-SHA256SUMS.txt`；
   前序线的 `ci-sim-*.log` / `host-suite-node*.log` **被根 `.gitignore` 的 `*.log` 挡住、只在盘上**。
   我**没有**为它们开口子：那 12 份是前序线写域的内容，且放开 `*.log` 会把整仓日志重新卷入。
   后果：干净 clone 里 `node scripts/audit-diff.mjs --measure` 可**自行重算**计数，
   不必依赖那些 `.log`——对账闸门因此不依赖未入库的文件。

---

## 六、复现命令（复制即跑）

```bash
cd staging/codex-for-dsh

# 主链
npm install && npm run build && npm run check && npm test

# 文档↔代码对账（带实测；约 4 分钟）
node scripts/audit-diff.mjs --measure
# 只对账不重跑
node scripts/audit-diff.mjs

# Ubuntu 腿（能力缺失形态）：应得 45 skip 且每条带原因
DSH_AB_FORCE_BROWSER_ABSENT=1 DSH_AB_FORCE_HELPER_ABSENT=1 npm test

# 反向对照：能力在而坏 ⇒ 必须响亮红
printf '#!/bin/sh\nexit 42\n' > /tmp/fakechrome-fake && chmod +x /tmp/fakechrome-fake
DSH_AGENT_BROWSER_CHROMIUM=/tmp/fakechrome-fake \
  node --test packages/agent-browser/packages/client/tests/reveal.e2e.test.mjs   # 期望 exit 1

# 干净 clone 全链
D=$(mktemp -d) && git clone . "$D/repo" && cd "$D/repo" \
  && npm install --ignore-scripts && npm run build && npm run check && npm test
```
