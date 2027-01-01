import { describe, expect, it } from "vitest";
import {
  SessionEventType,
  createSessionId,
  modelMessageContentToText,
  type SessionEvent,
} from "@zcode/contracts";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createToolRegistry } from "../src/tool/registry.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createTestModelFactory } from "./test-runtime-model.js";
import { isModelRepetitionLoopError } from "../src/runtime/helpers/index.js";
import {
  MAX_REPETITION_LOOP_NUDGES,
  REPETITION_LOOP_NUDGE_PROMPT,
} from "../src/runtime/methods/turn-repetition-guard.js";

// 规格：docs/design/v2/loop/model-anomaly-fallbacks.md §4.3（相同调用拿到相同结果）与 §5（单轮重复循环）。
const LOOP = "Go. Emit. Now. ";

function joinRequestText(request: any): string {
  return request.messages
    .map((message: { content: unknown }) => modelMessageContentToText(message.content))
    .join("\n---\n");
}

function registerNoop(registry: ReturnType<typeof createToolRegistry>, result: () => string) {
  registry.register({
    inputSchema: {},
    metadata: {
      concurrentSafe: true,
      destructive: false,
      name: "Noop",
      needsApproval: false,
      readOnly: true,
      riskLevel: "low",
      sideEffectScope: "none",
    },
    handler: async () => result(),
  });
}

function toolCallResponse(toolCall: { id: string; name: string; input: unknown }) {
  return {
    finishReason: "tool-calls",
    providerMetadata: undefined,
    text: "",
    toolCalls: [toolCall],
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  };
}

function stopResponse(text: string) {
  return {
    finishReason: "stop",
    providerMetadata: undefined,
    text,
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  };
}

async function anomalyEvents(
  eventStore: ReturnType<typeof createTestSessionEventStore>,
  sessionId: any,
) {
  const events = await eventStore.getEvents(sessionId);
  return events.filter((event) => event.type === SessionEventType.ModelAnomalyWarning);
}

/** turn 失败时 CoreError 只是生命周期包装；沿 cause 链找回真正的 ModelRepetitionLoopError。 */
function hasRepetitionLoopCause(error: unknown): boolean {
  let current: unknown = error;
  const seen = new Set<unknown>();
  while (current instanceof Error && !seen.has(current)) {
    if (isModelRepetitionLoopError(current)) return true;
    seen.add(current);
    current = current.cause;
  }
  return false;
}

/** 只统计携带重复循环 nudge 正文的 TurnSteerDrained，避免与同 turn 其它 steer 事件混淆。 */
function nudgeEvents(events: SessionEvent[]) {
  return events.filter(
    (event) =>
      event.type === SessionEventType.TurnSteerDrained &&
      (event.payload as { drainedInputs?: Array<{ text?: string }> }).drainedInputs?.some(
        (input) => input.text === REPETITION_LOOP_NUDGE_PROMPT,
      ),
  );
}

describe("AgentRuntime repeated tool result reminder", () => {
  it("reminds on the first repeat of a call that got the same result", async () => {
    const sessionId = createSessionId("runtime-repeated-tool-result");
    const eventStore = createTestSessionEventStore();
    const registry = createToolRegistry();
    const requestContexts: string[] = [];
    let modelCallCount = 0;
    registerNoop(registry, () => "1 failed");

    const runtime = createTestAgentRuntime(
      sessionId,
      { mode: "yolo" },
      {
        eventStore,
        toolRegistry: registry,
        modelFactory: createTestModelFactory({
          async generateText(request: any) {
            modelCallCount += 1;
            requestContexts.push(joinRequestText(request));
            if (modelCallCount === 1) {
              return toolCallResponse({ id: "run-1", name: "Noop", input: { command: "pytest" } });
            }
            if (modelCallCount === 2) {
              return toolCallResponse({ id: "read-1", name: "Noop", input: { path: "a.py" } });
            }
            if (modelCallCount === 3) {
              // 与第 1 次不连续，但参数和结果都相同。
              return toolCallResponse({ id: "run-2", name: "Noop", input: { command: "pytest" } });
            }
            return stopResponse("done");
          },
        } as never),
      },
    );

    const result = await runtime.executeTurn("repeat a call with the same result");
    const warnings = await anomalyEvents(eventStore, sessionId);

    expect(result.response).toBe("done");
    expect(warnings.map((event) => event.payload)).toEqual([
      expect.objectContaining({
        category: "repeated_tool_result",
        observedCount: 2,
        threshold: 2,
        toolCallId: "run-2",
        toolName: "Noop",
        warningInjected: true,
      }),
    ]);
    expect(requestContexts[2]).not.toContain("You just called Noop");
    expect(requestContexts[3]).toContain(
      "You just called Noop with exactly the same input as an earlier call in this turn, and got exactly the same result.",
    );
  });

  it("stays quiet when the same call returns a different result, or when disabled", async () => {
    for (const config of [{}, { modelAnomalyGuard: { repeatedToolResultWarningThreshold: 0 } }]) {
      const sessionId = createSessionId("runtime-repeated-tool-result-quiet");
      const eventStore = createTestSessionEventStore();
      const registry = createToolRegistry();
      let executions = 0;
      let modelCallCount = 0;
      const disabled = "modelAnomalyGuard" in config;
      registerNoop(registry, () => (disabled ? "same" : `attempt ${++executions}`));

      const runtime = createTestAgentRuntime(sessionId, { mode: "yolo", ...config } as never, {
        eventStore,
        toolRegistry: registry,
        modelFactory: createTestModelFactory({
          async generateText() {
            modelCallCount += 1;
            if (modelCallCount <= 2) {
              return toolCallResponse({
                id: `run-${modelCallCount}`,
                name: "Noop",
                input: { command: "pytest" },
              });
            }
            return stopResponse("done");
          },
        } as never),
      });

      await runtime.executeTurn("repeat a call");
      expect(await anomalyEvents(eventStore, sessionId)).toEqual([]);
    }
  });
});

describe("AgentRuntime repetition loop guard", () => {
  it("discards a looping streamed reply and re-issues the request", async () => {
    const sessionId = createSessionId("runtime-repetition-loop-resend");
    const eventStore = createTestSessionEventStore();
    const requestTexts: string[] = [];
    let yieldedLoopChars = 0;

    const runtime = createTestAgentRuntime(
      sessionId,
      { modelStreaming: "on" },
      {
        eventStore,
        modelFactory: createTestModelFactory({
          async generateText() {
            throw new Error("streaming path expected");
          },
          async *streamText(request: any) {
            requestTexts.push(joinRequestText(request));
            if (requestTexts.length === 1) {
              yield { type: "reasoning_delta", text: "Let me write the file. " };
              for (let index = 0; index < 4_000; index += 1) {
                yieldedLoopChars += LOOP.length;
                yield { type: "text_delta", text: LOOP };
              }
              yield {
                type: "finish",
                finishReason: "length",
                usage: { inputTokens: 1, outputTokens: 128_000, totalTokens: 128_001 },
              };
              return;
            }
            yield { type: "text_delta", text: "done" };
            yield {
              type: "finish",
              finishReason: "stop",
              usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
            };
          },
        } as never),
      },
    );

    const result = await runtime.executeTurn("write the file");
    const events = await eventStore.getEvents(sessionId);
    const warnings = await anomalyEvents(eventStore, sessionId);

    expect(result.response).toBe("done");
    expect(requestTexts).toHaveLength(2);
    // 检测在循环写到约一个窗口时触发：上游流不再被读完（原本会写 60,000 字）。
    expect(yieldedLoopChars).toBeLessThan(10_000);
    expect(requestTexts[1]).not.toContain("Go. Emit.");
    expect(requestTexts[1]).not.toContain("Output token limit hit");
    expect(warnings.map((event) => event.payload)).toEqual([
      expect.objectContaining({
        category: "repetition_loop",
        observedCount: 1,
        warningInjected: false,
      }),
    ]);
    expect(events.some((event) => event.type === SessionEventType.StreamRecoveryRetryStarted)).toBe(
      true,
    );
    expect(events.some((event) => event.type === SessionEventType.TurnError)).toBe(false);
  });

  it("detects a loop inside streamed tool arguments with no visible text", async () => {
    const sessionId = createSessionId("runtime-repetition-loop-tool-input");
    const eventStore = createTestSessionEventStore();
    let requestCount = 0;

    const runtime = createTestAgentRuntime(
      sessionId,
      { modelStreaming: "on" },
      {
        eventStore,
        modelFactory: createTestModelFactory({
          async generateText() {
            throw new Error("streaming path expected");
          },
          async *streamText() {
            requestCount += 1;
            if (requestCount === 1) {
              yield { type: "tool_input_start", id: "write-1", toolName: "Write" };
              yield {
                type: "tool_input_delta",
                id: "write-1",
                delta: '{"file_path":"a.py","content":"',
              };
              for (let index = 0; index < 4_000; index += 1) {
                yield { type: "tool_input_delta", id: "write-1", delta: LOOP };
              }
              return;
            }
            yield { type: "text_delta", text: "done" };
            yield {
              type: "finish",
              finishReason: "stop",
              usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
            };
          },
        } as never),
      },
    );

    const result = await runtime.executeTurn("write the file");

    expect(result.response).toBe("done");
    expect(requestCount).toBe(2);
    expect((await anomalyEvents(eventStore, sessionId))[0]?.payload).toMatchObject({
      category: "repetition_loop",
    });
  });

  it("stops re-issuing after the resend budget and lets the reply finish", async () => {
    const sessionId = createSessionId("runtime-repetition-loop-budget");
    const eventStore = createTestSessionEventStore();
    let requestCount = 0;

    const runtime = createTestAgentRuntime(
      sessionId,
      { modelStreaming: "on", modelAnomalyGuard: { repetitionLoopMaxResends: 1 } } as never,
      {
        eventStore,
        modelFactory: createTestModelFactory({
          async generateText() {
            throw new Error("streaming path expected");
          },
          async *streamText() {
            requestCount += 1;
            for (let index = 0; index < 1_000; index += 1) {
              yield { type: "text_delta", text: LOOP };
            }
            yield {
              type: "finish",
              finishReason: "stop",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          },
        } as never),
      },
    );

    const result = await runtime.executeTurn("loop every time");

    // 第 1 次被截断重发；第 2 次预算已用完，不再检测，回复按原样结束。
    expect(requestCount).toBe(2);
    expect(result.response).toContain("Go. Emit. Now.");
    expect(await anomalyEvents(eventStore, sessionId)).toHaveLength(1);
  });

  it("is off when the resend budget is configured as 0", async () => {
    const sessionId = createSessionId("runtime-repetition-loop-off");
    const eventStore = createTestSessionEventStore();
    let requestCount = 0;

    const runtime = createTestAgentRuntime(
      sessionId,
      { modelStreaming: "on", modelAnomalyGuard: { repetitionLoopMaxResends: 0 } } as never,
      {
        eventStore,
        modelFactory: createTestModelFactory({
          async generateText() {
            throw new Error("streaming path expected");
          },
          async *streamText() {
            requestCount += 1;
            for (let index = 0; index < 1_000; index += 1) {
              yield { type: "text_delta", text: LOOP };
            }
            yield {
              type: "finish",
              finishReason: "stop",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          },
        } as never),
      },
    );

    await runtime.executeTurn("loop once");

    expect(requestCount).toBe(1);
    expect(await anomalyEvents(eventStore, sessionId)).toEqual([]);
  });
});

// 规格：docs/design/v2/loop/model-anomaly-fallbacks.md §5.5（重复循环用户级兜底）。
describe("AgentRuntime repetition loop user-level nudge", () => {
  it("injects visible continue nudges after the stream recovery budget is exhausted, caps at 5, then fails", async () => {
    const sessionId = createSessionId("runtime-repetition-loop-nudge");
    const eventStore = createTestSessionEventStore();
    const requestTexts: string[] = [];

    const runtime = createTestAgentRuntime(
      sessionId,
      // stream recovery 预算固定 10 次且不可配置；guard 重发上限调高到 12，
      // 让 nudge 清零重发计数后检测在后续请求里始终活跃。
      { modelStreaming: "on", modelAnomalyGuard: { repetitionLoopMaxResends: 12 } } as never,
      {
        eventStore,
        modelFactory: createTestModelFactory({
          async generateText() {
            throw new Error("streaming path expected");
          },
          async *streamText(request: any) {
            requestTexts.push(joinRequestText(request));
            for (let index = 0; index < 1_000; index += 1) {
              yield { type: "text_delta", text: LOOP };
            }
            yield {
              type: "finish",
              finishReason: "stop",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          },
        } as never),
      },
    );

    const failure = await runtime.executeTurn("loop every time").catch((error: unknown) => error);

    // 10 次循环请求耗尽 stream recovery 预算 → 5 次用户级 nudge → 第 16 次循环请求按原错误失败。
    expect(requestTexts).toHaveLength(16);
    // nudge 在第 11 次请求失败后注入：第 11 次请求本身不带 nudge，第 12 次请求已带第一条。
    expect(requestTexts[10]).not.toContain(REPETITION_LOOP_NUDGE_PROMPT);
    expect(requestTexts[11]).toContain(REPETITION_LOOP_NUDGE_PROMPT);
    // 最后一次请求携带全部 5 条 nudge。
    expect(requestTexts[15]?.split(REPETITION_LOOP_NUDGE_PROMPT).length - 1).toBe(5);

    const events = await eventStore.getEvents(sessionId);
    const nudges = nudgeEvents(events);
    expect(nudges).toHaveLength(MAX_REPETITION_LOOP_NUDGES);
    for (const nudge of nudges) {
      const drainedInputs = (nudge.payload as { drainedInputs: Array<Record<string, unknown>> })
        .drainedInputs;
      expect(drainedInputs[0]).toMatchObject({
        delivery: "guide",
        systemAutoSent: true,
        text: REPETITION_LOOP_NUDGE_PROMPT,
      });
    }
    // nudge 不占 stream recovery 预算、不发 StreamRecovery 事件：只有前 10 次循环走 stream recovery。
    expect(
      events.filter((event) => event.type === SessionEventType.StreamRecoveryRetryStarted),
    ).toHaveLength(10);
    // 每次循环请求都记异常；第 16 次无预算也无 nudge 配额，按原错误失败。
    expect(await anomalyEvents(eventStore, sessionId)).toHaveLength(16);
    expect(events.some((event) => event.type === SessionEventType.TurnError)).toBe(true);
    expect(hasRepetitionLoopCause(failure)).toBe(true);
  });
});
