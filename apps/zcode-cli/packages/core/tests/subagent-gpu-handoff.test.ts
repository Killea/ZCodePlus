// GPU 交接保活传播到子代理（docs/chat/gpu-handoff.md「卸载期间其他会话保活」）。
//
// F2（commit 6aae7b08）在 subagent.ts 把父 runtime 的 `gpuHandoffHolding` 传播给 child runtime，
// 让子代理的模型请求中途被卸载时同样命中 core 等待分支：丢弃未提交输出后重发，不占 stream
// recovery 预算、不发 StreamRecovery 事件，模型恢复后 turn 一并继续。这里用 Agent 工具真实派生
// 子代理来验证传播生效——主会话同语义见 runtime-stream-recovery.test.ts「AgentRuntime GPU handoff
// hold waiting recovery」，那条直接用注入配置的 runtime 测等待分支本身，不经过子代理派生链。
import { describe, expect, it, vi } from "vitest";
import { SessionEventType, createSessionId } from "@zcode/contracts";
import { createRecordingSubagentSessionStore } from "./subagent-test-store.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createTestModelFactory } from "./test-runtime-model.js";

const USAGE = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

// 与实机 incident（2026-12-31 handoff job 0636ae3d）同形：HTTP 200 流内的 SSE error chunk，
// core 的 isRetryableStreamRecoveryFailure 不认它（retryable:false），无保活时直接失败。
function createHandoffFailure(): Error & { code?: string; context?: Record<string, unknown> } {
  const error = new Error("inference engine is shutting down") as Error & {
    code?: string;
    context?: Record<string, unknown>;
  };
  error.code = "service_unavailable";
  error.context = { reason: "gpu_unloading", retryable: false };
  return error;
}

function createSubagentHandoffScenario(gpuHandoffHolding: (() => Promise<boolean>) | undefined) {
  const sessionId = createSessionId(`runtime-subagent-gpu-handoff-${crypto.randomUUID()}`);
  const eventStore = createTestSessionEventStore();
  let parentSpawned = false;
  let childCallCount = 0;
  let observedChildSessionId: string | undefined;
  const runtime = createTestAgentRuntime(
    sessionId,
    {
      mode: "build",
      workingDirectory: "/workspace/project",
      // 前台 Agent（07-subagent.md「ZCode 当前实现」），父 await 子代理结果。
      subagents: { alwaysBackground: false },
      // GPU 交接进行中：父配置传播给 child runtime（subagent.ts gpuHandoffHolding）。
      ...(gpuHandoffHolding ? { gpuHandoffHolding } : {}),
    },
    {
      eventStore,
      sessionStore: createRecordingSubagentSessionStore(),
      modelFactory: createTestModelFactory({
        async generateText(request: any, observation: any) {
          // 父轮次 vs 子代理轮次：与 subagent-sync-failure / subagent-cold-resume 同判据。
          if (observation.invocationContext?.metadata?.querySource !== "subagent") {
            if (!parentSpawned) {
              parentSpawned = true;
              return {
                finishReason: "tool-calls",
                providerMetadata: undefined,
                text: "",
                toolCalls: [
                  {
                    id: "call_explore_review",
                    name: "Agent",
                    input: {
                      description: "Review module",
                      prompt: "Review the module and report findings.",
                      subagent_type: "Explore",
                    },
                  },
                ],
                usage: USAGE,
              };
            }
            return { finishReason: "stop", providerMetadata: undefined, text: "parent done", usage: USAGE };
          }
          observedChildSessionId ??= observation.invocationContext?.modelRequestSessionId;
          childCallCount += 1;
          if (childCallCount === 1) throw createHandoffFailure();
          return { finishReason: "stop", providerMetadata: undefined, text: "child review report", usage: USAGE };
        },
      } as never),
    },
  );
  return {
    childCallCount: () => childCallCount,
    childSessionId: () => observedChildSessionId,
    eventStore,
    runtime,
    sessionId,
  };
}

describe("subagent GPU handoff hold propagation", () => {
  it("holds and re-issues a subagent model error while a GPU handoff is active", async () => {
    const holdSpy = vi.fn(async () => true);
    const scenario = createSubagentHandoffScenario(holdSpy);

    const result = await scenario.runtime.executeTurn("Use an explore agent to review the module");

    // 子代理命中等待分支后重发（第 2 次模型调用成功），turn 不失败；父会话拿到结果继续。
    expect(scenario.childCallCount()).toBe(2);
    expect(result.response).toBe("parent done");

    const childId = scenario.childSessionId();
    expect(childId).toBeDefined();
    const childEvents = childId ? await scenario.eventStore.getEvents(childId) : [];
    // 不占 stream recovery 预算、不发 StreamRecovery 事件、子代理 turn 不报 TurnError。
    expect(
      childEvents.filter(
        (event) =>
          event.type === SessionEventType.TurnError ||
          event.type === SessionEventType.StreamRecoveryRetryStarted ||
          event.type === SessionEventType.StreamRecoveryTailDiscarded,
      ),
    ).toHaveLength(0);
    // 子代理确实跑完（重发后完成），而不是静默挂起。
    expect(childEvents.some((event) => event.type === SessionEventType.ModelComplete)).toBe(true);
  });

  it("fails the subagent on the same non-retryable error when no GPU handoff is active", async () => {
    const scenario = createSubagentHandoffScenario(undefined);

    await scenario.runtime.executeTurn("Use an explore agent to review the module");

    // 对照：没有保活传播，子代理首次模型错误（非可重试）直接失败、不重发——
    // 证明上一条的「重发」正是 gpuHandoffHolding 传播命中的等待分支，而非其它恢复路径。
    expect(scenario.childCallCount()).toBe(1);
    const childId = scenario.childSessionId();
    expect(childId).toBeDefined();
    const childEvents = childId ? await scenario.eventStore.getEvents(childId) : [];
    expect(
      childEvents.some((event) => event.type === SessionEventType.TurnError),
    ).toBe(true);
  });
});