// ============================================================
// 「远程链接对话」（docs/conversation-product-protocol.md）
// ============================================================
// 会话级开关；只置位/解除，不即时拦截。enabled 与每会话 token 只在内存；runtime
// 重启（含 idle eviction）后复位。子代理与工作流 child 是独立 runtime 实例，字段不继承。
// HTTP 层不读第二份 enabled/token：启用与 token 校验经 pingRemoteChat 结果裁决，runtime 权威。

import { randomBytes, timingSafeEqual } from "node:crypto";
import type { RemoteChatChangedPayload } from "@zcode/contracts";
import {
  SessionEventType,
  createSessionEvent,
  traceContextToLogContext,
  type TraceContext,
} from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";

/** （v4 setRemoteChat）：翻转远程链接对话开关。开启生成每会话 token（已开启重复开启不换）、关闭作废。 */
export async function setRemoteChat(
  this: AgentRuntimeInternal,
  options: {
    enabled: boolean;
    traceContext: TraceContext;
  },
): Promise<void> {
  this.remoteChatEnabled = options.enabled;
  if (options.enabled) {
    if (!this.remoteChatToken) this.remoteChatToken = randomBytes(32).toString("hex");
  } else {
    this.remoteChatToken = undefined;
  }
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

/** pingRemoteChat 的 token 裁决：token 缺席只做 enabled 探测；携带时须与本会话 token 匹配。 */
export function isRemoteChatTokenValid(
  this: AgentRuntimeInternal,
  token: string | undefined,
): boolean {
  if (token === undefined) return true;
  if (!this.remoteChatToken) return false;
  const presented = Buffer.from(token, "utf8");
  const expected = Buffer.from(this.remoteChatToken, "utf8");
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

async function emitRemoteChatChanged(
  runtime: AgentRuntimeInternal,
  traceContext: TraceContext,
): Promise<void> {
  const payload: RemoteChatChangedPayload = {
    enabled: runtime.remoteChatEnabled === true,
    ...(runtime.remoteChatEnabled === true && runtime.remoteChatToken
      ? { token: runtime.remoteChatToken }
      : {}),
  };
  const event = createSessionEvent(
    SessionEventType.RemoteChatChanged,
    runtime.sessionId,
    payload,
    { traceId: traceContext.traceId },
  );
  await runtime.appendEvent(event, traceContext);
}
