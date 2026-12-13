# Agent Browser 防火墙安装、校验与回滚

日期：2026-12-09  
状态：实现完成，真实 root 安装与 canary 尚未执行  
执行授权：`execution_authorized:false`

本文件只描述 root installer、`fwctl` 与 rollback。Agent 没有 root，不会替用户执行安装、建 group、加载 PF、修改 sudoers 或重启 Host。

## 1. 安全边界

Installer 只操作专用 anchor：

```text
com.apple/dsh-agent-browser
```

它依赖本机主规则已有的 `anchor "com.apple/*"` 通配引用。Installer 会读取 `/etc/pf.conf` 与 `/etc/pf.anchors/com.apple` 确认引用存在。

经用户明确授权，Installer 只在 `/etc/pf.conf` 末尾维护一个精确、幂等的 managed block，用于重启后持久化专用 anchor：

```pf
# BEGIN DSH AGENT BROWSER MANAGED ANCHOR
load anchor "com.apple/dsh-agent-browser" from "/usr/local/libexec/dsh-agent-browser/pf-rules.conf"
# END DSH AGENT BROWSER MANAGED ANCHOR
```

现有 `com.apple/*` 引用与其他主规则内容保持不变。写入前先备份 `/etc/pf.conf`，用 `pfctl -n -f` 验证候选副本；实际写入使用 `/etc` 内同目录临时文件加原子 rename，写入后再次做语法验证，失败时自动恢复备份。整个过程**不 reload、不 flush 主规则**。当前会话仍由 `fwctl load` 使用专用 `-a` 动态加载。

以下动作不在 installer、`fwctl` 或 rollback 的实现中：

- 禁用全局 PF；
- 清空全局规则或全机连接 state；
- 用主规则文件重新加载规则集；
- 修改 managed block 之外的主规则内容；
- 删除或改写 `/etc/pf.anchors/com.apple`；
- 重启 DSH Host 或操作屏幕。

PF 规则加载后，已有连接 state 不会被本实现主动清理。是否处理旧 state 是单独决策，不能借安装或回滚顺手执行全机清理。

## 2. 安装前检查

从仓库根目录运行：

```bash
cd packages/agent-browser
/bin/bash -n scripts/install-firewall.sh
/bin/bash -n scripts/firewall-fwctl.sh
/bin/bash -n scripts/rollback-firewall.sh
node --test scripts/test-firewall-installer.mjs
```

如果系统安装了 `shellcheck`，再运行：

```bash
shellcheck --severity=warning \
  scripts/install-firewall.sh \
  scripts/firewall-fwctl.sh \
  scripts/rollback-firewall.sh
```

Dry-run 不需要 root，且不会创建 group、写系统文件、构建二进制、签名或加载 PF：

```bash
/bin/bash scripts/install-firewall.sh \
  --chromium "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" \
  --dry-run \
  --slots 16 \
  --gid-base 42000 \
  --port-base 43120 \
  --user "$USER"
```

Dry-run 会输出：

- 用户 UID/GID 与 slot 规划；
- 精确 sudoers 行；
- 完整 PF 规则；
- root 动作清单；
- `execution_authorized:false`。

Dry-run 的端口检查只能看到当前用户有权观察的 socket；真实安装前 root 会再检查一次。

## 3. 用户手动执行安装

审查 dry-run 后，由用户在终端执行精确命令：

```bash
cd packages/agent-browser
sudo /bin/bash scripts/install-firewall.sh \
  --chromium "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" \
  --slots 16 \
  --gid-base 42000 \
  --port-base 43120 \
  --user "$USER"
```

Installer 的行为：

1. 校验 macOS、root、用户、slot 数量、gid/port 范围、现有 group、可见端口占用与主规则 anchor 引用。
2. 若已有同布局安装，幂等复用；若 slot 数量、gid 或端口布局不同，拒绝覆盖，要求先 rollback。
3. 在 `/var/backups/dsh-agent-browser/<时间戳>-<pid>/` 备份现有安装目录、sudoers、`/etc/pf.conf`、PF info/anchors 和专用 anchor 规则。
4. 在 root-only 临时目录中为每个 slot 构建原生 launcher；构建脚本会同时产出 `gidcheck`，installer 只采用首份 `gidcheck`。
5. 原生 launcher 与 `gidcheck` 使用 ad-hoc 签名并做严格校验。
6. 先写 root-owned `install-receipt.json`，再建 group、安装文件；失败时 receipt 仍可供 rollback 使用。
7. 安装 root-owned Host manifest、receipt、`fwctl`、allowlist、PF 规则审计副本与 slot launcher。
8. 用 `visudo -cf` 校验 sudoers 后安装。
9. 在 `/etc/pf.conf` 幂等写入精确 managed load-anchor block；候选副本与写入后的文件都做 `pfctl -n -f` 语法验证，不 reload 主规则。
10. 用专用 `-a` 为当前会话动态加载 anchor，并核对完整 active ruleset。
11. 调用 `fwctl status` 解析 `pfEnabled`；若为 false，安装非零退出并明确提示防火墙未生效。Installer 不会自动启用 PF；用户可先人工审查，再决定是否运行 `sudo /sbin/pfctl -E`，或直接执行 rollback。

## 4. 安装布局与权限

```text
/usr/local/libexec/dsh-agent-browser/
  manifest.json                  root:wheel 0644
  install-receipt.json           root:wheel 0644
  fwctl                          root:wheel 0755
  gidcheck                       root:wheel 0755
  chromium-allowlist.txt         root:wheel 0644
  pf-rules.conf                  root:wheel 0644
  slots/
    ab-00/
      chromium-launcher          root:dsh-ab-00 02755
    ab-01/
      chromium-launcher          root:dsh-ab-01 02755
    ...
/etc/sudoers.d/dsh-agent-browser  root:wheel 0440
```

`manifest.json` 保持架构冻结 schema，不添加安装 receipt 字段。Host 只读这份 manifest。

`--chromium` 是必填参数，值必须是 Host 实际使用的 Chromium-family executable 的绝对路径。Installer 会解析为 canonical path，并把它作为 allowlist 的唯一条目；不会默认放行 Google Chrome、Chromium 或 Edge 的其他路径。

`--user` 必须等于当前调用者；通过 `sudo` 运行时以 `SUDO_USER` 为准。Installer 拒绝为其他账号生成 sudoers，也拒绝 root 作为 slot 用户。

`install-receipt.json` 是 rollback 的唯一删除清单，结构为：

```json
{
  "version": 1,
  "anchor": "com.apple/dsh-agent-browser",
  "mainRules": {
    "path": "/etc/pf.conf",
    "managedBlock": "com.apple/dsh-agent-browser",
    "backup": "/var/backups/dsh-agent-browser/<时间戳>-<pid>/etc/pf.conf",
    "installed": true
  },
  "paths": [
    { "path": "/usr/local/libexec/dsh-agent-browser/fwctl", "type": "file" }
  ],
  "groups": [
    { "name": "dsh-ab-00", "gid": 42000 }
  ]
}
```

Receipt 记录所有安装文件、目录与 group 的精确值。Rollback 不使用通配符，不递归删除未知内容。

## 5. PF 规则

每个 slot 固定五条规则，数值 gid 与 manifest 一致：

```pf
pass out quick on lo0 inet proto tcp from any to 127.0.0.1 port 43120 group 42000 keep state
block out quick inet proto { tcp, udp } from any to any group 42000
block out quick inet6 proto { tcp, udp } from any to any group 42000
block in quick inet proto { tcp, udp } from any to any group 42000
block in quick inet6 proto { tcp, udp } from any to any group 42000
```

只允许 IPv4 loopback TCP 到本 slot 的固定代理端口；IPv6 loopback 不额外放行。`pass quick` 在前，block 显式覆盖 inet/inet6、in/out、TCP/UDP。

`fwctl` 从 Host manifest 重新生成规则并做 `pfctl -n` 语法校验；`pf-rules.conf` 只是审计副本，不是第二份策略真相。

## 6. sudoers 策略

默认用户 `mac` 只获得以下无密码能力：

```sudoers
mac ALL=(root) NOPASSWD: /usr/local/libexec/dsh-agent-browser/fwctl status
mac ALL=(root) NOPASSWD: /usr/local/libexec/dsh-agent-browser/fwctl check-slot ab-00
mac ALL=(root) NOPASSWD: /usr/local/libexec/dsh-agent-browser/fwctl check-slot ab-01
...
mac ALL=(root) NOPASSWD: /usr/local/libexec/dsh-agent-browser/fwctl check-slot ab-15
```

没有通配符，没有 `load`、`clear` 或任意参数授权。`validate` 可由用户直接执行，因为它只做本地文件校验和 `pfctl -n`，不读取 kernel ruleset。

## 7. fwctl 使用

```bash
sudo /usr/local/libexec/dsh-agent-browser/fwctl status
/usr/local/libexec/dsh-agent-browser/fwctl validate
sudo /usr/local/libexec/dsh-agent-browser/fwctl check-slot ab-00
sudo /usr/local/libexec/dsh-agent-browser/fwctl load
sudo /usr/local/libexec/dsh-agent-browser/fwctl clear
```

- `status`：输出 JSON，包含 anchor、PF enabled 状态、`pfctl -s Anchors` 结果、主规则 `com.apple/*` 引用、派生的 `anchorReferenced`、active rules 与 slots。
- `validate`：校验 manifest、文件 owner/mode/hash、group/gid，并 dry-run 全部 PF 规则；它不证明 PF 已启用。
- `check-slot <slot>`：校验精确 slot，要求 PF 已启用且 active rules 引用 `com.apple/*`，并把整个 active anchor 的归一化规则集与 manifest 生成结果做精确等值比较；额外规则也会失败。
- `load`：root-only；要求 PF 已启用且 active rules 引用 `com.apple/*`，先备份专用 anchor，再加载从 manifest 生成的规则并复核。
- `clear`：root-only；只清专用 anchor 的 filter rules。

## 8. 回滚

先预览精确删除清单：

```bash
/bin/bash scripts/rollback-firewall.sh --dry-run
```

确认后由用户执行：

```bash
sudo /bin/bash scripts/rollback-firewall.sh
```

Rollback 的安全约束：

- 只读 root-owned `install-receipt.json`；若 `/etc/pf.conf` 已有 managed block 但 receipt 缺少 `mainRules` 授权，非零退出，拒绝留下悬空引用；
- 所有路径在删除前重新 `realpath`，拒绝符号链接、路径穿越和批准根目录外的路径；
- 只删 receipt 中的精确文件与 group；若 receipt 记录 `mainRules`，只移除 `/etc/pf.conf` 中精确 managed block；
- 删除前预检目录内容，出现未列出的文件或子目录立即失败；
- 删除任何 PF 规则、文件或 group 前，对每个 receipt gid 运行 `gidcheck --gid <gid> --json`；仍有匹配进程或存在不可验证进程时非零退出，要求先关闭所有 Agent Browser Session；
- 目录只用 `rmdir`；先删 slot 子目录，再处理 receipt，最后才删安装根目录；
- group 删除前再次核对 name 与 gid；
- 先移除并语法验证 `/etc/pf.conf` managed block，再删文件/group/slot 子目录；`gidcheck` 保留到动态 anchor rules 清除并验证后再删，便于失败重试；
- 主规则候选副本与写入后的文件都做 `pfctl -n -f` 验证；同目录临时文件原子 rename，写后验证失败自动恢复写前备份；不 reload、不 flush；
- 不清全机 state，不禁用 PF；
- 删除 receipt 前先复制到 `/var/backups/dsh-agent-browser/rollback-*.json`，安装根目录 `rmdir` 失败时仍保留恢复线索。

备份目录不会被 rollback 删除，便于审计和人工恢复。

## 9. 安装后 canary

真实 PF 命中、Chromium 全进程树 gid、跨 Session 隔离与 TUN/Network Extension 交互仍必须由 root canary 证明。安装成功后，用户以普通身份运行：

```bash
node scripts/firewall-canary.mjs \
  --slot ab-00 \
  --chromium "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"
```

在 canary 通过前，不得把生产状态标记为 `enforced`。
