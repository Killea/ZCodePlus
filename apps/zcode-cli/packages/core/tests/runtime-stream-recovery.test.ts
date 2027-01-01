import { describe, expect, it } from "vitest";
import {
  ModelTransportKind,
  SessionEventType,
  createSessionId,
  createTraceId,
} from "@zcode/contracts";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestModelSelection } from "./test-model-selection.js";
import {
  createTestModelFactory,
  type TestModelExecutionObservation,
} from "./test-runtime-model.js";
import { createTestSessionEventStore } from "./test-event-store.js";

type ReasoningFailureKind = "idle-timeout" | "network-reset";

function createReasoningFailure(kind: ReasoningFailureKind): Error {
  const error = new Error(
    kind === "idle-timeout"
      ? "Model stream stalled: no event received before the idle timeout."
      : "Provider stream failed with ECONNRESET.",
  ) as Error & { code?: string; context?: Record<string, unknown> };
  error.code = kind === "idle-timeout" ? "model_request_timeout" : "model_network_error";
  error.context = {
    reason: kind === "idle-timeout" ? "stream_idle_timeout" : "network_error",
    retryable: true,
  };
  return error;
}

async function publishModelNetworkStatus(
  observation: TestModelExecutionObservation,
  event: Record<string, unknown>,
): Promise<void> {
  await observation.invocationContext?.statusSink?.publish({
    attempt: 1,
    maxAttempts: 1,
    providerId: String(observation.model.providerId),
    modelId: String(observation.model.modelId),
    requestId: event.requestId,
    timestamp: new Date().toISOString(),
    traceId:
      observation.invocationContext?.traceContext?.traceId ??
      createTraceId("reasoning-recovery-test"),
    transport: ModelTransportKind.Sse,
    ...event,
  });
}

describe("AgentRuntime reasoning-only stream recovery", () => {
  it.each<ReasoningFailureKind>(["idle-timeout", "network-reset"])(
    "recovers from a retryable %s after visible reasoning without text or tools",
    async (failureKind) => {
      const sessionId = createSessionId(`reasoning-only-recovery-${failureKind}`);
      const eventStore = createTestSessionEventStore();
      let modelCallCount = 0;
      let failedRequest: any;
      let recoveryRequest: any;
      let recoveryObservation: TestModelExecutionObservation | undefined;

      const runtime = createTestAgentRuntime(
        sessionId,
        {
          mode: "yolo",
          modelSelection: createTestModelSelection("test/reasoning-recovery"),
          modelStreaming: "on",
          outputStyle: { name: "Learning", prompt: "Explain tradeoffs while solving the task." },
        },
        {
          eventStore,
          modelFactory: createTestModelFactory({
            async generateText() {
              throw new Error("streaming path expected");
            },
            async *streamText(request: any, observation) {
              modelCallCount += 1;
              if (modelCallCount === 1) {
                failedRequest = request;
                await publishModelNetworkStatus(observation, {
                  requestId: `reasoning-${failureKind}-1`,
                  type: "model_request_started",
                });
                yield { type: "reasoning_start", id: "reasoning-failed" };
                yield {
                  type: "reasoning_delta",
                  id: "reasoning-failed",
                  text: "unfinished reasoning",
                };
                const error = createReasoningFailure(failureKind);
                await publishModelNetworkStatus(observation, {
                  message: error.message,
                  reason: error.context?.reason,
                  requestId: `reasoning-${failureKind}-1`,
                  retryable: true,
                  type: "model_request_failed",
                });
                throw error;
              }

              recoveryRequest = request;
              recoveryObservation = observation;
              await publishModelNetworkStatus(observation, {
                requestId: `reasoning-${failureKind}-2`,
                type: "model_request_started",
              });
              yield { type: "reasoning_start", id: "reasoning-recovered" };
              yield {
                type: "reasoning_delta",
                id: "reasoning-recovered",
                text: "fresh reasoning",
              };
              yield { type: "reasoning_end", id: "reasoning-recovered" };
              yield { type: "text_delta", text: "recovered answer" };
              yield {
                type: "finish",
                finishReason: "stop",
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              };
            },
          } as never),
        },
      );

      const result = await runtime.executeTurn("recover reasoning-only stream");
      const events = await eventStore.getEvents(sessionId);
      const discardedTail = events.find(
        (event) => event.type === SessionEventType.StreamRecoveryTailDiscarded,
      )?.payload as Record<string, unknown> | undefined;
      const reasoningAssistantIds = events
        .filter((event) => event.type === SessionEventType.ModelStreaming)
        .map((event) => event.payload as any)
        .filter((payload) => payload.kind === "reasoning_delta")
        .map((payload) => payload.assistantMessageId);

      expect(result.response).toBe("recovered answer");
      expect(modelCallCount).toBe(2);
      expect(recoveryObservation?.invocationContext?.streamIdleTimeoutRetryNumber).toBe(1);
      expect(
        recoveryRequest.messages.filter((message: any) => message.role === "assistant"),
      ).toEqual([]);
      expect(recoveryObservation?.invocationContext?.streamRecovery).toMatchObject({
        recoveredFromRequestId: `reasoning-${failureKind}-1`,
        retryNumber: 1,
        maxRetries: 10,
      });
      expect(discardedTail).toMatchObject({
        discardedReasoningBytes: new TextEncoder().encode("unfinished reasoning").byteLength,
        discardedTextBytes: 0,
        discardedToolCallIds: [],
      });
      expect(new Set(reasoningAssistantIds).size).toBe(2);
      // 重试发送同一份输入：恢复请求与失败请求相同，不多出 output_style。
      expect(recoveryRequest.messages).toEqual(failedRequest.messages);
      expect(
        JSON.stringify(recoveryRequest.messages).match(/Learning output style is active/g),
      ).toHaveLength(1);
    },
  );
});

describe("AgentRuntime GPU handoff hold waiting recovery", () => {
  /**
   * 实机 incident（2026-12-31 handoff job 0636ae3d）：持有者卸载模型时 bystander 在途流
   * 收到 SSE error chunk {code: service_unavailable}（HTTP 200 内），core 的
   * isRetryableStreamRecoveryFailure 不认它 → turn 直接失败。GPU 交接进行中时改为等待恢复。
   */
  function createHandoffFailure(): Error & { code?: string; context?: Record<string, unknown> } {
    const error = new Error("inference engine is shutting down") as Error & {
      code?: string;
      context?: Record<string, unknown>;
    };
    error.code = "service_unavailable";
    error.context = { reason: "gpu_unloading", retryable: false };
    return error;
  }

  it("holds and re-issues any model error while a GPU handoff is active", async () => {
    const sessionId = createSessionId("runtime-gpu-handoff-hold");
    const eventStore = createTestSessionEventStore();
    let modelCallCount = 0;
    let recoveryRequest: any;

    const runtime = createTestAgentRuntime(
      sessionId,
      {
        mode: "yolo",
        modelSelection: createTestModelSelection("test/gpu-handoff-hold"),
        modelStreaming: "on",
        // GPU 交接进行中：到达 core 的模型错误一律等待恢复
        // （docs/chat/gpu-handoff.md「卸载期间其他会话保活」）。
        gpuHandoffHolding: async () => true,
      },
      {
        eventStore,
        modelFactory: createTestModelFactory({
          async generateText() {
            throw new Error("streaming path expected");
          },
          async *streamText(request: any) {
            modelCallCount += 1;
            if (modelCallCount === 1) {
              yield { type: "text_delta", text: "partial answer before unload" };
              throw createHandoffFailure();
            }
            recoveryRequest = request;
            yield { type: "text_delta", text: "restored answer" };
            yield {
              type: "finish",
              finishReason: "stop",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          },
        } as never),
      },
    );

    const result = await runtime.executeTurn("continue while the model is unloaded");
    const events = await eventStore.getEvents(sessionId);

    // 等待后重发，turn 完成；丢弃的 tail 不进入重发请求（与 stream recovery 同语义）。
    expect(result.response).toBe("restored answer");
    expect(modelCallCount).toBe(2);
    expect(recoveryRequest.messages.filter((message: any) => message.role === "assistant")).toEqual(
      [],
    );
    // 不占 stream recovery 预算、不发 StreamRecovery 事件（§5.5 nudge 同先例）。
    expect(
      events.filter(
        (event) =>
          event.type === SessionEventType.StreamRecoveryAnchorSelected ||
          event.type === SessionEventType.StreamRecoveryTailDiscarded ||
          event.type === SessionEventType.StreamRecoveryRetryStarted,
      ),
    ).toHaveLength(0);
    expect(events.some((event) => event.type === SessionEventType.TurnError)).toBe(false);
  });

  it("fails the same non-retryable error when no GPU handoff is active", async () => {
    const sessionId = createSessionId("runtime-gpu-handoff-none");
    const eventStore = createTestSessionEventStore();
    let modelCallCount = 0;

    const runtime = createTestAgentRuntime(
      sessionId,
      {
        mode: "yolo",
        modelSelection: createTestModelSelection("test/gpu-handoff-none"),
        modelStreaming: "on",
      },
      {
        eventStore,
        modelFactory: createTestModelFactory({
          async generateText() {
            throw new Error("streaming path expected");
          },
          async *streamText() {
            modelCallCount += 1;
            yield { type: "text_delta", text: "partial answer" };
            throw createHandoffFailure();
          },
        } as never),
      },
    );

    const failure = await runtime
      .executeTurn("fail when the model is gone")
      .catch((error: unknown) => error);

    // 无交接时 service_unavailable 非 retryable：不重发，按原路径失败。
    expect(modelCallCount).toBe(1);
    expect(failure).toBeInstanceOf(Error);
    expect(
      (await eventStore.getEvents(sessionId)).some(
        (event) => event.type === SessionEventType.TurnError,
      ),
    ).toBe(true);
  });
});
