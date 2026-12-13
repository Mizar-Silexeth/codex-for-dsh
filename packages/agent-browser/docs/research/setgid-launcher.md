# Native setgid Chromium launcher 与 gidcheck

日期：2026-12-09  
状态：实现完成；same-gid 对照 PASS；dedicated-gid / root-owned 02755 运行态 UNVER  
范围：仅新增 Task 2 的五个源码/测试/构建文件与本文档；未改生产 Host、profile、安装器或系统配置；未使用 root、未安装、未重启 Host、未操作屏幕。

## 1. 交付合同

### 1.1 launcher

```text
chromium-launcher --helper-pid <pid> <real-chromium-path> <args...>
```

编译期宏：

- `EXPECTED_UID`：允许启动 launcher 的真实/有效 UID，禁止为 0。
- `EXPECTED_GID`：允许启动 launcher 的有效 GID，同时用于锁定 real/effective/saved GID。
- `CHROMIUM_ALLOWLIST_PATH`：root-owned allowlist 的绝对路径。

生产构建的 launcher 必须满足：

1. 必须提供 `--helper-pid <pid>`；`getppid()` 必须等于该 PID，否则非零退出。错误时用 `proc_pidpath` 记录实际父进程路径。该检查是防误用屏障，不宣称抵抗已完全控制同用户 native 进程的攻击者。
2. `getuid()==EXPECTED_UID && geteuid()==EXPECTED_UID`，且 `EXPECTED_UID!=0`。
3. `getegid()==EXPECTED_GID`。
4. launcher 自身为 root 所有、group=`EXPECTED_GID`、mode=`02755`。
5. launcher 原路径不是 symlink；先 `lstat` 原路径，再 `realpath` 校验规范化路径。
6. real Chromium 路径必须为绝对路径，规范化后命中 root-owned allowlist。
7. allowlist 为 regular file、非 symlink、root 所有、不可由 group/other 写、无执行位。
8. 清除 `DYLD_*`、`LD_*` 以及 `NODE_OPTIONS`、`PYTHONPATH`、`BASH_ENV` 等注入类环境变量。
9. 保留 fd `0/1/2/3/4`，关闭其余继承 FD。
10. `setgid(getegid())`，随后复核 real/effective GID。
11. `execv` 规范化后的真 Chromium 路径；`argv[0]` 为该真实路径，后续参数原样传递。
12. 任一步失败立即非零退出；不调用 `setuid`、`system()`、`popen()` 或 shell。

源码锚点：`packages/host/helper/setgid-chromium.c:176-448`。

### 1.2 gidcheck

树校验模式：

```text
gidcheck --root-pid <pid> --expected-gid <gid> --json
```

JSON：

```json
{
  "root_pid": 123,
  "expected_gid": 42000,
  "ok": true,
  "processes": [
    {"pid": 123, "ppid": 1, "uid": 501, "rgid": 42000, "gid": 42000, "svgid": 42000, "comm": "Google Chrome"}
  ]
}
```

失败时增加 `"error":"<reason>"`。退出码：

| 退出码 | 含义 |
|---:|---|
| 0 | 完整子树快照存在，且每个进程的 real/effective/saved GID 均匹配 |
| 64 | CLI 用法错误 |
| 65 | root PID 缺失 |
| 66 | 枚举失败、子树不完整、进程消失或身份漂移 |
| 67 | 子树中存在 GID 不匹配 |
| 70 | `--self` 凭证读取失败 |

凭证自检模式：

```text
gidcheck --self --json
```

```json
{"ok":true,"pid":123,"ruid":501,"euid":501,"svuid":501,"rgid":20,"egid":20,"svgid":20}
```

macOS 27.2 SDK 没有 `getresuid`/`getresgid` 声明；`--self` 使用 `proc_pidinfo(getpid(), PROC_PIDTBSDINFO)` 的 `pbi_ruid/pbi_uid/pbi_svuid` 与 `pbi_rgid/pbi_gid/pbi_svgid`，读取同一组内核权威凭证。

GID 残留模式：

```text
gidcheck --gid <gid> --json
```

```json
{"expected_gid":42000,"ok":true,"unverifiable_pids":0,"processes":[]}
```

- exit 0：可访问进程中没有使用该 GID 的进程，且 `unverifiable_pids==0`；
- exit 67：仍有进程的 real/effective/saved GID 任一字段匹配；
- exit 66：枚举失败，或 `unverifiable_pids>0`；只要存在不可读 PID 就 fail closed，Host 不得释放 slot；
- `unverifiable_pids` 记录全机扫描中因 `EPERM/EACCES` 无法读取的 PID 数量；该值大于 0 时 JSON 必须 `ok:false` 并非零退出。

源码锚点：`packages/host/helper/gidcheck.c:80-520`。

## 2. 实现要点

### 2.1 launcher

- 身份、自身文件、allowlist、Chromium 路径、环境、FD、GID、exec 按固定顺序校验，任何前置条件失败都不会启动 Chromium。
- allowlist 每行一个绝对路径；允许空行与 `#` 注释；拒绝相对路径、NUL 字节、过多条目和不可执行文件。
- Chromium 路径与 allowlist 条目都通过 `realpath` 规范化，因此 allowlist 中的真实目标可由 symlink 调用；launcher 自身 symlink 则明确拒绝。
- Chromium 目标用 `open(O_NOFOLLOW)` 打开并以 `fstat` 固定 `st_dev/st_ino`；exec 前再次 `fstat/lstat` 比对 `dev/ino/mode`，缩小路径替换窗口。macOS 无 `fexecve`，因此 literal `execv` 下仍保留最后的路径解析竞态，见 UNVER。
- FD 清理由 `/dev/fd` 枚举实现，避免依赖不存在的 `closefrom()`；目录 FD 自身在枚举期间保留，结束后关闭。
- 环境过滤构造新的 `environ`，只丢弃危险或格式非法的条目，其余环境原样保留。
- 测试构建独占使用 `DSH_FIREWALL_TESTING`，可覆盖 owner/allowlist owner/mode，以便无 root 做 same-gid 对照；生产构建脚本从不定义该宏。

### 2.2 gidcheck

- 使用 `proc_listpids(PROC_ALL_PIDS)` + `proc_pidinfo(PROC_PIDTBSDINFO)` 建立进程快照。
- 全机枚举时，无关进程的 `EPERM/EACCES` 不直接判失败；但 root 自身不可读会失败。
- 从 root 按 `ppid` 标记完整子树后，再对每个子树节点调用 `proc_listpids(PROC_PPID_ONLY, pid)` 复核直接子进程，防止“无关进程 EPERM 被跳过”同时漏掉不可读后代。
- 对子树节点做第二次 `PROC_PIDTBSDINFO` 读取；进程消失、`ppid/uid/rgid/gid/svgid` 漂移均 fail closed。
- 树校验要求每个进程的 real/effective/saved GID 全部匹配；`--gid` 残留扫描则检查三字段的任一匹配。
- `--gid` 模式只要出现不可读 PID 就返回 66/`ok:false`，绝不把“未完整扫描”误报为“无残留”。
- 输出按 PID 排序；不调用 `ps` 或其他外部命令。测试以 `PATH=/nonexistent` 运行仍通过。

## 3. 构建与签名

构建脚本：

```bash
packages/host/helper/build-firewall-tools.sh \
  --uid 501 \
  --gid 42000 \
  --allowlist /usr/local/libexec/dsh-agent-browser/chromium-allowlist.txt \
  --output-dir /tmp/dsh-ab-00
```

产物：

```text
<output-dir>/chromium-launcher
<output-dir>/gidcheck
```

公共编译参数：

```text
-std=c11 -mmacosx-version-min=13.0
-Wall -Wextra -Werror -O2
-fstack-protector-strong -D_FORTIFY_SOURCE=2
```

签名：

```text
/usr/bin/codesign --force --sign - --timestamp=none <artifact>
/usr/bin/codesign --verify --strict <artifact>
```

构建脚本会创建不存在的 output dir，在 staging 中编译/签名/验证后再原子替换；旧产物移入 `quarantine/`。替换过程中若失败，trap 会删除新产物并恢复旧产物。脚本不安装、不提权、不改 owner/mode。

一次干净证据构建的真实输出（临时目录已删除）：

```text
edced5c5a76af605919189e0c557e0ed622d910ebeec3472397ff83e69fa2a09  .../chromium-launcher
b4949e389173c729985c051ee32f398193321d9c227e7e8e72ca4d43dd8d7dc2  .../gidcheck
built: .../chromium-launcher
built: .../gidcheck

[codesign chromium-launcher]
Format=Mach-O thin (arm64)
CodeDirectory v=20400 size=307 flags=0x2(adhoc) hashes=3+2 location=embedded
Signature=adhoc
TeamIdentifier=not set

[codesign gidcheck]
Format=Mach-O thin (arm64)
CodeDirectory v=20400 size=298 flags=0x2(adhoc) hashes=3+2 location=embedded
Signature=adhoc
TeamIdentifier=not set
```

installer 应在安装后重新计算最终 launcher SHA-256 并写入 manifest，避免任何重签名造成 hash 漂移。

## 4. TDD 与验证

### 4.1 RED

初始测试在实现存在前运行，17 项全部按预期失败，首个错误为：

```text
ENOENT: no such file or directory, access '.../packages/host/helper/setgid-chromium.c'
tests 17 | pass 0 | fail 17
```

后续新增的 launcher symlink 拒绝与 `gidcheck --self` 测试也分别观察到正确 RED：

```text
launcher invoked through a symlink: stderr 未包含 symlink 拒绝原因
gidcheck --self --json: usage exit 64
```

### 4.2 GREEN

最终定向命令：

```bash
node --test packages/host/test/setgid-launcher.test.mjs
```

真实结果：

```text
✔ F2P: build script creates both signed tools in a new output directory
✔ F2P: launcher source forbids setuid, shell and process-spawn APIs
✔ F2P: gid matching covers real/effective/saved and fails closed on unverifiable pids
✔ F2P negative: wrong expected uid fails before exec
✔ F2P negative: wrong expected gid fails before exec
✔ F2P negative: launcher mode other than the required mode fails before exec
✔ F2P negative: non-root launcher owner is rejected
✔ F2P negative: non-root allowlist owner is rejected
✔ F2P negative: group/world-writable allowlist is rejected
✔ F2P negative: disallowed, relative and empty Chromium paths fail closed
✔ F2P negative: launcher invoked through a symlink is rejected
✔ F2P: allowed symlink is canonicalized to the allowlisted Chromium
✔ F2P: dangerous environment variables are removed and safe environment survives
✔ F2P: fd 0/1/2/3/4 survive and all other inherited descriptors close
✔ F2P negative: --helper-pid is required
✔ F2P negative: wrong helper parent pid is rejected
✔ F2P: same-gid launcher exec preserves pid, argv and locks real/effective gid
✔ F2P: gidcheck --self --json reports real/effective/saved uid and gid
✔ F2P: gidcheck enumerates root, child and grandchild with stable JSON schema
✔ F2P negative: gidcheck reports every tree member and fails on gid mismatch
✔ F2P: gidcheck --gid reports matching processes and fails while the fixture tree is alive
✔ F2P: gidcheck --gid succeeds only when no process and no unverifiable pid remain
✔ F2P negative: gidcheck fails when root pid is missing
✔ F2P negative: gidcheck rejects invalid CLI with usage exit 64
ℹ tests 24
ℹ pass 24
ℹ fail 0
```

静态分析：

```text
clang --analyze setgid-chromium.c  -> exit 0, no diagnostics
clang --analyze gidcheck.c          -> exit 0, no diagnostics
bash -n build-firewall-tools.sh      -> exit 0
npm --prefix packages/host run check -> exit 0
shellcheck                          -> not installed
```

### 4.3 same-gid 证据

测试诊断原始输出：

```text
env-scrub {"dangerousRemoved":true,"safePreserved":true}
fd-policy {"openFds":[0,1,2,3,4],"inheritedFd9Closed":true}
same-gid {"pid":90718,"uid":501,"euid":501,"svuid":501,"gid":20,"egid":20,"svgid":20,"argv":[".../fake-chromium","--probe","argument with spaces"]}
gidcheck-self {"ok":true,"pid":90719,"ruid":501,"euid":501,"svuid":501,"rgid":20,"egid":20,"svgid":20}
gidcheck-tree {"root_pid":90720,"expected_gid":20,"ok":true,"processes":[{"pid":90720,"ppid":90579,"uid":501,"rgid":20,"gid":20,"svgid":20,"comm":"fake-chromium"},{"pid":90722,"ppid":90720,"uid":501,"rgid":20,"gid":20,"svgid":20,"comm":"fake-chromium"},{"pid":90723,"ppid":90722,"uid":501,"rgid":20,"gid":20,"svgid":20,"comm":"fake-chromium"}]}
```

这证明在当前 `uid=501/gid=20` 的 same-gid 对照中：

- launcher 与 exec 后 fixture 的 PID 不变；
- real/effective/saved UID 均为 501；
- real/effective/saved GID 均为 20；
- fd 3/4 保留，额外继承 fd 9 被关闭；
- root/child/grandchild 三级树均被 gidcheck 枚举且 GID 匹配；
- fixture 与三级树均自然/受控退出，测试残留检查通过。

### 4.4 全量 Host 回归

执行：

```bash
npm --prefix packages/host test
```

观察结果：

```text
tests 290 | pass 273 | fail 17
```

I1/I2 修复前曾全量 252/252 PASS；修复后 Task 2 定向 24/24 PASS。当前 17 个失败集中在并行 Task 6 未完成集成：`service.js` 与新 `firewall-host-integration` 测试不匹配（`preflightFirewallSlot` 不存在、release 语义变化）、`exported-artifact`、`firewall-cleanup` 与 sandbox timeout 等。Task 2 的 24 项在同一次全量运行中全部 PASS；未修改这些 Task 6 文件。

另执行了根目录 `npm test`：

```text
packages/tools: 49/49 PASS
packages/client: 41/43 PASS
```

两个 client E2E 失败均为真实 Chromium 窗口未自然退出，stderr 为 `CVDisplayLinkCreateWithCGDisplay failed ... -6670` 与 `SetApplicationIsDaemon ... -50`；由于根脚本使用 `&&`，Host 段未执行。失败后检查到的 4 个相关 PID 均为 `ESRCH`，无残留。该失败属于显示/窗口环境，与 native tools 无关；后续不再运行会打开窗口的 client E2E。

## 5. UNVER 与平台边界

1. **dedicated-gid 运行态 UNVER**：当前 agent 无 root，不能创建 root-owned、group=dedicated-gid、mode=`02755` 的 launcher，也不能把非特权进程切到专用 GID。same-gid 通过不能替代专用 GID 证明。
2. **root-owned 02755 正向路径 UNVER**：测试构建使用 `DSH_FIREWALL_TESTING`，把 owner 期望改为当前用户、mode 期望改为 `0755`，以便无 root 验证其余逻辑；生产默认 `root/02755` 由源码与构建脚本静态锚定，但正向运行态需 root canary。
3. **Chromium 专用 GID 全树继承 UNVER**：本地既有实验只证明 staff 基线 13/13 进程保持 gid=20；见本机 root canary 证据包里的 `group-inheritance.md`（证据目录由 `run-firewall-root-canary.sh --report-root` 指定，不随仓库分发）。必须在 root 安装后覆盖 browser/renderer/GPU/network/utility，Crashpad 若未出现则单独标 UNVER。
4. **dyld 前置加载边界**：非空 `DYLD_INSERT_LIBRARIES` 会在 launcher `main()` 前由 dyld 处理；same-gid 测试使用空值验证 exec 前 scrubbing。生产 setgid 二进制的 dyld 剥离行为应与 dedicated-gid canary 一起验证，不能把测试夹具结果外推。
5. **gidcheck 是快照**：连续两轮 `PROC_PPID_ONLY` 复核显著降低并发 fork 漏检概率，但用户态轮询无法消除“第二轮枚举后、函数返回前”的 fork 窗口；需要进程静止窗口或内核审计钩子才能绝对闭环。
6. **helper-pid 是防误用屏障**：它阻止省略/错误 parent 的调用，但不宣称抵抗已完全控制同用户 native 进程的攻击者；该类攻击者可伪造 parent PID 并直接调用其他 slot launcher。
7. **literal execv TOCTOU residual**：`open+fstat` 固定 `dev/ino` 并在 exec 前复核，能捕获大多数目标替换；但 macOS 无 `fexecve`，`/dev/fd` exec 实测 `EACCES`，因此最后一次路径解析仍存在不可消除窗口。若威胁模型包含敌对同机 admin 用户，必须要求 Chromium 目标及父链 root-controlled；当前按 root-owned allowlist 合同运行，并明确保留该 residual。真正硬边界仍是 PF 只允许 proxy 端口。

## 6. Prior-art 记录

| 候选 | 许可/维护 | 可借点 | 风险 | 结论 |
|---|---|---|---|---|
| Apple macOS SDK `libproc.h`、`sys/proc_info.h` | APSL-2.0；随 SDK 提供 | `proc_listpids`、`PROC_PIDTBSDINFO`、`pbi_*` 的准确 API/字段 | 私有接口可能随系统变化 | **depend**：直接使用平台 API；未复制实现 |
| [Boost.Process v2 `src/pid.cpp`](https://github.com/boostorg/process/blob/develop/src/pid.cpp) | BSL-1.0；活跃维护 | macOS 下 `proc_listpids + PROC_PIDTBSDINFO` 的枚举形状 | 通用库；其 `all_pids` 按字节 resize，且无本任务所需的 fail-closed 子树复核 | **reimplement**：只借算法形状，重写严格错误处理与子树验证；未复制代码 |
| [Boost.Process v2 `src/posix/close_handles.cpp`](https://github.com/boostorg/process/blob/develop/src/posix/close_handles.cpp) | BSL-1.0；活跃维护 | 无 `closefrom` 平台使用 `/dev/fd` 枚举关闭 FD | 通用白名单语义较宽 | **adapt**：采用 `/dev/fd` 思路，固定只保留 0–4，并把任何异常关闭失败视为失败；未复制代码 |
| 本地 group-inheritance 实验 | 项目自有证据 | staff 基线 13/13 gid=20、自然退出与清理证据 | dedicated-gid 未测 | **reference**：作为 same-gid 先验证据，不替代 root canary |

本任务没有引入第三方依赖，也没有复制 GPL/AGPL 代码。

## 7. 集成 CLI

Host/installer/canary 使用：

```bash
# 构建（每个 slot 的 EXPECTED_GID 不同）
packages/host/helper/build-firewall-tools.sh \
  --uid <host-uid> --gid <slot-gid> \
  --allowlist /usr/local/libexec/dsh-agent-browser/chromium-allowlist.txt \
  --output-dir <slot-build-dir>

# launcher：必须带 helper parent PID，第一个位置参数是真 Chromium 路径
<slot-launcher> --helper-pid <helper-pid> <real-chromium-path> --headless=new --remote-debugging-pipe ...

# 子树校验
gidcheck --root-pid <chromium-pid> --expected-gid <slot-gid> --json

# 释放 slot 前确认没有进程残留
gidcheck --gid <slot-gid> --json

# Host real/effective/saved gid 自检
gidcheck --self --json
```

## 8. 清理与残留

- 所有测试临时目录均由测试 `after` hook 删除。
- 证据构建临时目录已删除。
- same-gid fixture 自然退出后 PID 检查为不存在。
- 三级进程树测试显式发送 SIGTERM，并等待 root/child/grandchild 三个 PID 全部消失。
- 未启动常驻进程、launchd/cron 或替代服务器。
- 根目录 client E2E 曾短期启动真实 Chromium 窗口；失败后相关 PID 均为 `ESRCH`，无残留。后续不再运行会打开窗口的 client E2E。

## 9. Terminal row

```text
id=fw-native-tools | status=PASS_SAME_GID;UNVER_DEDICATED_GID | summary=launcher/gidcheck/build 实现完成；定向 24/24 PASS；I1/I2 前 Host 全量 252/252 PASS，I1/I2 后当前全量 273/290（17 项 Task 6 并行集成失败）；same-gid uid=501 gid=20、saved gid=20、fd 0-4、三级树三组 gid 全匹配 | evidence=node --test packages/host/test/setgid-launcher.test.mjs; npm --prefix packages/host test; clang --analyze; codesign Signature=adhoc; docs/research/setgid-launcher.md | knownFailure=当前 Host 17 项 Task 6 并行集成失败; root npm test client E2E 2 项显示环境失败且无残留 | unver=dedicated-gid Chromium 全树继承; root-owned 02755 正向运行; 生产 setgid dyld 前置加载; Crashpad gid; helper-pid 同用户 native 攻击面; execv TOCTOU; gidcheck 并发 fork 快照 | integration=chromium-launcher --helper-pid <pid> <real-chromium> <args...>; gidcheck --root-pid <pid> --expected-gid <gid> --json; gidcheck --gid <gid> --json; gidcheck --self --json | fingerprint=be559445a2cff2a7a5b0b9c75fb306fa90708bbb0ed9a8e60f5ce6375e7dee7c
```
