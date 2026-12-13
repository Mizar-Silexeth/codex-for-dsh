# Agent Browser 0.2.0 验收矩阵

本文件是 0.2.0 的冻结验收合同。每个修复必须同时有正常样本与反向样本；安全项必须 fail closed。

## A. Tools / 授权

| ID | 判据 | 正常样本 | 反向样本 |
|---|---|---|---|
| T-01 | 不再存在 userRequestedUrl 文本启发式 | 公共 URL 按 Session policy 导航 | 裸 URL、否定句、引用指令、不同路径/端口均不能绕过 policy |
| T-02 | navigationPolicy=policy | approval never 时公共 HTTP(S) 可导航；ask 时新 origin 询问 | blocked/private origin 仍拒绝 |
| T-03 | approvalLifetime | session 模式跨 turn 保留；turn 模式 turn 结束失效 | takeover/resume/user navigation/crash 后两种模式都失效 |
| T-04 | user control 观察策略 | agent control 可 snapshot/screenshot | user control 默认拒绝；显式配置才允许 |
| T-05 | callId 复合键 | 跨 Session 同 callId 并发成功 | 不出现串线/错误 plan |
| T-06 | Host 事件缓存同步 | control/navigation/crash 后缓存清空 | 旧 approval 不被复用 |
| T-07 | 临时截图 | persist=false 返回 path/expiresAt，不写永久 attachment | persist=true 才导入 attachment |
| T-08 | URL 脱敏 | 默认隐藏 query/fragment | includeUrlDetails=true 才返回完整 URL |
| T-09 | abort 协作 | abort 后不写 snapshot/attachment | 迟到 Host 结果不落状态 |

## B. Host / 安全隐私

| ID | 判据 | 正常样本 | 反向样本 |
|---|---|---|---|
| H-01 | user control 观察阻断 | agent control 正常 | user control snapshot/screenshot 被拒 |
| H-02 | 凭据扫描非截断 | 普通页面截图成功 | 200 节点后的 password/OTP 仍拒绝 |
| H-03 | 子框架扫描 | 主框架无凭据、iframe 有凭据时拒绝 | 不可见/隐藏字段不误伤 |
| H-04 | file input 阻断 | 普通按钮可点击 | file input click/type 被 Host 拒绝 |
| H-05 | popup/target policy | 普通页面正常 | window.open/target=_blank 被关闭或拒绝 |
| H-06 | private network | 公共 HTTP(S) 正常 | localhost/private/link-local/元数据地址拒绝 |
| H-07 | subresource policy | 公共静态资源正常 | blocked/DSH/private 子资源被拒 |
| H-08 | download 策略 | 普通导航正常 | 下载不落用户目录/明确拒绝 |
| H-09 | dialog 策略 | 普通页面正常 | alert/confirm/prompt 有状态且可 dismiss |
| H-10 | asset reconcile | 临时截图 TTL 内可读 | 孤儿文件启动清理、总配额生效 |
| H-11 | URL 脱敏 | status/snapshot 返回脱敏 URL | query/fragment 不进入默认结果 |
| H-12 | status capabilities | back/forward 状态正确 | 越界按钮禁用 |
| H-13 | agent disposal 竞态 | 旧 Agent 收尾不关闭新 Agent | 同 Session 替换后 browser 仍可用 |
| H-14 | held input 清理 | 断线后 key/mouse 释放 | 重连无 stuck modifier/button |
| H-15 | generation | 新 generation 帧/输入生效 | 旧 generation 帧/输入被丢弃 |
| H-16 | process isolation | session 模式每 Session 独立 process | 一个 Session crash 不影响其他 |
| H-17 | timeout | 120s 预算内收敛 | abort 后无迟到副作用 |
| H-18 | per-Session egress proxy | 页面可加载、公共 HTTP(S) 可访问 | 私有 WebSocket/HTTP(S) 在服务器收到连接前被阻断；proxy 异常关闭时 Session 被销毁 |
| H-19 | WebRTC/WebTransport guard | page/iframe/worker 在业务代码前安装 guard，真实 STUN packets=0 | 关闭对照 packets>0；安装失败不 resume；不得宣称 kernel/UDP firewall |
| H-20 | 进程级防火墙 | 每 Session 独立 gid + setgid launcher + 固定 proxy 端口 + 窄 pf anchor；全进程树 gid 与 active rules 验证 | 外部/本机非代理 TCP、STUN/QUIC UDP、入站均被阻断；Host/Node 不受影响；跨 Session 不借用代理 |
| H-21 | ServiceWorker auto 策略 | firewall enforced 时执行业务 | 无 firewall 时阻断；显式 allow 无 firewall 且 guard 失败时不 resume |
| H-22 | 真实 HTTP/3/WebTransport | guard 关闭时 ready + bidi echo，UDP Initial/Handshake/Application 均出现 | guard/firewall 开启时 UDP=0；tcpdump 无权限时标 UNVER，不用 dgram 冒充抓包 |

## C. Client / 多窗口与 UX

| ID | 判据 | 正常样本 | 反向样本 |
|---|---|---|---|
| C-01 | 多 Session 同时开窗 | 两个 open Session 渲染两个 window | 切换 Session 不关闭/替换另一个 |
| C-02 | 独立状态 | 各自 socket/frame/status/geometry | 一个窗口消息不污染另一个 |
| C-03 | 级联与置顶 | 新窗口偏移、点击置顶 | 不完全重叠 |
| C-04 | Session title | 窗口显示对应标题 | 不显示错误 Session |
| C-05 | viewer 门控 | 有 viewer 才 screencast | 最小化/隐藏/无 viewer 停止 |
| C-06 | pointer 合并 | 高帧率 mousemove 不刷屏 | press/release 不丢失 |
| C-07 | 状态覆盖层 | connecting/offline/approval/error 可见 | 黑屏有解释 |
| C-08 | 可访问性 | aria-live + 页面摘要 | 屏幕阅读器可读 URL/title/control |
| C-09 | 历史按钮 | capabilities 正确 | 不可用时禁用 |
| C-10 | dialog | dialog 状态可见可关闭 | 不挂死 |

## D. Skill / 模型行为

| ID | 判据 | 正常样本 | 反向样本 |
|---|---|---|---|
| S-01 | skill 注册 | skills.list 包含 agent-browser | skills 服务缺失时插件不崩 |
| S-02 | 描述预算 | <=500，model-invocable | 不与现有 skill 撞车 |
| S-03 | 触发 | URL/live/visual/browser interaction 排第 1 | 普通知识/静态文本不触发 |
| S-04 | 标准序列 | status→open→snapshot→action | 不 click before snapshot |
| S-05 | 临时截图 | persist=false→read_image | 不声称看过过期/未读图 |
| S-06 | stale 恢复 | 新 binding 重试一次 | 不重复 stale call |
| S-07 | takeover | 结束 turn、等待 resume | 不冒充 agent control |
| S-08 | 审批失败 | 停止并报告稳定 code | 不循环重试/改 URL 绕过 |
| S-09 | 真实模型 | 中性 URL 任务主动调用 | 静态文本走 read_page、知识任务不过触发 |

## E. 生产与清理

- `npm run check` exit 0。
- Tools/Client/Host 全量测试通过。
- 真实 Chromium 安全/多窗口/资源测试通过。
- 生产版本 0.2.0，安装字节与 tarball 一致。
- `--dump-config` exit 0，Host HTTP 401。
- 无屏幕/前台操作、无 Host 重启、无跨会话中断。
- 临时探针、staging 工具、浏览器进程、截图 spool 清理完毕。
