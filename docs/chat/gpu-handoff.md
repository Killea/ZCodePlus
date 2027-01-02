# 本地 GPU 交接与单会话授权

适用范围是装有交接助手的 Linux 本机。每个系统用户的这套模型服务有一份持久授权，初始无人授权。已有主会话在 Composer 上方显式启用，空闲时可关闭。切换会话、重开窗口、作业完成均不转移授权。其他会话展示占用并标出持有者标题，可一键跳回持有者会话去关闭授权；持有者已删除时，其他会话可直接解除这份空闲授权。运行或恢复期间禁止更换，恢复失败保留现场，原会话可以重试。本机有完整 shell 权限的程序仍能直接访问 Llamaze，交接授权的边界是受管操作，不构成同一 OS 用户内部的安全沙箱。

## 状态与接口

```mermaid
sequenceDiagram
    participant UI as SessionPane
    participant H as Local Host / SystemService
    participant G as GPU 交接助手
    participant Z as ZCode Bash
    participant M as Llamaze / ninfer
    UI->>H: 查询或指定当前会话启用/关闭/重试
    H->>G: 固定操作，校验版本和会话
    G->>G: 独占文件锁，原子发布授权状态
    Z->>G: Pre 检查会话，签发一次性作业票据
    Note over Z: 用户权限通过后才执行包装器
    Z->>G: 包装器启动独立 guardian，再校验票据、授权、会话和独占锁
    G->>M: 记录实例，停止，确认显存
    G->>Z: 允许子 shell 执行作业
    Z->>G: 作业退出码或父进程断开
    G->>M: 恢复并核验目标模型
    G-->>Z: 对应作业结束，解除同步 Post 等待
    H-->>UI: 投影就绪或失败
```

- 助手唯一写者。私有目录 `~/.config/zcode-gpu-handoff/state`，`control.json` 原子替换，`control.lock` 为 Linux flock。会话 ID 来自 CLI，机器级授权只允许本地唯一 session。界面以 workspaceIdentity.trim() 或 workspacePath 加 session 作为组件身份，换会话丢弃迟到响应。工作目录可变，不用 cwd 授权。状态只投影阶段、起始时间、是否属于当前会话、版本和有限错误分类，禁止向其他会话返回命令或环境。例外是其他会话阶段额外投影持有者会话 ID 与交接进行中标志（handoffActive 及起始时间）：只用于本机目录树解析标题、跳转和等待提示，不含命令、环境或路径。
- `ISystemService.gpuHandoff` 仅本机 Desktop Host 允许更改。桌面已有可写主会话显示操作，远程工作区、草稿、子会话、只读和未安装环境隐藏。手机 attachment 只读复用同一 Host 的状态，无第二份队列。保留 desktop-continuous 与 web-remote-replayable 的既有消息语义，不改协议、数据库或主进程。显示正在释放、作业运行、恢复模型、失败及耗时。用户显式授权，后台命令不能主动启用。
- 定位持有者。其他会话阶段用持有者 ID 在项目目录树里解析会话（归档会话仍在树中，可定位已进历史的持有者），解析到则显示「前往：<标题>」，点击经 `requestTaskNavigation` 交给既有导航 owner，不另开导航路径；目标 workspace 未开 tab 时按侧栏点击同一规则补开。解析不到或没有目录 owner 时显示「授权会话已删除」，桌面可写会话提供解除按钮。解除走 `release-orphan`：Host 以持有者名义、带当前版本调用助手 `control disable`，助手代码和 owner 校验不变，忙时仍拒绝；Host 只在请求携带的持有者 ID 与 `control.json` 当前持有者一致且版本一致时转发，持有者刚换人则失败。信任模型是 Host 为所有会话共用的可信写者，等价于任意本机桌面会话可解除一份空闲授权；手机只读形态无此按钮。
- 卸载期间其他会话保活。模型被交接卸载后，所有会话的模型请求都被拒绝；适配层默认重试 10 次（累计约 6 分钟），长作业会耗尽并让这些会话失败。判定看系统是否真的处于被驱动的交接中：`control.json` 阶段为 releasing、running 或 restoring 且记录的 guardian 存活（或无 guardian 记录）时，所有会话的模型请求拿 `HandoffHold` 预算——重试次数无上限，失败分类沿用默认表（真错误仍在默认次数内失败，不把 429、5xx 等变成无限重试）。每次重试前重读状态，不冻结在请求开始时，因此请求先开始、交接后发生同样被覆盖；交接结束回到默认上限。恢复失败（failed）不算交接中，沿用默认重试，由面板提示用户介入；阶段卡在交接中取值但记录的 guardian 已死（主机重启或异常退出留下遗留记录）时同样不算交接中——判定核对 guardian 存活（/proc starttime + boot_id，与持有者侧 lost 检查同语义），适配层与 core 等待回归默认语义，bystander 投影同样不发 handoffActive，避免所有会话无限等待。带 `SingleAttempt` 的远程加速卡请求与本地 GPU 无关，优先级更高，不被覆盖。状态事件标注交接中，界面显示「GPU handoff 中，模型恢复后自动继续」而不是重试计数，手机只读形态同样显示。流式输出中途卸载同样发生（持有者作业执行期间其他会话可能在流中）：交接中时 core 流恢复对到达它的模型错误一律等待——丢弃未提交输出（或结算已接受工具）后重发，不占 stream recovery 预算、不发 StreamRecovery 事件；无未提交输出（引擎在任何内容前停机，含子代理首轮即被打断）时同样复位 turn 状态后重发，不产生 discarded 记录；子代理派生的 child runtime 继承同一传播，Agent 工具下的子会话与主会话同语义等待恢复；重发请求的连接等待由适配层 HandoffHold 承担，模型恢复后 turn 一并继续，等待期间不再按错误分类直接失败。其他会话在交接进行中显示与持有者一致的橙色等待状态（快照投影 handoffActive），而不是隐藏面板。
- 生命周期以每次交接的随机 ID 区分，预处理只为获授权的 Bash 签发短期票据，执行阶段复核授权代次。未批准和过期请求不会停服。包装器使用独立 Bash 运行前台脚本和管道，保留退出码；不向外传播 cd，不支持自行脱离进程的守护作业。工具转后台时，匹配会话、工具和票据的同步 Post 等待作业与模型恢复，其他工具立即返回。Post 的独立超时为 24 天，超过此限不承诺自动延续推理。终止回合可取消等待，独立恢复仍继续。
- Guardian 持有整个交接锁，作业没有硬时长上限。模型操作前记录恢复责任；停止超时、显存不明、取消及包装器消失均走恢复。恢复前确认原端口、模型身份及健康，优先 GUI，备用只用本次确认过的本地程序和允许的环境，不批量杀进程。备用直接启动按引擎签名识别：ninfer-serve（`--model-id`）、basalt（python `-m serve.server`，`--alias`）、llama-server（`--alias`）——端口与 id 必须与当前实例一致、argv 无密钥类参数、exe 为绝对路径且与 argv[0] 相同；签名不命中只走 GUI `/start`，不直接 spawn。未知引擎不影响主路径。恢复耗尽时保留失败状态并允许显式重试。主机重启或 guardian 自身异常退出后，锁随进程释放，遗留记录须核对存活进程再重试。
- 入口关系为 SessionPane → useSystemService → 本机 ISystemService → 固定助手；外部 hooks → 作业票据 → guardian。必须检查授权、权限等待、后台回合与恢复，普通 Bash、全局重试、会话索引和远程执行保持隔离。无 codegraph 索引，按源码引用追踪两层。现有工具超时及取消语义见 CLI tool spec。安装、命令和回归见 scripts/gpu-handoff。
- 验收 GPU01 到 GPU05 见会话用例目录。延迟、取消、并发和错误响应采用临时 HOME 与回环模拟服务。真实长作业和故障注入单独验收，不在真实用户模型上自动执行。

## 安装及操作

在仓库根目录用稳定的 Node 22.22 或 24 执行 `node scripts/gpu-handoff/install.mjs`。依赖 Linux procfs、util-linux flock、Bash 和 nvidia-smi。仅对当前系统用户的单 GPU 有效。安装程序保留无关 hooks，把旧配置存入私有备份；已禁用的全局 hooks 不会被自动打开。已有运行时重启后加载新配置。服务要求回环控制 API、健康检查和模型列表，默认 8910 起探测，模型端口 8080。L2 直接启动按引擎签名识别（ninfer-serve、basalt 的 python `-m serve.server`、llama-server），签名不命中时仅走 GUI，GUI 重新接管前不开始新交接。

1. 在已有主会话启用，下一条用户消息会携带作业约定。终端备用命令为 `gpu-handoff enable <session-id>`。
2. 让 Agent 调用 `gpu-run python generate.py`，或 `gpu-run bash -c 'first.sh && second.sh'`。审批票据 15 分钟有效，超时重发。普通命令不会启动或停止模型。
3. `gpu-handoff status` 查询模型和授权，`gpu-handoff resume` 重试未完成恢复，`gpu-handoff release` 仅空闲解除。禁止在 Agent 内使用这些写命令。旧的无条件 pause/resume 已移除。未授权、失效配置和损坏状态拒绝启动。请勿删除运行中的锁文件。
4. `GPU_CLI_TEST=1 node --import tsx --test scripts/gpu-handoff/handoff.test.mjs` 在已有 CLI 产物上验证真实执行器及模拟服务。浏览器用例为 `node scripts/gpu-handoff/panel.browser.mjs`，可通过 CHROME_BIN 指向 Chrome。它只使用合成状态，不触及模型。

停服和重载预算独立。恢复默认先尝试 225 秒，继续守护 420 秒，两段由同一个进程持锁。正常完成保留作业退出码，未能开始返回 125，恢复失败会保留失败面板。作业期间若用户手动改动 GUI 目标，助手不会替用户恢复成另一个模型。进程环境仅保留直接启动必要的白名单，活动记录在成功恢复时清除启动信息；日志按 5 MiB 滚动，作业票据仅保存命令摘要和状态。
