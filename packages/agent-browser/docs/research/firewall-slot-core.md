# Firewall slot core

日期：2026-12-09  
状态：Task 1 实现完成，真实 root/PF canary 仍待 Task 3/5  
写范围：`packages/host/src/firewall-slots.js`、`packages/host/test/firewall-slots.test.mjs`、本文件

## 1. 解决的边界

本模块只负责 Host 侧的三件事：

1. 读取并严格验证 root 安装器产生的 firewall manifest；
2. 在进程内原子分配/释放预安装 slot，并在分配前后验证 helper 与 launcher 的文件身份；
3. 从 slot 生成确定的 pf anchor 规则文本。

它不加载 PF、不创建 group、不启动 Chromium、不执行 root 命令，也不声称规则已经在 kernel 中生效。真实 enforcement 仍依赖 Task 2 的 setgid launcher/gidcheck、Task 3 的 anchor 安装、Task 4 的固定端口代理和 Task 5 的 root canary。

## 2. Manifest 合同

顶层字段严格固定为：

```text
version, anchor, fwctl, gidcheck, allowlist, slots
```

slot 字段严格固定为：

```text
id, group, gid, proxyPort, launcher, launcherSha256
```

校验规则：

- `version === 1`；
- `anchor === "com.apple/dsh-agent-browser"`；
- `fwctl`、`gidcheck`、`allowlist` 必须等于架构规定的精确绝对路径；
- 每个 launcher 必须等于 `/usr/local/libexec/dsh-agent-browser/slots/<id>/chromium-launcher`；
- `id`、`group`、`gid`、`proxyPort`、`launcher` 全部唯一；
- slot gid 为 `[1, 4294967294]` 整数，且不得等于调用方提供的 Host real/effective/saved gid；
- proxy port 为 `[1024, 65535]` 整数；
- launcher sha256 必须为 64 位十六进制；
- 拒绝未知顶层和 slot 字段，避免 manifest 演变成第二套安装账本。

`loadFirewallManifest(path, { fs } = {})` 只接受固定路径 `/usr/local/libexec/dsh-agent-browser/manifest.json`，并验证 regular file、非 symlink、uid=0、mode=0644、realpath 精确，然后读取、解析 JSON、做结构校验和深冻结。Host gid 冲突由 `validateFirewallManifest(manifest, hostGids)` 或 allocator 构造时校验。`hostGids` 生产签名使用 `Set<number>`，同时兼容数组和 `{ real, effective, saved }` 对象，便于测试和未来接入 saved gid。测试通过注入 `fs` 模拟 root 文件，不需要真实 root。

## 3. 文件身份验证

`FirewallSlotAllocator` 的生产构造签名与 Host 集成一致：

```js
new FirewallSlotAllocator(manifest, { hostGids: new Set([process.getgid(), process.getegid()]) })
```

测试可注入 `fs` 和 `execFile`：

```js
new FirewallSlotAllocator(manifest, { hostGids, fs, execFile })
```

构造器先 `structuredClone` 成普通数据，再验证并冻结同一个 clone，避免 accessor 在“验证后、保存前”改变 gid/port。`renderPfRules` 同样先一次性解构 slot，再只验证和插值局部常量，避免 getter 注入额外规则。`verifySlot` 只用调用方对象完成一次性身份比对，随后所有文件/目录/hash 校验都改用内部冻结的 validated slot，避免 accessor 在比对后重定向 launcher。

`verifySlot(slot)` 每次重新执行，不使用“曾经验证过”的缓存：

- `fwctl`、`gidcheck`：regular file、uid=0、mode=0755；
- `allowlist`：regular file、uid=0、mode=0644；
- 安装根目录、`slots/`、当前 slot 目录：真实目录、uid=0、realpath 精确、mode 无 group/world 写位；
- launcher：regular file、uid=0、gid=slot.gid、mode=02755；
- 所有路径不得是 symlink，`realpath` 必须回到验证时的精确路径；
- launcher sha256 必须与 manifest 一致；
- 默认用 Node `crypto` 在 Host 内计算哈希；注入 `execFile` 时可用 `/usr/bin/shasum -a 256`，输出无法解析时明确失败。

验证失败统一抛 `HostError(code=FIREWALL_UNAVAILABLE)`，不静默降级。

`async verifyInstallation()` 无参数，成功返回 `true`，用于 Host 执行 `gidcheck --self` 前的安装身份闸门：验证 firewall root、`slots/` 目录链，以及 `fwctl`、`gidcheck`、`allowlist` 的 regular file、uid、mode 和 realpath。`verifySlot` 内部复用该检查，再验证当前 slot 目录和 launcher。

## 4. Allocator 状态机

内部状态由以下 Map/Set 组成：

- `_owners: slotId -> sessionId`：slot 预约/占用；
- `_allocations: sessionId -> slotId`：已完成验证的分配；
- `_acquiring: sessionId -> Promise`：同一 Session 的 single-flight；
- `_releasing: Set<slotId>`：异步 file-lock release 进行中，禁止 duplicate acquire 返回即将失效的 handle；
- `_slotTokens` / `_handleTokens`：把返回的 slot object handle 绑定到当前 allocation token。

`acquire(sessionId)` 的顺序是：

1. 校验 sessionId；
2. 同一 Session 已在 acquire 时复用同一个进行中的 Promise，但返回冻结的 detached slot copy；
3. 已完成分配时重新 `verifySlot`，验证失败不伪造成功；
4. 同步预约第一个内存 free slot，再异步获取跨进程文件锁；文件锁被其他进程占用时跳过并尝试下一个；
5. 文件锁获取后验证 slot，并在提交 `_allocations` 前再次用 `gidcheck --gid` 证明 gid 清晰；成功写入 `_allocations`，失败释放文件锁与预约。

同步预约发生在第一个 `await` 之前，因此并发 Session 不会拿到同一个 slot。slot 耗尽时抛 `FIREWALL_UNAVAILABLE`。

`release(slotOrId)` 是异步方法，接受 slot object handle 或 id。object handle 绑定 allocation token：slot 被复用后，旧 handle 再释放返回 `false`，不会驱逐新 Session。未知/重复释放返回 `false`，成功返回 `true`。acquire 尚未完成时拒绝释放；首次 acquire 的 pending duplicate 和已完成分配的重复 acquire 在验证/等待完成后都会重新检查 owner/allocation/token，若期间已释放、复用或正在 release 则抛错。字符串 id 本身不携带所有权信息，只能由当前 owner 使用；生产 Host 路径始终传 object handle。

`snapshot()` 只返回 slot 的 `id/group/gid/proxyPort/sessionId/state` 和 `sessionId -> slotId`，不返回 launcher 路径、哈希、manifest、fs/exec 依赖或内部 Map。返回对象逐层冻结。

### 4.1 跨进程文件锁

多个 DSH Host/Node 进程不能只靠各自内存 Map 分配 slot。默认 lock backend 固定使用：

```text
~/Library/Application Support/dsh-agent-browser/firewall-locks/<slotId>.lock/
```

每个 lock 目录必须是由当前真实 uid 拥有、非 symlink、mode=0700 的真实目录；lock root 同样校验。`acquire` 用 `mkdir(lockPath)` 原子占槽，成功后写 `owner.json`：

```json
{
  "path": "<lockPath>",
  "pid": 1234,
  "sessionId": "session-a",
  "slotId": "ab-00",
  "time": 1770000000000,
  "token": "<uuid>"
}
```

- 另一个进程看到 `EEXIST` 且 PID 存活时，跳过该 slot，继续尝试下一个；
- stale reclaim 先原子 `mkdir(<slotId>.reclaim)` 获取单槽 guard，只有持 guard 的进程可以读取/删除旧 owner；第二个 reclaimer 看到 guard 已存在时 fail closed；
- guard cleanup 与 reclaim 通过根目录下 `.maintenance` 原子 mkdir guard 全局串行；正常 acquire 在创建 reclaim guard 前检查 maintenance；
- maintenance 的创建、stale 恢复和 cleanup 再由 `/usr/bin/shlock` 的 PID 锁文件 `.maintenance.shlock` 串行化；shlock 使用原子 link/PID 校验，进程崩溃后下一次调用自动回收 dead-PID 锁，避免 recovery ABA；
- `shlock` 对刚死亡的 PID 约有 1 秒宽限，立即重试可能先报 locked；PID 被无关 live 进程复用时会暂时视为有效，这是可用性风险而非互斥破坏；
- 空 `.maintenance` 用 `rmdir` 恢复；dead-owner `.maintenance` 用原子 rename 到唯一 tombstone，核对原 path/token 后删除；token 不一致则保留 tombstone 并 fail closed；
- reclaim guard 内同样写 `owner.json`（path/pid/sessionId/slotId/time/UUID token），用于识别崩溃残留；
- 只有 `owner.json` 的 path/slotId/token 元数据自洽、PID 确认不存在、且 `gidcheck --gid <gid> --json` 返回 `ok=true`、`expected_gid` 匹配、`processes=[]`、`unverifiable_pids=0` 时，才删除精确的 `owner.json` 并 `rmdir` 精确 lock 目录，然后重试一次；
- 所有 gidcheck 调用前先执行 `verifyInstallation()`；gidcheck 子进程限制 `timeout=10000ms`、`maxBuffer=1MiB`，超时/非法输出/非 clear verdict 均拒绝回收；
- `createFirewallLockBackend()` 的 `canReclaim` 是必填策略，不再默认放行；生产 allocator 注入真实 gidcheck 回调；
- owner 缺失、JSON 损坏、path/token 不一致、PID 无法判定时 fail closed，不递归删除、不清理其他 slot；
- reclaim guard 若在进程崩溃时残留，会持续拒绝该 slot 的 stale 回收；可停止所有 Host/Node 后运行下述精确清理命令，命令仍会通过 manifest.gidcheck 确认无同 gid 进程；
- `release` 重新验证 root/lock 目录身份，读取并二次确认 owner token 后才删除；token 不匹配返回 `false`；
- allocator 的 object handle token 与文件 lock token 是同一个 UUID；字符串 id 重载只能由当前 owner 使用；
- 测试可注入 `{ lockBackend }` fake backend；生产默认开启文件锁。

崩溃残留 guard 的精确清理命令（先停止所有 DSH Host/Node，且在仓库根目录执行）：

```bash
node --input-type=module -e "import { loadFirewallManifest, cleanupStaleFirewallReclaimGuards } from './packages/host/src/firewall-slots.js'; const manifest = await loadFirewallManifest('/usr/local/libexec/dsh-agent-browser/manifest.json'); console.log(JSON.stringify(await cleanupStaleFirewallReclaimGuards({ manifest })))"
```

该命令只处理 `*.reclaim` guard：regular directory、当前 uid、0700、owner.json 元数据自洽、PID 死亡、gidcheck clear 五条同时满足才删除；live guard、损坏 owner 或 gid 仍有进程时保留并 fail closed。

文件锁测试覆盖 owner.json 字段/mode、跨进程 live owner 排斥、stale PID 回收、损坏/路径不一致 owner 拒绝回收、root/lock 目录 symlink 与可写位拒绝。真实多 Host 进程竞争仍应在集成 canary 中观察，单元测试不能替代。

## 5. PF 规则生成器

现有 `EgressProxy` 只监听 `127.0.0.1`，所以只 allow IPv4 loopback TCP；IPv6 loopback 不放行，避免扩大授权面。每个 slot 固定输出五行：

```pf
pass out quick on lo0 inet proto tcp from any to 127.0.0.1 port <proxyPort> group <gid> keep state
block out quick inet proto { tcp, udp } from any to any group <gid>
block out quick inet6 proto { tcp, udp } from any to any group <gid>
block in quick inet proto { tcp, udp } from any to any group <gid>
block in quick inet6 proto { tcp, udp } from any to any group <gid>
```

性质：

- 每条规则都带数值 `group <gid>`；
- `pass ... quick` 在第一行，先于所有 block；
- block 显式覆盖 `inet`/`inet6`、`out`/`in`、TCP/UDP；
- 不使用动态 table；
- 不生成 `pfctl` 命令，不触碰主规则。

测试包含反向样本：从渲染结果移除任意一条规则的 `group` 后，测试合同函数必须拒绝该文本。

## 6. 安全判断与不能证明的部分

PF 的 `group` 匹配的是 socket 创建时的 effective gid，不是进程名、路径或 supplementary group。setgid launcher 后续是否能让 Chromium 全进程树保持该 gid，必须由 Task 2/5 证明，本模块不能证明。

同样，本模块不能证明：

- PF anchor 已被主规则引用并按预期顺序评估；
- `set skip on lo0`、其他 anchor、Application Firewall、Little Snitch、Clash TUN/Network Extension 的实际交互；
- 已有 PF state 是否会让新 block 规则延迟生效；
- 端口在真实安装时未被占用；
- root 安装器写出的 manifest/helper/launcher 在 Host 验证后没有被再次替换；
- 当前 Node Host 只能直接取得 real/effective gid；saved gid 校验能力已实现，但生产调用若未提供 saved gid，该项仍为 `UNVER`；
- 真实 Chromium 是否在 launcher 锁定 gid 后自行调用 `setgid/setegid`；
- 多个真实 Host/Node 进程同时 acquire/release 时的文件锁竞争与崩溃恢复（单元测试只验证 backend 语义）；
- Host PID 死亡不等于 Chromium 进程树已退出；当前用 stale reclaim 前和 allocation commit 前的 `gidcheck --gid` clear verdict 阻断复用，但 Task 5 canary 仍必须真实证明 Host 崩溃后的进程树与端口状态。

这些均为后续 canary 的 `UNVER` 项，不能由 68 个单元测试替代。

## 7. Prior-art 记录

按写范围约束，本文件承担 Task 1 的 prior-art 记录，没有修改共享的 `docs/research/prior-art.md`。

| 候选 | 来源 | 许可证/维护 | 可参考点 | 风险/否决理由 | 结论 |
|---|---|---|---|---|---|
| `asoshnin/openclaw-hardened-macos` | [仓库](https://github.com/asoshnin/openclaw-hardened-macos)、[pf rules](https://raw.githubusercontent.com/asoshnin/openclaw-hardened-macos/main/scripts/pf-anchor-openclaw.rules)、[deploy 脚本](https://raw.githubusercontent.com/asoshnin/openclaw-hardened-macos/main/scripts/deploy-openclaw.sh) | MIT；2026-03-03 pushed；0 star；Shell | `pass ... quick` 在 block 前、loopback 明确写接口/地址 | 脚本直接改并 reload 主 `pf.conf`；只约束入站 TCP 端口；没有 per-session gid、allocator、launcher 哈希验证；与本项目“绝不动主规则”冲突 | reimplement；只借鉴规则顺序思路，不复制代码 |
| `nishant25kr/OPD-slot-allocation-system` | [仓库](https://github.com/nishant25kr/OPD-slot-allocation-system) | 无 LICENSE；2026-01-30 pushed；0 star；JavaScript | 无 | 医院预约领域、无许可证、无进程/网络身份语义 | reject |
| `@aikidosec/firewall` | [npm](https://www.npmjs.com/package/@aikidosec/firewall) | AGPL-3.0-or-later；2026-12 活跃 | 无 | Node 应用层 RASP，不是 macOS PF/进程 gid；AGPL 不进入本项目 | reject |

补充：`web_search` 的 GitHub/npm 通道本次超时；随后直接用 GitHub Search API、仓库 tree/raw 文件和 npm Registry Search API 完成上述候选核对。没有找到同时覆盖 macOS PF `group`、setgid launcher 身份验证和 Session slot 分配的可依赖小型实现，因此选择 reimplement。

## 8. TDD 与验证证据

### RED

先创建 `packages/host/test/firewall-slots.test.mjs`，再运行：

```text
node --test test/firewall-slots.test.mjs
```

当时 `firewall-slots.js` 尚不存在，Node 报 `ERR_MODULE_NOT_FOUND`，exit 1；失败原因是功能未实现，不是夹具或语法错误。

父目录链校验也单独走了一次 RED→GREEN：先加 3 个测试，旧实现结果为 34 tests / 31 pass / 3 fail，失败均为 `Missing expected rejection`；实现目录校验后 34/34 通过。随后补 helper/allowlist owner/mode 回归测试，专属套件为 35/35。

独立审查又提出 6 个可复现问题；先补测试得到 40 tests / 34 pass / 6 fail，再修复 stale handle、duplicate-acquire 竞态、manifest/accessor TOCTOU、manifest 文件身份校验，达到 40/40。复审又发现首次 acquire 的 pending duplicate 路径和 `verifySlot` accessor 重读问题；补测试得到 42 tests / 40 pass / 2 fail，修复 pending 完成后的 allocation/owner/token 复核，并让 `verifySlot` 只使用内部 validated slot，达到 42/42。

跨进程文件锁先补 fake backend 测试，得到 45 tests / 41 pass / 4 fail，再实现 mkdir/owner.json/token/stale 回收，达到 45/45；随后补 root/lock 目录 symlink 与 mode 校验，得到 50 tests / 48 pass / 2 fail，实现 lstat 身份闸门后达到 50/50。锁审查再复现双 reclaimer 竞态与 cleanup 抛错跳过本地回滚；补测试得到 52 tests / 50 pass / 2 fail，加入原子 reclaim guard 和 `finally` 式本地清理后达到 52/52。最后补 guard owner/cleanup、`gidcheck --gid` clear verdict、commit 前二次证明与 `verifyInstallation()`，并补 guard cleanup 的 gid 不清晰显式失败，达到 62/62。安全复审再要求 cleanup root 身份、maintenance 全局串行、gidcheck 前安装身份验证、backend 显式 canReclaim 和 gidcheck 超时上限；补齐后达到 66/66。maintenance 崩溃残留再补空目录 rmdir 与 dead-owner 原子 tombstone 恢复，达到 67/67。并发 recovery ABA 再用 `/usr/bin/shlock` PID 锁串行化 maintenance 创建/恢复/cleanup，并补 gidcheck 前安装身份回归测试，达到 68/68。

### GREEN

实现后同一命令：

```text
tests 68
pass 68
fail 0
cancelled 0
skipped 0
```

Host 语法检查：

```text
npm run check
exit 0
```

完整 Host 回归（C2/I6、guard cleanup、maintenance 恢复与 shlock 串行化补齐后的最终复跑）：
```text
tests 295
pass 295
fail 0
cancelled 0
skipped 0
exit 0
```

本模块的 68 个测试在该次全量运行中全部通过。此前 Task 6 的 launcher 记录文件竞态已由 root 修复，`sandbox-launch` 与 Task 2 原生工具均已转绿。

### 覆盖点

- version/anchor/未知字段；
- 重复 id/group/gid/port/launcher；
- Host real/effective/saved gid 冲突；
- 缺 helper/allowlist、helper/allowlist owner/mode 错误、端口范围、hash 格式、路径穿越/固定布局；
- launcher 缺文件、owner/group/mode/hash/symlink 错误；
- 安装根目录、slots 目录、slot 目录的 root owner、可写位、缺失与 symlink 校验；
- fs 与 execFile 两种哈希后端；
- allocator 并发排斥、同 Session 复用、耗尽、释放幂等、失败回滚；
- stale object handle 防护、duplicate acquire 与 release 竞态、accessor TOCTOU；
- 跨进程 mkdir 文件锁、owner.json/token、live owner 排斥、stale PID 回收、双 reclaimer 原子 guard、损坏 owner 拒绝回收；
- reclaim guard owner.json、dead/live guard cleanup、精确清理命令；
- stale reclaim 前与 allocation commit 前的 `gidcheck --gid` clear verdict（ok/expected_gid/processes/unverifiable_pids）；
- `verifyInstallation()` 的 root/slots/helper/allowlist 身份闸门；
- acquire cleanup 抛错时仍回滚本地预约；
- lock root/lock 目录的真实目录、owner、0700 mode 与 symlink 校验；
- manifest 固定路径、root/0644/non-symlink/realpath 身份校验；
- snapshot 脱敏与深冻结；
- PF 精确文本、quick 顺序、inet/inet6/TCP/UDP 覆盖、无 table；
- 移除规则 `group` 的反向样本。
