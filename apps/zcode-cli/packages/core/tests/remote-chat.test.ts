// 「远程链接对话」core 层 token 生命周期（docs/conversation-product-protocol.md 同名节）：
// 开启生成每会话 token、重复开启不换、关闭作废；token 校验缺席只做 enabled 探测。
import { describe, expect, it } from "vitest";
import { createRootTraceContext, SessionEventType } from "@zcode/contracts";
import {
  isRemoteChatTokenValid,
  setRemoteChat,
} from "../src/runtime/methods/remote-chat.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";

function makeRuntime(): {
  runtime: AgentRuntimeInternal;
  events: { type: string; payload: unknown }[];
} {
  const events: { type: string; payload: unknown }[] = [];
  const runtime = {
    sessionId: "sess-remote-chat",
    remoteChatEnabled: false,
    remoteChatToken: undefined,
    logger: undefined,
    appendEvent: async (event: { type: string; payload: unknown }) => {
      events.push(event);
    },
  } as unknown as AgentRuntimeInternal;
  return { runtime, events };
}

describe("远程链接对话 token 生命周期", () => {
  it("开启生成 token 并随事件下发；重复开启不换 token", async () => {
    const { runtime, events } = makeRuntime();
    const traceContext = createRootTraceContext();
    await setRemoteChat.call(runtime, { enabled: true, traceContext });
    expect(runtime.remoteChatEnabled).toBe(true);
    expect(runtime.remoteChatToken).toMatch(/^[0-9a-f]{64}$/);
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe(SessionEventType.RemoteChatChanged);
    expect(events[0]?.payload).toEqual({ enabled: true, token: runtime.remoteChatToken });

    const first = runtime.remoteChatToken;
    await setRemoteChat.call(runtime, { enabled: true, traceContext });
    expect(runtime.remoteChatToken).toBe(first);
  });

  it("关闭作废 token，事件不携带 token", async () => {
    const { runtime, events } = makeRuntime();
    const traceContext = createRootTraceContext();
    await setRemoteChat.call(runtime, { enabled: true, traceContext });
    await setRemoteChat.call(runtime, { enabled: false, traceContext });
    expect(runtime.remoteChatEnabled).toBe(false);
    expect(runtime.remoteChatToken).toBeUndefined();
    expect(events[1]?.payload).toEqual({ enabled: false });
  });

  it("isRemoteChatTokenValid：缺席放行，携带须匹配本会话 token", async () => {
    const { runtime } = makeRuntime();
    await setRemoteChat.call(runtime, {
      enabled: true,
      traceContext: createRootTraceContext(),
    });
    expect(isRemoteChatTokenValid.call(runtime, undefined)).toBe(true);
    expect(isRemoteChatTokenValid.call(runtime, runtime.remoteChatToken)).toBe(true);
    expect(isRemoteChatTokenValid.call(runtime, "wrong")).toBe(false);
    expect(isRemoteChatTokenValid.call(runtime, "")).toBe(false);
  });
});
