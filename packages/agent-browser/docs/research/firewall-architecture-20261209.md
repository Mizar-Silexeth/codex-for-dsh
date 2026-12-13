# Agent Browser 进程级防火墙架构规格

日期：2026-12-09  
状态：设计冻结，进入实现  
执行授权：用户已要求立即行动；root 安装命令仍需用户本人在终端执行

## 1. 目标

为每个 Agent Browser Session 提供真正的进程级 TCP/UDP 网络边界：

- Chromium 只能访问本 Session 的 egress proxy TCP 端口；
- 其他 TCP、UDP、入站全部拒绝；
- DSH Host/Node、模型 API、工具、其他对话不受影响；
- 每 Session 独立 gid，避免跨 Session 借用代理；
- 防火墙不可用、helper 不可信、gid 不符、端口冲突时 fail closed；
- 不重启 Host、不关闭系统防火墙、不 reload/flush 主 pf 规则。

## 2. 总体架构

```text
DSH Host / Node (effective gid=20，不进入任何 slot group)
  ├─ 模型 API / 工具 / GUI WebSocket / DNS
  ├─ EgressProxy (Host Node，监听 slot.proxyPort)
  └─ LaunchServices SandboxChromiumHelper (gid=20)
       └─ slot 专用 setgid chromium-launcher (root:slot-group, 02755)
            └─ 真 Chromium 进程树 (effective gid=slot.gid)
                 └─ 只允许 TCP 到 127.0.0.1:slot.proxyPort
```

关键点：

- setgid launcher 只作为 Chromium 的初始可执行文件，随后 `execv` 真 Chromium；Chromium 子进程继续使用真 Chromium 路径，保持 Chrome Helper 签名/JIT 身份。
- 不使用 `--browser-subprocess-path` wrapper，不给 Chromium browser process 预加 seatbelt。
- pf anchor 使用现有主规则已引用的 `com.apple/*` 通配路径：`com.apple/dsh-agent-browser`。installer 只在 `/etc/pf.conf` 追加幂等 managed `load anchor` 行以保证重启持久化；先备份、dry-run 验证、写后不 reload/flush 主规则，当前会话仍用专用 `-a` 动态加载。
- 每个 slot 固定 group、固定 proxy port、固定 launcher；Host 原子分配/释放 slot。
- allocator 除内存状态外，使用 `~/Library/Application Support/dsh-agent-browser/firewall-locks/<slot>.lock/owner.json` 跨进程文件锁；`mkdir` 原子占槽，owner 记录 path/pid/sessionId/slotId/time/UUID token，release 校验 token 后删 owner+rmdir；stale 仅在同 path/token 元数据确认且 PID 不存在时回收。root/lock 目录必须是当前用户所有的真实 0700 目录、非 symlink。多个 DSH Host/Node 进程不能重复分配同一 slot。
- Host 死亡前必须由 helper 的 UDS 断开清理终止整棵 Chromium；canary 必须 SIGKILL Host 后用 `gidcheck --gid` 证明 0 残留，否则不得回收 stale lock/复用 slot。

## 2.1 安全不变量

- `required` 模式只允许 `browserProcessScope=session`，拒绝 injected/shared browser。
- proxy/Chromium 启动前完成 manifest/tool/launcher 验证与 `fwctl check-slot` preflight；启动后复核进程树 gid 与 active rule。
- `firewallEnforced` 只接受 `browser.firewallActive===true` 且存在已验证 slot；status capability 是输出，不是执行输入。
- stale lock 回收与 slot 分配提交前都必须证明该 gid 无 real/effective/saved gid 残留进程；`gidcheck --gid` 有不可读进程时 fail closed。
- slot 只有在 lock release 成功后才从 browser 状态清除；失败保留 retained 状态供重试。
- Host dispose 等待所有 browser close promise；crash 与 dispose 并发不得提前返回。
- PF active-reference 真值使用 `pfctl -s Anchors -v` 的完整 anchor 列表加专用 anchor 精确规则；`pfctl -s References` 是 enable statistics，`pfctl -s rules` 会截断 anchor 路径，均不得作为引用判据。
- sudoers 必须同目录 staging、visudo、atomic rename、最终 visudo，并以目标用户 `sudo -n fwctl status/check-slot` 运行时验证。
- rollback/reinstall 采用两阶段 gidcheck：先扫描 → 移除/quarantine manifest 与全部 launcher（保留 gidcheck）→ 再扫描 → 才清 anchor 或安装新产物。
- 威胁模型：防普通网页/受陷 renderer 的网络绕过；不宣称能抵抗已完全控制同用户 native 进程的攻击者。setgid launcher 的 `--helper-pid` 是防误用屏障，不是同用户原生代码的强隔离。

## 3. 安装布局

```text
/usr/local/libexec/dsh-agent-browser/
  manifest.json
  install-receipt.json
  fwctl
  gidcheck
  chromium-allowlist.txt
  slots/
    ab-00/chromium-launcher
    ab-01/chromium-launcher
    ...
/etc/sudoers.d/dsh-agent-browser
```

默认 16 个 slot：

| slot | group | gid | proxy port |
|---|---|---:|---:|
| ab-00 | dsh-ab-00 | 42000 | 43120 |
| ab-01 | dsh-ab-01 | 42001 | 43121 |
| ... | ... | ... | ... |
| ab-15 | dsh-ab-15 | 42015 | 43135 |

gid/port 可由 installer 参数覆盖，但必须唯一且不得与 Host/Node 当前 gid 冲突。

## 4. Manifest 合同

`manifest.json` 为 root 所有、0644，Host 只读：

```json
{
  "version": 1,
  "anchor": "com.apple/dsh-agent-browser",
  "fwctl": "/usr/local/libexec/dsh-agent-browser/fwctl",
  "gidcheck": "/usr/local/libexec/dsh-agent-browser/gidcheck",
  "allowlist": "/usr/local/libexec/dsh-agent-browser/chromium-allowlist.txt",
  "slots": [
    {
      "id": "ab-00",
      "group": "dsh-ab-00",
      "gid": 42000,
      "proxyPort": 43120,
      "launcher": "/usr/local/libexec/dsh-agent-browser/slots/ab-00/chromium-launcher",
      "launcherSha256": "<64 hex>"
    }
  ]
}
```

Host 必须验证：

- version=1；
- slot id/gid/port/launcher 唯一；
- gid 不等于 Host real/effective/saved gid；
- launcher 为 root 所有、group=slot.gid、mode=02755、sha256 匹配；
- fwctl/gidcheck 为 root 所有、可执行、位于 root 目录；
- 端口在保留范围内且未被占用。

## 5. setgid launcher 合同

CLI：

```bash
chromium-launcher --helper-pid <pid> <real-chromium-path> <chromium-args...>
```

每个 launcher 编译期写入 `EXPECTED_UID`、`EXPECTED_GID`。

启动时：

1. 验证 `getppid()==helper-pid`，防止受陷 Chromium/其他同用户进程直接切到别的 slot gid；
2. 验证 `getuid()==EXPECTED_UID`、`geteuid()==EXPECTED_UID`（不能是 root）；
2. 验证 `getegid()==EXPECTED_GID`；
3. 验证自身文件 owner=root、group=EXPECTED_GID、mode=02755；
4. 验证 real Chromium 路径在 root-owned allowlist 中；
5. 清除 `DYLD_*`、`LD_*` 等危险环境变量；
6. 保留 fd 0/1/2/3/4，关闭其他 FD；
7. `setgid(getegid())` 锁定 real/effective/saved gid；
8. `execv(real-chromium-path, argv)`；
9. 任一步失败立即非零退出，不启动 Chromium。

禁止 setuid root。launcher 只 setgid。

## 6. gidcheck 合同

CLI：

```bash
gidcheck --root-pid <chromium-pid> --expected-gid <gid> --json
```

- 枚举完整子进程树；
- 输出每个 pid/ppid/uid/gid/comm；
- 全部进程 gid 等于 expected 时 exit 0；
- 有进程缺失、gid 不符、枚举失败时非零退出；
- 不依赖 `ps`。

## 7. fwctl 合同

```bash
fwctl status
fwctl validate
fwctl check-slot ab-00
fwctl load
fwctl clear
```

- `status`：输出 anchor 规则、PF enabled/reference 状态、slot 状态 JSON；
- `validate`：仅 dry-run，不加载；
- `check-slot`：验证 slot group/launcher/port/rule；
- `load`：仅加载专用 anchor；
- `clear`：仅清专用 anchor rules；
- 禁止 `pfctl -d`、`-F all`、`-F states`、主规则 `-f`。

sudoers 只允许用户无密码执行 `status` 和精确 slot 的 `check-slot`；`load`/`clear` 仅 root installer/rollback 使用。

## 8. PF 规则

每个 slot：

```pf
pass out quick on lo0 inet proto tcp from any to 127.0.0.1 port 43120 group 42000 keep state
block out quick proto { tcp, udp } from any to any group 42000
block in quick proto { tcp, udp } from any to any group 42000
```

要求：

- 每条规则都带 group；
- 特例 quick 在前；
- block 覆盖 inet/inet6、TCP/UDP；
- 不依赖动态 table；
- 不清理全机 state；
- anchor 必须实际被主规则评估，canary 证明。

## 9. Host 集成

新配置：

```yaml
firewallMode: required
firewallManifest: /usr/local/libexec/dsh-agent-browser/manifest.json
```

Session 启动：

1. `FirewallSlotAllocator.acquire(sessionId)`；
2. 验证 Host gid 不等于 slot.gid；
3. EgressProxy 监听 slot.proxyPort；
4. helper wrapper 通过 slot.launcher exec 真 Chromium；
5. `gidcheck` 验证 Chromium 全进程树 gid；
6. `fwctl check-slot` 验证规则；
7. 全部通过才设 `browser.firewallActive=true`、`firewallPolicy='enforced'`；
8. 任一步失败：关闭 Chromium/proxy；`gidcheck --gid` 确认无残留后释放 slot，抛 `FIREWALL_UNAVAILABLE`。gidcheck 不可用或仍有进程时保留 slot，fail closed。

Dispose：确认进程树退出后用 `gidcheck --gid <slot.gid>` 确认无同 gid 残留进程，再释放 slot；gidcheck 不可用或仍有进程时保留 slot，fail closed。不删除 PF 静态规则。

`serviceWorkerPolicy='auto'` 只在 `firewallPolicy='enforced'` 时放行 ServiceWorker。

## 10. Canary 验收

用户身份运行，不 root：

- Chromium 全进程树 gid=slot.gid；
- Chromium → 本 Session proxy TCP：通；
- Chromium → 其他本机 TCP：拒绝；
- Chromium → 外部 TCP 直连：拒绝；
- Chromium → 代理 → 外部 HTTPS：通；
- STUN/QUIC/WebTransport UDP：服务器收到 0；
- Host/Node → 模型 API/本地 TCP/外部 HTTPS：通；
- 两个 Session 使用不同 gid/port，A 不能连接 B 的 proxy；
- helper/Chromium 崩溃后 slot 可释放，无残留进程；
- 错误 helper、错误 gid、端口占用、anchor 未加载均 fail closed。

## 11. 安装与回滚

Installer（root）：

- 预检 macOS/root/pfctl/用户/端口/group；
- 创建 16 个 group；
- 编译 launcher/gidcheck/fwctl；
- ad-hoc codesign；
- 安装 root-owned 文件与 sudoers；
- dry-run PF 规则；
- 在 `/etc/pf.conf` 写入幂等 managed `load anchor` 行（备份 + dry-run，不 reload）；
- 当前会话加载 `com.apple/dsh-agent-browser` anchor；
- 写 manifest；
- 写独立 `install-receipt.json`，记录所有已安装精确路径与 group，供 rollback 使用；
- 输出用户 canary 命令。

Rollback（root）：

- 只按 `install-receipt.json` 中的精确路径/group 清理；
- 清专用 anchor rules；
- 移除 `/etc/pf.conf` 中本安装的 managed block，并 dry-run 验证语法；不 reload 主规则；
- 删除 sudoers；
- 删除安装文件与 group；
- 不禁用 pf、不 flush 主规则、不清全机 state。

## 12. 非目标

- 不修改其他 macOS 全局防火墙策略；只允许本安装专用的 managed anchor 行与 group-scoped 规则；
- 不重启 DSH Host；
- 不让 DSH 整体走代理；
- 不在 Host Node 内 setgid；
- 不使用 `--browser-subprocess-path` wrapper；
- 不在没有 canary 证据前宣称生产 enforced。
