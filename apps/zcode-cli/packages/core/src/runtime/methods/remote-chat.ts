// ============================================================
// 「远程链接对话」（docs/conversation-product-protocol.md）
// ============================================================
// 会话级开关；只置位/解除，不即时拦截。enabled 只在内存；runtime 重启（含 idle
// eviction）后复位。子代理与工作流 child 是独立 runtime 实例，字段不继承。
// HTTP 层不读第二份 enabled：启用校验经 sendText/读取的命令结果裁决，runtime 权威。

import type { RemoteChatChangedPayload } from "@zcode/contracts";
import {
  SessionEventType,
  createSessionEvent,
  traceContextToLogContext,
  type TraceContext,
} from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";

/** （v4 setRemoteChat）：翻转远程链接对话开关。 */
export async function setRemoteChat(
  this: AgentRuntimeInternal,
  options: {
    enabled: boolean;
    traceContext: TraceContext;
  },
): Promise<void> {
  this.remoteChatEnabled = options.enabled;
  this.logger?.info("Remote chat switch changed", {
    ...traceContextToLogContext(options.traceContext),
    event: "remote_chat.switch_changed",
    module: "core.runtime",
    enabled: options.enabled,
  });
  await emitRemoteChatChanged(this, options.traceContext);
}

/** 命令边界守卫的权威事实：远程 HTTP API 是否可达本会话。 */
export function isRemoteChatEnabled(this: AgentRuntimeInternal): boolean {
  return this.remoteChatEnabled === true;
}

async function emitRemoteChatChanged(
  runtime: AgentRuntimeInternal,
  traceContext: TraceContext,
): Promise<void> {
  const payload: RemoteChatChangedPayload = { enabled: runtime.remoteChatEnabled === true };
  const event = createSessionEvent(
    SessionEventType.RemoteChatChanged,
    runtime.sessionId,
    payload,
    { traceId: traceContext.traceId },
  );
  await runtime.appendEvent(event, traceContext);
}
