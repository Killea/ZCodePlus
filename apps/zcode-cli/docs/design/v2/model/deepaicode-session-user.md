# DeepAI Code provider session user mapping

## 产品规则

`deepaicode` 是本地 DeepAI Code shim 的 OpenAI Chat Completions 兼容 provider。DeepAI Code shim 用 OpenAI 标准 `user` 字段把客户端会话映射到正式 DeepAI Code thread；普通 OpenAI-compatible provider 不默认接收这个字段，避免向第三方端点泄露 ZCode 内部会话标识。

## 接口与所有权

- `modelRequestSessionId` 是 runtime-owned invocation context，不属于业务 `ModelTextRequest`，也不允许 provider 静态配置伪造。
- runtime 在统一模型调用层绑定当前 `runtime.sessionId`；child/subagent runtime 使用自己的 session id。
- adapter 只在 `providerKind === "openai-compatible"` 且 `providerId === "deepaicode"` 时，把该值写入 AI SDK providerOptions 的 `deepaicode.user`，从而序列化为 OpenAI Chat Completions 标准 `user` 字段。
- 其他 provider 不发送该字段。显式 `X-DeepAI-Thread-Id` / `X-DeepAI-Session-Key` 仍属于 shim/API 调用层，不由 ZCode provider 静态配置决定。

## 验收场景

1. `deepaicode` provider 的 generate/stream 请求体包含 `user: <zcode session id>`。
2. 其他 openai-compatible provider 不包含 `user`。
3. 无 runtime session id 时不写入 `user`。
4. 同一 ZCode session 的多轮请求使用相同 `user`，不同 session 使用不同 `user`；DeepAI Code shim 据此复用或创建不同 thread。


## Bare-prompt 请求投影

`deepaicode` 不是普通无状态 LLM endpoint，而是有自身 system prompt、工具编排、thread 历史和 compaction 的宿主 coding runtime。因此 ZCode 不能把自己的 agent system prompt、工具 schema、workspace 自动上下文或完整 transcript 当作另一套控制平面灌入同一 thread。

对 `deepaicode` 的主模型请求，adapter 在 OpenAI-compatible serializer 前做专用投影：

1. 只取 ZCode 请求中最后一条 `user` 消息；
2. 删除其中 harness 注入的完整 `<system-reminder>...</system-reminder>` 块；
3. 剩余文本作为唯一一条 OpenAI `user` 消息发送；
4. 不发送 ZCode tools、toolChoice、system 消息、assistant/tool transcript；
5. DeepAI Code thread 自己保存上下文，后续增量仍按同一个 `user` session key 复用 thread。

附件、图片、PDF、工具和仅 reminder 组成的请求不是当前 MVP 能力；如果 bare 投影后没有真实用户文本，adapter 必须 fail-closed，不能向 DeepAI thread 发送空白或伪 prompt。

这表示 `deepaicode` 是“托管 agent runtime”而不是 ZCode tool-loop 的 passive model。ZCode 本地工具调用不属于当前 MVP 保证；compact/title/input prediction 等内部 sidecar 即使发生，也必须按下文的 querySource 规则隔离，不能污染用户主 DeepAI thread。

## Bare-prompt 验收场景

1. 首条 DeepAI thread user message 只有真实用户 prompt，不包含 `System instructions:`、ZCode agent system prompt、git/workspace 自动上下文或 tool schema。
2. 请求体不包含 ZCode tools/toolChoice。
3. 同一 session 的第二轮只发送新的用户输入，不重放完整 transcript。


## Sidecar 隔离

`main_turn`、`subagent`、`workflow_child` 是各自 runtime 的主 agent loop；它们使用裸 `runtime.sessionId` 作为 DeepAI session key。其它 `metadata.querySource`（例如 `session_title`、`compact`、`input_prediction`、web 内容处理、provider connectivity 检查）不是用户主对话，必须使用：

```text
<runtime.sessionId>:zcode-sidecar:<querySource>
```

这样内部 sidecar 即使误用 `deepaicode`，也会进入隔离的 DeepAI thread，不会污染用户主 thread。缺少 querySource 的 direct/test 调用按主 loop 处理；生产主循环总是显式携带 querySource。

## Sidecar 验收场景

1. `session_title` 请求使用 `<session>:zcode-sidecar:session_title`。
2. `compact` 请求使用 `<session>:zcode-sidecar:compact`。
3. `main_turn`、subagent 和 workflow child 主 loop 不追加 sidecar 后缀。
