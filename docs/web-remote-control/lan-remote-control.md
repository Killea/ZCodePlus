# 局域网远程控制（LAN Remote Control）

> 状态：设计稿，待评审。本文是 LAN 直连远控的产品规则、状态所有者、接口与验收场景的唯一来源；实现前如有出入以本文修订为准。
>
> 关联文档：[远控架构](./web-remote-control-architecture.md)、[Relay V2 契约](./relay-v2-pairing.md)、[任务实时同步](./task-realtime-sync.md)、[输入队列](../web-remote-control-task-command-queue.md)、[进程边界](../agents/runtime-boundaries.md)。

## 1. 背景与决策

桌面端已有基于外部 relay 的手机远程控制。LAN 直连在同一局域网内提供不依赖互联网、不依赖 ZCode 账号的另一条传输路径。本设计基于以下已确认产品决策：

| 决策点       | 结论                                             |
| ------------ | ------------------------------------------------ |
| 离线模型     | 完全离线扫码直连；运行期不访问任何外部服务       |
| 第一版能力   | 与中继远控完全一致（transport parity），不扩大 RPC allowlist、不改变手机 UI 门禁 |
| 入口形式     | 在现有手机远控图标旁新增独立 LAN 图标，点击打开 LAN 专属弹窗（二维码 + 可复制地址/端口） |
| 配对安全模型 | 扫码即连、会话期内持续有效；无桌面端二次确认，不区分首次/重连 |

“扫码即连每次有效”意味着：持有当前二维码/链接的任何人都能在会话存活期内连接。二维码内容是高熵随机密钥，安全边界依赖以下组合控制（§8），不接受时用户应不开启 LAN 远控或及时停止/刷新。

## 2. 目标与非目标

### 2.1 目标

- 桌面左侧栏新增独立 LAN 远控图标；弹窗内展示二维码、局域网地址与端口，地址和完整链接均可复制。
- 手机与电脑在同一局域网时，浏览器扫码直连，无需互联网、无需登录。
- 连接后手机端能力、界面、实时恢复语义与现有中继远控完全一致。
- 中继远控现有行为零回归；同窗口两条路径互斥（§5.4），用户可任选其一。

### 2.2 非目标（第一版）

- 不扩大手机端 RPC allowlist，不开放 Automations、插件市场、扩展导航等被门禁隐藏的入口；LAN 增强能力 profile 是后续独立规格。
- 不改 `clientMode`：手机仍是 `web-remote-replayable`，不使用 `desktop-continuous`。
- 不做 TLS/加密传输（LAN 明文威胁模型见 §8.4）；不做桌面端配对确认；不做设备信任列表持久化。
- 不做 mDNS/主机名发现、固定端口设置、多手机同时连接、开机/启动自恢复（§5.5）。
- 不做公网访问、NAT 穿透；跨网段/访客网络不可达属于使用环境限制，不在产品内兜底。
- 不复用 `packages/server` 的 `/ws` 直接暴露服务（理由见远控架构分析：那是 standalone server 的服务面，不含 workspace bridge/terminal owner/attachment 生命周期与手机 allowlist）。

## 3. 总体架构

LAN server 是 Desktop Main 内的“本地虚拟 relay”：对手机端讲 Relay V2 的 terminal-facing 子集，对上复用远控 manager 的全部 app payload 路由。除传输方向反转（手机主动连入）外，业务链路与中继远控完全一致。

```text
┌──────────────────────────── Desktop ────────────────────────────┐
│ Renderer                                                        │
│  └─ LAN 图标 → LanRemoteControlDialog（QR/地址/端口/状态）       │
│       │ IPC（authorize → start，复用票据模式）                   │
│ Main Process                                                    │
│  └─ WebRemoteControlManager                                     │
│       ├─ LAN runtime（kind:"lan"，与 relay runtime 互斥）        │
│       │    └─ LanRemoteControlServer（本规格新增）               │
│       │         ├─ HTTP：静态页面 /remote/v4 + SPA fallback      │
│       │         └─ WS：/api/v1/remote/ws2（Relay V2 子集）       │
│       │    └─ LanDeviceTransport implements                      │
│       │         WebRemoteControlDeviceTransportLike              │
│       ├─ routePayload / bridge-open / rpc-frame adapter（复用）  │
│       └─ attachWorkspaceHost（复用）                             │
│ Window Host                                                     │
│  └─ attachment(clientMode=web-remote-replayable) → 同一 CLI      │
└──────────────────────────────────────────────────────────────────┘
              ▲ HTTP GET 页面            ▲ WS data(payload)
              │                          │
┌─────────────┴───────────────────────────┴────────────────────────┐
│ 手机浏览器（同一局域网，无互联网依赖）                            │
│  http://<lan-ip>:<port>/remote/v4?lan=1&sid=…&lt=…               │
│  └─ LAN admission 分支（跳过 OAuth/设备列表）                     │
│  └─ WebRemoteControlTerminalTransport（复用，零修改目标）         │
│       relayWsUrl = ws://<lan-ip>:<port>/api/v1/remote/ws2        │
│       getToken = 常量（QR 中的 lt）                               │
└───────────────────────────────────────────────────────────────────┘
```

关键复用点（实现不得绕过）：

- `WebRemoteControlDeviceTransportLike`（`packages/desktop/src/main/webRemoteControlManager.ts`）：manager 只依赖 `start/sendPayload/sendPayloadResult/measurePayloadBytes/dispose` 与事件回调，LAN transport 实现同一形状即可接入全部既有路由。
- 手机端 `resolveExternalRelayWsUrl()` 以 `window.location.origin` 推导 `/api/v1/remote/ws2`；页面由 LAN server 同源提供时该地址天然正确，手机 transport **零修改**。
- 页面路径继续用 `/remote/v4`：`isWebRemoteControlRoute()` 与版本 guard 的现有路径判断全部命中，QR 中 `app_version` 与桌面同构建，永远不会触发版本跳转。
- serializer 产出的 `{type:"data", payload, client_ts}` 信封两侧一致（`WebRemoteControlRelayPayloadSerializer`），LAN server 只做解析校验与透传，不理解业务语义。

## 4. 状态所有者

| 状态                                   | 唯一所有者                        | 说明 |
| -------------------------------------- | --------------------------------- | ---- |
| LAN 会话 SID / 配对 token              | Main 的 LAN runtime               | 内存态，随 stop/窗口关闭销毁；不落盘 |
| 监听 socket / 端口 / 终端连接          | `LanRemoteControlServer`          | per-window 实例，manager 通过 transport 间持有 |
| task/session/queue/snapshot/stream     | CLI runtime（不变）               | 禁止下沉到 Main 或 LAN server |
| replayable 订阅、seq、ack、背压        | Window Host attachment（不变）    | 与中继路径完全同一实现 |
| 手机端重连/挂起/恢复状态机             | 手机 `WebRemoteControlTerminalTransport`（不变） | LAN server 只需正确回答 pair_status |
| 地址候选列表                           | Main 的网卡枚举工具               | 启动与手动刷新时重新枚举，不做长缓存 |
| 手机端 view state / task view          | 既有 manager runtime 字段（复用） | 与传输无关，行为不变 |

LAN server 与 Main 只允许做：鉴权、配对、心跳应答、`data` 透传、静态文件服务。禁止持有任务队列、快照、业务状态——与外部 relay 同一约束。

## 5. Desktop Main 设计

### 5.1 `LanRemoteControlServer`

位置：`packages/desktop/src/main/lan-remote-control/`（新建受管模块，含 `module.ts`，按 architecture-governance 登记）。用 `node:http` + `ws`（`ws` 已是 desktop 生产依赖），不引入 Hono。

```ts
interface LanRemoteControlServerOptions {
  staticRoot: string;            // 见 §7 打包
  session: LanSession;           // { sid, token, mid, meta }
  logger: Logger;
  onTerminalPaired(info: LanTerminalInfo): void;
  onTerminalUnpaired(): void;
  onPayload(payload: unknown): void;        // 已解包的 data.payload，原样上抛
  onRawFrame(bytes: number): void;          // 仅诊断计数
}
interface LanRemoteControlServer {
  start(): Promise<{ port: number; addresses: LanAddress[] }>;
  sendData(payload: unknown): boolean;      // 包装为 {type:"data",payload,server_ts}
  sendError(code: RelayErrorCode, message?: string): void;
  refreshSession(session: LanSession): void; // 刷新二维码：旧 token 立即失效，当前终端断开
  stop(): Promise<void>;
}
```

**HTTP 行为**：

- `GET /remote/v4`、`/remote/v4/` 及 SPA fallback → `staticRoot/index.html`，`Cache-Control: no-cache`。
- 静态资源按扩展名 MIME 表服务，`Cache-Control: public, max-age=31536000, immutable`（Vite 产物文件名带 hash）。
- 不服务 `*.map`；拒绝路径穿越（resolve 后必须仍在 staticRoot 内）；无目录列表；未知路径 404。
- 响应头加 `X-Content-Type-Options: nosniff`。不提供任何 `/api/*` 写接口；本规格下 HTTP 面只有静态文件。
- 静态页面本身不是敏感资产（公开客户端代码），HTTP 面不要求鉴权；数据面鉴权全部在 WS 入口（§5.2）。

**监听策略**：

- `server.listen(0, "0.0.0.0")`：端口由内核分配（免疫占用冲突），启动后读取实际端口展示。IPv4 优先；IPv6 不做第一版目标。
- per-window 一个实例；多窗口各自随机端口，二维码互不干扰。
- 只在 start 时监听；stop、窗口关闭、app quit 时 close 并 terminate 所有 WS。不做 app 启动自恢复（§5.5）。

### 5.2 WS 端点 `/api/v1/remote/ws2`（Relay V2 terminal-facing 子集）

升级前校验（失败一律 401 关闭，不给原因明细）：

1. `token` 查询参数存在且与当前 session token 常量时间相等（`crypto.timingSafeEqual`）；
2. `mid` 参数存在时与本机 MID 一致；
3. 远端地址为私网/链路本地范围（§8.2）。

升级后只接受 JSON 文本，单消息上限沿用 `WEB_REMOTE_CONTROL_RPC_TRANSPORT_LIMITS.maxPhysicalFrameBytes`（1 MiB）。状态机：

```text
upgrade 通过
  → 等待 auth_init（超时 15s 未收到则关闭）
  → auth_init.device_sid !== session.sid → 发送 error AUTH_FAILED 并关闭
  → 合法：
      若已有 paired 终端 → 向旧终端发 error KICKED 并关闭（最新连接获胜，与 relay 语义一致）
      回复 auth_ack{ device_sid, terminal_sid: <新随机id>, pair_status: "matched" }
      回调 onTerminalPaired
pair_status_query → 回复 pair_status_ack{ terminal_sid, pair_status: "matched", server_ts }
data → 校验 envelope 后原样回调 onPayload(payload)（不理解 payload 业务 schema）
socket close/error → 回调 onTerminalUnpaired
```

桌面停止/刷新时：先向当前终端发 `error DEVICE_OFFLINE`（停止）或直接断开（刷新 token），再 close。`INTERNAL`/`WRONG_PARAM` 不使用；`AUTH_FAILED`/`KICKED`/`DEVICE_OFFLINE` 覆盖全部需要的终端语义——手机 transport 对这三者有现成的重连/失败处理。

`auth_init` 中手机上报的 `meta`（platform/version/name）原样记入 `LanTerminalInfo`，用于桌面弹窗“已连接设备”展示；不进入信任决策。

### 5.3 `LanDeviceTransport`（manager 侧适配器）

实现 `WebRemoteControlDeviceTransportLike`，是 server 与 manager 之间的形状适配，不含业务逻辑：

| manager 期望                | LAN 实现                                                            |
| --------------------------- | ------------------------------------------------------------------- |
| `start()`                   | 启动 server；成功后 `onStateChange("waiting_terminal")`             |
| `onStateChange` 语义        | listening 无终端 → `waiting_terminal`；终端 paired → `paired`；终端断开 → 回到 `waiting_terminal`（不进入 error/reconnect，服务器本身没有“重连”概念） |
| `sendPayload` / `sendPayloadResult` | 复用 `WebRemoteControlRelayPayloadSerializer` 测量与序列化；无 paired 终端返回 `unavailable`；oversize 返回 `oversize`；否则 `server.sendData` |
| `measurePayloadBytes`       | 同一 serializer                                                     |
| `onPayload` 上行            | server 回调 → `parseWebRemoteControlAppPayload` → 命中上抛，未命中走 `onUnrecognizedPayload`；`rpc-frame`/`rpc-frame-ack` 候选先走 `onRawTransportPayload`（与 device transport 相同顺序） |
| `onSendReady`               | 每次终端新 paired 时发 `{kind:"reconnected-socket"}`，驱动 manager flush 缓冲、重放未 ACK 帧、重新请求 mobile task view |
| `onError`                   | 仅 server 启动失败/监听异常时触发（映射 `relay-unavailable`）；终端断开不是 error |
| `dispose()`                 | `server.stop()`                                                     |

心跳不需要主动发起：pair_status_query 是手机端心跳驱动，server 应答即满足两侧 `WebRemoteControlV2Heartbeat` 的 ACK 期限。桌面侧 device transport 的心跳在 LAN 实现中无意义（没有远端的 desktop 要探测），不实现。

### 5.4 manager 集成与互斥

`createWebRemoteControlManager` 新增 `startLan(windowId, context)` / IPC 三件套（authorize/startAuthorized/status 复用同一票据模式）。实现要点：

- `startLan` 开头调用同一个 `stopWindowRuntime(windowId, "lan-replace")`：**同一窗口 relay 与 LAN 互斥**，后启动者替换先启动者。第一版不支持双通道并存（runtime map、terminal owner、attachment 都按窗口单实例设计，并存需要额外规格）。
- LAN runtime 复用 `WindowControlRuntime` 形状，加 `kind: "lan" | "relay"` 判别字段。`routePayload`、bridge open/recovery、terminal owner、mobile view state、workspace list push 等全部共享现有闭包，不复制实现。
- LAN 不走的 relay-only 路径：登录/JWT 读取、设备注册、deviceStorage、startup restore、mobile push 通知、`auth-required` 状态。这些代码分支按 `runtime.kind === "relay"` 保护，不允许在 LAN runtime 上触发。
- QR URL 在 transport 首次进入 `waiting_terminal` 时生成（此时端口已知）：

```text
http://<primary-ip>:<port>/remote/v4
  ?lan=1
  &sid=<lan-session-sid>
  &mid=<device-mid>
  &name=<device-name>
  &app_version=<app-version>
  &lt=<session-token>
```

- `sid` 格式 `lan-<uuid4>`（满足 relay schema 的 128 字符/字节限制）；`token` 为 16 随机字节 Base64URL 无填充 22 字符（与 relay token 同形，便于复用校验正则应对方）。
- `buildWebRemoteControlExternalQrUrl` 不支持 `lan`/`lt` 参数；新增 `buildLanRemoteControlQrUrl` 于 shared，不复用/不修改 relay 契约函数。
- 刷新二维码动作：重新生成 `sid`+`token`，调用 `server.refreshSession`，旧终端被断开且旧链接立即失效；新 QR 通过 status 推给弹窗。

### 5.5 生命周期与恢复

- **不做启动自恢复**：app 重启后 LAN server 不会自动监听。监听端口是攻击面，必须有当次会话内的显式用户操作。与中继的 startup restore 语义刻意不同，弹窗文案需体现。
- 电脑休眠/唤醒：server 监听不中断；手机 WS 断开后按既有重连状态机用同一 URL 重连（token 会话期内仍有效）。
- 网络切换/IP 变化：旧 IP 不可达属于使用环境限制；弹窗提供“刷新地址”重新枚举网卡并重建 QR（session 不变时端口不变；若网卡全失联地址列表为空则提示检查网络）。不做自动接口跟踪（第一版）。
- 窗口关闭/app quit：server 随 runtime dispose 关闭，终端收到 `DEVICE_OFFLINE` 或连接断开，手机端按既有逻辑显示“电脑端离线”。

## 6. 手机端（packages/web）设计

### 6.1 LAN admission 分支

`bootstrapWebApp()` 在路由判定后、创建/使用 `WebRemoteControlEntry` 之前检测：

```text
isWebRemoteControlRoute() && searchParams.get("lan") === "1"
  → bootstrapLanWebRemoteControl()
```

`bootstrapLanWebRemoteControl` 的职责仅限于组装一个与 relay 形状相同的 `WebRemoteControlEntryConnection` 并复用既有大闭环：

```ts
const params = parseLanRemoteControlQrParams(window.location); // sid/mid/name/appVersion/lt 严格校验
if (!params) → 渲染 failure{ reason: "invalid-mobile-connection" }
bootstrapExternalRelayWebRemoteControl({
  params: { deviceSid: params.sid, deviceMid: params.mid, deviceName: params.name, appVersion: params.appVersion },
  signal: ownAbortController.signal,
  getToken: async () => params.lt,        // 常量；重连用同一 token（扫码即连每次有效的直接语义）
  onPaired: () => {},
  onFailure: (failure) => renderWebRemoteControlFailure(failure),
});
```

复用点与零修改验证：

- `relayWsUrl`：`resolveExternalRelayWsUrl()` 从 `window.location.origin` 推出 `ws://<lan-ip>:<port>/api/v1/remote/ws2`，与 §5.2 对齐。
- 版本 guard：路径就是 `/remote/v4`，QR 内 `app_version` 与桌面同构建，`url.searchParams.get("app_version") !== version` 恒假，不触发跳转。
- bootstrap/bridge/recovery/terminal owner/heartbeat/suspend 全套逻辑不感知传输差异。

需要的两处小重构（必须在 spec 中显式登记）：

1. `bootstrapExternalRelayWebRemoteControl` 内 `deviceNavigation.chooseOtherDevice` 当前闭包调用 `remoteEntry.chooseOtherDevice()`。抽取为连接级注入（如 `connection.chooseOtherDevice` 或第二个参数 hooks）；LAN 分支注入“显示重新扫码指引的失败页”（LAN 没有设备列表，唯一设备就是当前电脑）。中继路径行为不变。
2. `WebRemoteControlEntry` 不经修改、不被 LAN 使用；`lan=1` 分支在 entry 之外短路，保证 OAuth/JWT/设备列表逻辑不被 LAN 触碰。

`parseLanRemoteControlQrParams`（新增于 `packages/web/src/web-remote-control`，schema 放 shared）：

```text
lan === "1" 且 sid/lt 非空才有效；
sid ≤ 128 字节、lt 匹配 ^[A-Za-z0-9_-]{21}[AQgw]$；
hash/t 存在（V1 遗留）→ null；
任一校验失败 → null → invalid-mobile-connection 失败页
```

### 6.2 localStorage 与客户端 id

`seedStableWebRemoteControlClientId(deviceSid)` 按 SID 隔离，LAN 每次刷新二维码会产生新 SID，等价于一台“新设备”：草稿作用域/已读位置等按 SID 隔离的偏好不跨刷新继承。这是可接受的刻意语义（避免旧 SID 状态污染新会话），文档化即可。

### 6.3 离线边界

LAN 模式下页面运行期不发起任何外部请求。需要审计并登记的例外：

- 登录/OAuth 链路在 LAN 分支根本不进入；
- `createWebRemoteControlDeviceClient/token` 不被 LAN 调用；
- bridge 建立后的服务调用全部走 WS RPC 到桌面 Host，不经互联网；
- 若个别 UI（如反馈、clientConfig 直连 HTTP）在 web 平台实现里硬编码外部 endpoint，LAN 会话中这些功能允许静默降级，但不得阻塞聊天主链路；实现阶段用断网环境验证并列出实际清单。

## 7. 静态资源构建与打包

### 7.1 构建链

新增 desktop 脚本 `prepare:remote-web-assets`（接入 `prepare:runtime-assets` 链）：

```text
pnpm --dir packages/web build（ZCODE_ENV 与桌面产品环境一致）
  → 校验 dist/index.html 存在
  → 复制 dist 到 packages/desktop/resources/remote-web/（排除 *.map）
  → 生成 manifest.json（版本/构建时间/文件数/sha256 摘要）供打包校验
```

`electron-builder.config.js` 的 `extraResources` 增加：

```text
{ from: "resources/remote-web", to: "remote-web", filter: ["**/*", "!**/*.map"] }
```

运行时解析：packaged → `process.resourcesPath/remote-web`；dev → 仓库 `packages/web/dist`（需先构建一次），并支持 `ZCODE_LAN_REMOTE_WEB_ROOT` 显式覆盖。staticRoot 缺失/无 index.html 时 LAN 功能在 UI 标记不可用并给出构建提示，不崩溃。

### 7.2 体积与内容约束

- 现状参考：web dist 非 map 文件约 47MB 未压缩（含全部懒加载 chunk）。asar/安装包内为压缩或按文件存储，需在 `audit:bundle-size` 中登记体积预算并实测增量；超出预算时先做依赖瘦身，再考虑 remote-only entry 拆分（后续优化，非第一版阻塞项）。
- 产物不含 sourcemap 引用；`.map` 不进入包。
- 手机浏览器只需加载 entry chunk + 按需懒加载，LAN 带宽下首屏可接受；不以未压缩总量评估运行时性能。

## 8. 安全规则

### 8.1 鉴权与密钥

- token：16 随机字节（`crypto.randomBytes`）Base64URL 无填充，128 bit 熵；常量时间比较。
- token/sid 只在内存持有，不落盘、不进日志、不进埋点；WS URL、QR URL 整体不打印（现有 relay 日志规则同样适用）。
- 二维码刷新/停止即旧 token 失效；无 paired 终端时 token 无法被在线爆破以外的手段利用——叠加 §8.2 与失败即关闭策略，认证错误不返回差异信息、每次失败后关闭连接，限制在线爆破速率（可选：连续 5 次 AUTH_FAILED 后该 remote address 60s 内直接拒绝升级，第一版实现此项，成本极低）。

### 8.2 监听面

- 仅接受私网远端地址：RFC1918（10/8、172.16/12、192.168/16）、链路本地（169.254/16）、CGNAT（100.64/10）、IPv6 ULA/link-local（fc00::/7、fe80::/10，第一版 IPv6 仅顺带支持不承诺）。非私网 remote address 的 TCP 连接直接关闭。
- 绑定 `0.0.0.0` 是为了手机可达性；不做逐接口绑定（多网卡选择复杂且收益低）。
- HTTP 面只有静态文件；WS 是唯一数据入口。 server 不暴露任何文件读写/命令执行 HTTP API。

### 8.3 能力面

- attachment clientMode 恒为 `web-remote-replayable`；RPC allowlist、McpSync 方法级 scope、ConversationShare 只读、credential recovery 仅 local-desktop、ProviderProvisioningTarget 不暴露等现有约束**逐字继承**，LAN 不提供任何绕过。
- 手机端 UI 门禁（Automations/插件市场/扩展导航隐藏等）与中继一致；`isWebRemoteControl` 语义不区分传输。

### 8.4 明文威胁模型（必须在弹窗文案中告知）

LAN 使用 HTTP/WS 明文。同一局域网内的被动监听者理论上可以观察通信内容（包括对话文本、全局记忆内容）；持有二维码者可以在会话期内控制电脑。因此：

- 弹窗固定提示“仅在可信的局域网内使用”；
- 提供显著的停止按钮与刷新二维码按钮；
- server 不持久化任何信任关系，停止即全部失效。

不实现 TLS 的原因记录：自签证书在手机浏览器产生不可跳过的警告/需要手动安装 CA，体验不可接受；应用层加密是后续可选增强，不在第一版。

## 9. Desktop UI 设计

### 9.1 入口

`WorkspaceSidebarFooter` 在现有 `WorkspaceWebRemoteControlTrigger` 旁新增 `WorkspaceLanRemoteControlTrigger`（`packages/ui/src/` 新组件，遵循 DESIGN.md 与 packages/ui/AGENTS.md）：

- 图标：`MonitorSmartphone`（ lucide 已有，语义=电脑+手机直连）或 `Wifi`；实现时按 DESIGN.md 对比后确定，两图标都先出视觉稿。
- 状态色复用现有 trigger 语义：idle=subtle、waiting/listening=warning、connected=success、error=destructive。
- 与中继触发器互相可见对方状态：中继会话存在时 LAN 图标提示“启动将停止互联网中转会话”（互斥规则 §5.4），反向同理。提示在弹窗确认，不做系统级确认框。
- feature gate：复用 `WebRemoteControlFeatureProvider` 的总开关，LAN 不独立加设置项（自编译场景）；provider 未来若拆分再拆。

### 9.2 `LanRemoteControlDialog`

布局（桌面宽度自适应，遵循现有 WebRemoteControlDialog 模式）：

```text
┌──────────────────────────────────────┐
│ 局域网远程控制                        │
│ ┌──────────┐  状态徽章：等待连接/已连接│
│ │   QR     │  手机扫码即可直连        │
│ │  二维码  │  仅可信局域网使用        │
│ └──────────┘                         │
│ 地址：192.168.1.23   端口：51234      │
│ [复制链接] [复制地址]                 │
│ 其他地址：10.8.0.2（VPN）…（可折叠）  │
│ 已连接设备：iPhone / mobile-browser   │
│ [刷新二维码] [停止]                   │
└──────────────────────────────────────┘
```

- 打开弹窗即触发 start（复用票据 IPC）；已有同目标会话时复用，与中继弹窗同模式。
- 状态 1s 轮询复用现有模式；`mobileConnected`/`mobileDeviceInfo` 来自 runtime status。
- 复制链接复制完整 QR URL；复制地址复制 `ip:port`；toast 反馈。
- “其他地址”按 §9.3 排序全部列出可单独复制，帮助多网卡/VPN 场景。
- i18n：`lanRemoteControl.*` 键，zh-CN/en-US 必须，其他语言按仓库惯例后补或回落。

### 9.3 地址枚举与排序

Main 新增 `lanAddressEnumerator`（node `os.networkInterfaces()`，desktop 目前无此工具，为零新增）：

- 仅 `IPv4`、非 internal、up 状态接口；
- 私网/CGNAT/链路本地地址入选；
- 排序：以 `en/wl/eth` 等物理接口前缀优先，`utun/tun/ppp`（VPN）、`docker/vbox/vmnet/veth/lo` 类名称降权；同优先级按字典序稳定；
- 第一个为 QR primary，其余进“其他地址”；
- 启动与手动刷新时实时枚举，无缓存；空列表时状态 error=“未发现可用局域网地址”。

### 9.4 IPC / platform 契约

`packages/shared/src/platform.ts` 增加（zod strict schema）：

```ts
startLanRemoteControl(context: WebRemoteControlContext): Promise<LanRemoteControlStartResult>
stopLanRemoteControl(): Promise<void>
getLanRemoteControlStatus(): Promise<LanRemoteControlStatus>
refreshLanRemoteControlQr(): Promise<void>
```

`LanRemoteControlStatus`（shared 新类型，独立于 relay 的 `WebRemoteControlStatus`，不混用字段）：

```ts
{
  status: "idle" | "starting" | "running" | "active" | "error" | "unavailable";
  qrUrl?: string; connectUrl?: string;
  addresses: { address: string; port: number; primary: boolean; interfaceName: string }[];
  port?: number;
  mobileConnected?: boolean;
  mobileDeviceInfo?: WebRemoteControlMobileDeviceInfo;   // 复用类型，纯展示
  workspacePath/workspaceIdentity/remoteSessionId/initialTaskId?: …;
  failure?: { reason: "relay-unavailable" | "no-lan-address" | "unexpected-error"; message?: string };
}
```

preload `window.zcode` 增加对应方法，payload 全部 zod 校验；renderer 经 `desktopPlatform` 注入，`IPlatformService` 方法为可选（web 平台不实现）。

## 10. 事件顺序

### 10.1 启动与配对

```text
用户点击 LAN 图标
 → renderer: authorizeStart → main 票据（30s TTL，绑定 window+workspaceKey）
 → main.startLan: stopWindowRuntime("lan-replace")         // 与中继互斥
 → new LanSession{sid, token}（内存）
 → LanRemoteControlServer.listen(0, "0.0.0.0")
 → 枚举网卡 → QR URL → status running(waiting) → 弹窗渲染
手机扫码 → GET /remote/v4?lan=1… → 静态页
 → 页面 lan 分支 → WS /api/v1/remote/ws2?token&lt>
 → server 校验 token/mid/私网 → auth_init(sid) 校验
 → auth_ack(matched) → transport "paired"
 → manager onSendReady → flush 缓冲 / 重新请求 mobile task view
 → 手机 bootstrap-request → 既有 bridge 编排 → Host attachment → CLI
```

### 10.2 会话期

```text
手机 → data(payload) → server 解 envelope → manager routePayload（既有）
桌面 → routePayload 出向 → LanDeviceTransport.sendPayload → server.sendData → 手机
心跳：手机 pair_status_query → server pair_status_ack(matched)
```

### 10.3 断开与恢复

```text
手机后台/断网 → WS close → server onTerminalUnpaired → transport "waiting_terminal"
 → manager mobileConnected=false（3s grace 复用）→ bridge/attachment 保留
手机回前台 → transport 自动重连（同一 URL/同一 token）
 → 新 WS paired → onSendReady{reconnected-socket}
 → rpc-frame 未 ACK 重放 / gap → snapshot 恢复（全部既有逻辑）
```

### 10.4 停止与刷新

```text
用户停止 → error DEVICE_OFFLINE → close WS → server.close → runtime dispose
用户刷新二维码 → 新 sid+token → server.refreshSession → 旧终端断开
 → 旧 URL 永久失效 → 弹窗渲染新 QR（手机需重新扫码）
```

## 11. 边界情况

| 场景                       | 行为                                                                 |
| -------------------------- | -------------------------------------------------------------------- |
| 第二个手机扫同一二维码     | 新连接合法 → 旧终端收 KICKED 关闭（最新获胜），手机端走既有 session-conflict/重连语义 |
| 同一手机双开页面           | 同上，后开获胜；terminal owner clientSessionId 机制不受影响           |
| 二维码截图泄露             | 会话期内可被利用；用户刷新二维码或停止即失效（弹窗文案提示）           |
| 电脑切网/IP 变化           | 旧 URL 不可达；手动“刷新地址”；不自动迁移                             |
| 端口被防火墙拦截           | 手机连接超时，桌面端无感知；弹窗文案提示检查系统防火墙/同一网段        |
| 访客网络/AP 隔离           | 不可达，属环境限制，不做检测兜底                                       |
| web dist 未构建/缺失       | status unavailable + UI 构建提示；不影响其余 App 功能                  |
| 窗口关闭                   | server 随 dispose 关闭；其他窗口的 LAN 会话互不影响                    |
| 中继与 LAN 同时启动        | 互斥，后者替换前者，弹窗内一次性提示                                   |
| 手机浏览器缺少安全上下文   | HTTP 下 clipboard/麦克风等 Web API 可能不可用；语音输入在中继路径本已隐藏，复制类操作优雅降级，不阻塞聊天 |

## 12. 架构与模块登记

- 新增受管模块 `packages/desktop/src/main/lan-remote-control/`：`module.ts` + CONTRACT 说明，依赖方向仅允许 `main → shared/client/rpc`，不得反向被 host/ui 依赖；按 architecture-governance 跑 `pnpm architecture:check --changed` 与 `pnpm architecture:context` 维护阅读包。
- 共享类型放 `packages/shared/src/lan-remote-control.ts` 或并入既有 web-remote-control 契约文件（实现时按模块边界二选一并登记）；relay 契约文件只读不改。
- web 端 LAN admission 归入既有 `packages/web/src/web-remote-control` 模块，CONTRACT.md 增补 LAN 分支段落。
- UI 组件放 `packages/ui/src/lan-remote-control/` 子目录或并列文件，遵循 ui/AGENTS.md。

## 13. 测试与验收

### 13.1 工程测试（Vitest）

- token 生成/比较、QR URL build/parse 往返、非法参数矩阵（缺 lt/错 sid/带 hash）。
- LanRemoteControlServer：升级鉴权 401 矩阵、私网地址过滤、auth_init 校验、KICKED 替换、pair_status 应答、帧上限、静态文件 404/穿越拒绝/不服务 map。
- LanDeviceTransport 状态机映射（waiting/paired/断开回 waiting/onSendReady）。
- 地址枚举排序（注入 mock networkInterfaces）。
- manager startLan 互斥、刷新失效、dispose 顺序。

### 13.2 E2E（先维护后实现，按根规则）

- 桌面打开 LAN 弹窗：QR、地址、端口、复制按钮渲染；状态机 idle→waiting。
- Playwright mobile viewport 浏览器访问 QR URL（loopback 或 fixture server）：完整配对 → bootstrap → 发 prompt → 流式渲染 → 停止生成。
- 后台/前台恢复、断网重连：gap/snapshot 恢复与中继一致。
- 互斥：中继会话存在时启动 LAN，中继停止且手机端正确落 failure。
- 刷新二维码：旧 URL 401，新 URL 可连。
- 中继远控回归：现有 web-remote-control-session-events/auth-gate 等用例全绿。

### 13.3 真机/手动验收

- 手机与电脑同一 Wi-Fi 扫码直连全流程（iOS Safari + Android Chrome）。
- 电脑断互联网后 LAN 全流程可用（离线验证）。
- Windows 防火墙提示路径、macOS 签名/未签名包、Linux 发行版各跑通一次。
- VPN 开启时从“其他地址”复制正确网段可用。

### 13.4 必须执行的仓库验证

`pnpm typecheck`、`pnpm lint`（含 react hooks 专项）、`pnpm fmt:check`、`pnpm architecture:check --changed`、`pnpm verify:pre-push`；React 改动按矩阵补桌面/手机视口运行时验证。打包验证走本机 deb 链路（AGENTS.md 本机构建节）并实测安装包内 remote-web 资源存在。

## 14. 实施顺序建议

1. shared 契约 + LAN server + transport + 工程测试（纯 Main，可先独立验证 ws 行为）。
2. manager 集成 + IPC/preload/platform + status 类型。
3. 静态资源构建链 + electron-builder extraResources + 体积审计登记。
4. web 端 LAN admission 分支 + chooseOtherDevice 重构（带中继回归）。
5. UI 图标/弹窗/i18n + E2E。
6. 真机验收与文档收口（架构文档增加 LAN 章节链接本文）。

每一步都可独立合入；1–3 完成时即可用 curl/wscat 验证配对与透传，4 完成后可用浏览器全流程验证。
