// 「下次压缩上下文时暂停任务」core 测试（docs/conversation-product-protocol.md 同名节）：
// - 方法语义：arm/解除、park 安装、stale-resume 防护、重复投递幂等、abort/预 abort 释放。
// - autoCompactIfNeeded 主动路径闸：armed 时 park（不发起压缩），恢复后走同一条
//   compactActiveConversation 延续路径；一次性消费；reactive 兜底不拦、不消费 armed。
// 资格夹具与 runtime-compact.test.ts 的 reasoning-only 用例同形（contextWindow 240 +
// bufferTokens 20 + reasoning-only 历史），保证 shouldAutoCompact 判定为可压缩。
import { describe, expect, it } from "vitest";
import {
  CompactPhase,
  CompactReason,
  ModelErrorCode,
  SESSION_ENTRY_COMPACT_PAUSE,
  SessionEventType,
  createRootTraceContext,
  createSessionId,
  type CompactPauseChangedPayload,
  type MessageWithParts,
  type Model,
  type ModelRequest,
  type ModelResult,
  type ModelStreamEvent,
  type SessionEntryInfo,
  type SessionEvent,
  type SessionStorePort,
} from "@zcode/contracts";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import {
  createTestModelFactory,
  createTestRuntimeModel,
  type TestModelExecutionObservation,
} from "./test-runtime-model.js";
import {
  realUserRuntimeMetadata,
  type RuntimeMessageEntry,
} from "../src/agent/message-history.js";
import type {
  AutoCompactLoopContext,
  AutoCompactOutcome,
  CompactAttemptOutcome,
  ReactiveCompactLoopContext,
} from "../src/runtime/methods/turn-loop-state.js";

type TestRuntime = ReturnType<typeof createTestAgentRuntime>;
type TestSessionId = Parameters<typeof createTestAgentRuntime>[0];
type TestEventStore = ReturnType<typeof createTestSessionEventStore>;
type RootTraceContext = ReturnType<typeof createRootTraceContext>;

/** 测试只碰 runtime 内部面（messageHistory / 两个压缩入口 / park 闸），与既有 compact 测试同形。 */
type CompactPauseTestInternals = {
  messageHistory: {
    addUser(content: string, metadata: ReturnType<typeof realUserRuntimeMetadata>): void;
    addAssistant(content: string, toolCalls: undefined, reasoning: unknown[]): void;
    borrowReadOnlyRuntimeEntries(): readonly RuntimeMessageEntry[];
  };
  autoCompactIfNeeded(
    traceContext: RootTraceContext,
    events: SessionEvent[],
    abortSignal: AbortSignal | undefined,
    context: AutoCompactLoopContext,
  ): Promise<AutoCompactOutcome>;
  reactiveCompactAfterContextExceeded(
    originalError: unknown,
    traceContext: RootTraceContext,
    events: SessionEvent[],
    abortSignal: AbortSignal | undefined,
    context: ReactiveCompactLoopContext,
  ): Promise<CompactAttemptOutcome>;
  parkForCompactPause(options: {
    turnTraceContext: RootTraceContext;
    abortSignal: AbortSignal | undefined;
  }): Promise<void>;
  restoreCompactPauseFromStore(
    messages: readonly MessageWithParts[],
    traceContext: RootTraceContext,
  ): Promise<void>;
};

function internalsOf(runtime: TestRuntime): CompactPauseTestInternals {
  return runtime as unknown as CompactPauseTestInternals;
}

/** 摘要模型：与 reasoning-only 夹具同返回，compact 成功路径可断言。 */
function createCompactSummaryGenerateText(onCall: () => void) {
  return async (): Promise<ModelResult> => {
    onCall();
    return {
      finishReason: "stop",
      text: "<summary>Pasted files summarized.</summary>",
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    };
  };
}

function withStreamTextFromGenerateText(
  implementation: {
    generateText(
      request: ModelRequest,
      observation: TestModelExecutionObservation,
    ): Promise<ModelResult>;
  },
) {
  return {
    ...implementation,
    async *streamText(
      request: ModelRequest,
      observation: TestModelExecutionObservation,
    ): AsyncGenerator<ModelStreamEvent> {
      const result = await implementation.generateText(request, observation);
      if (result.text) {
        const textBlocks = result.textBlocks ?? [{ type: "text" as const, text: result.text }];
        for (const [index, block] of textBlocks.entries()) {
          const id = index === 0 ? "test-text" : `test-text-${index}`;
          yield { id, type: "text_start" };
          if (block.text) yield { id, text: block.text, type: "text_delta" };
          yield { id, type: "text_end" };
        }
      }
      yield {
        finishReason: result.finishReason,
        providerMetadata: result.providerMetadata,
        type: "finish",
        usage: result.usage,
      };
    },
  };
}

function createContextExceededError(
  message = "provider context window exceeded",
): Error & { code: string } {
  const error = new Error(message) as Error & { code: string };
  error.code = ModelErrorCode.ModelContextExceeded;
  return error;
}

function createGateTestRuntime(sessionId: TestSessionId, eventStore: TestEventStore) {
  let compactModelCalls = 0;
  const generateText = createCompactSummaryGenerateText(() => {
    compactModelCalls += 1;
  });
  const runtime = createTestAgentRuntime(
    sessionId,
    {
      compact: { bufferTokens: 20, contextWindow: 240, summaryReserveTokens: 0 },
      systemPrompt: "You are a compact-pause test agent.",
    },
    {
      eventStore,
      modelFactory: createTestModelFactory(
        withStreamTextFromGenerateText({ generateText }) as never,
      ),
    },
  );
  const buildContextModel = (): Model => ({
    ...createTestRuntimeModel({ contextWindow: 240, generateText: generateText as never }),
    requestCapabilities: { dropReasoningOnlyOrBlankAssistants: true },
  });
  return {
    runtime,
    buildContextModel,
    getCompactModelCalls: () => compactModelCalls,
  };
}

function seedCompactEligibleHistory(
  internals: CompactPauseTestInternals,
  prompts: readonly string[],
): void {
  for (const prompt of prompts) {
    internals.messageHistory.addUser(prompt, realUserRuntimeMetadata());
    internals.messageHistory.addAssistant("", undefined, [
      { type: "reasoning", text: "still thinking" },
    ]);
  }
}

function buildAutoCompactContext(
  internals: CompactPauseTestInternals,
  model: Model,
): AutoCompactLoopContext {
  return {
    compactReason: CompactReason.ContextLimit,
    modelStepIndex: 1,
    phase: CompactPhase.MidTurn,
    rapidRefill: {
      consecutiveRapidRefills: 0,
      shouldBlock: false,
      toolTurnsSinceCompact: 0,
    },
    model,
    turnRequestState: {
      entries: internals.messageHistory.borrowReadOnlyRuntimeEntries(),
      outputTokenContinuationCount: 0,
    },
  };
}

function buildReactiveContext(
  internals: CompactPauseTestInternals,
  model: Model,
): ReactiveCompactLoopContext {
  return {
    modelStepIndex: 1,
    model,
    rapidRefillCount: 0,
    turnRequestState: {
      entries: internals.messageHistory.borrowReadOnlyRuntimeEntries(),
      outputTokenContinuationCount: 0,
    },
  };
}

async function compactPauseEvents(
  eventStore: TestEventStore,
  sessionId: TestSessionId,
): Promise<CompactPauseChangedPayload[]> {
  const events = await eventStore.getEvents(sessionId);
  return events
    .filter((event) => event.type === SessionEventType.CompactPauseChanged)
    .map((event) => event.payload as CompactPauseChangedPayload);
}

async function waitForCompactPause(
  runtime: TestRuntime,
  label: string,
): Promise<void> {
  for (let tick = 0; tick < 500; tick += 1) {
    if (runtime.isCompactPaused()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error(`compact pause was not installed: ${label}`);
}

describe("compact-pause runtime methods", () => {
  it("arms, parks, rejects stale resume, resolves once, and tolerates duplicates", async () => {
    const sessionId = createSessionId("compact-pause-methods");
    const eventStore = createTestSessionEventStore();
    const runtime = createTestAgentRuntime(sessionId, { systemPrompt: "test" }, { eventStore });
    const internals = internalsOf(runtime);
    const traceContext = createRootTraceContext({ sessionId });

    await runtime.setCompactPause({ enabled: true, traceContext });
    expect(await compactPauseEvents(eventStore, sessionId)).toEqual([
      { armed: true, paused: false, parkId: 0 },
    ]);
    expect(runtime.isCompactPaused()).toBe(false);

    const parkPromise = internals.parkForCompactPause({
      turnTraceContext: traceContext,
      abortSignal: undefined,
    });
    await waitForCompactPause(runtime, "method-level park");
    // armed 原子消费 + parkId 递增；resolver 已挂载。
    expect((await compactPauseEvents(eventStore, sessionId)).at(-1)).toEqual({
      armed: false,
      paused: true,
      parkId: 1,
    });

    // stale-resume 防护：parkId 不匹配的 resume 不释放当前 park。
    expect(await runtime.resumeCompactPause({ parkId: 0, traceContext })).toBe("stale");
    expect(await runtime.resumeCompactPause({ parkId: 99, traceContext })).toBe("stale");
    expect(runtime.isCompactPaused()).toBe(true);

    expect(await runtime.resumeCompactPause({ parkId: 1, traceContext })).toBe("resumed");
    await parkPromise;
    expect(runtime.isCompactPaused()).toBe(false);
    expect((await compactPauseEvents(eventStore, sessionId)).at(-1)).toEqual({
      armed: false,
      paused: false,
      parkId: 1,
    });
    // 重复投递：幂等 noop，不是失败。
    expect(await runtime.resumeCompactPause({ parkId: 1, traceContext })).toBe("not_parked");
  });

  it("releases the park on abort without compacting", async () => {
    const sessionId = createSessionId("compact-pause-abort");
    const eventStore = createTestSessionEventStore();
    const runtime = createTestAgentRuntime(sessionId, { systemPrompt: "test" }, { eventStore });
    const internals = internalsOf(runtime);
    const traceContext = createRootTraceContext({ sessionId });
    await runtime.setCompactPause({ enabled: true, traceContext });

    const controller = new AbortController();
    let caught: unknown;
    const parkPromise = internals
      .parkForCompactPause({ turnTraceContext: traceContext, abortSignal: controller.signal })
      .then(
        () => {
          caught = "resolved";
        },
        (error) => {
          caught = error;
        },
      );
    await waitForCompactPause(runtime, "abort park");
    controller.abort(new Error("test abort"));
    await parkPromise;
    // abort 路径：向上传播取消，不启动压缩；resolver 清除并回落 paused=false。
    expect(caught).toBeInstanceOf(Error);
    expect(runtime.isCompactPaused()).toBe(false);
    expect((await compactPauseEvents(eventStore, sessionId)).at(-1)).toEqual({
      armed: false,
      paused: false,
      parkId: 1,
    });
  });

  it("rejects immediately when the abort signal is already aborted", async () => {
    const sessionId = createSessionId("compact-pause-preaborted");
    const eventStore = createTestSessionEventStore();
    const runtime = createTestAgentRuntime(sessionId, { systemPrompt: "test" }, { eventStore });
    const internals = internalsOf(runtime);
    const traceContext = createRootTraceContext({ sessionId });
    await runtime.setCompactPause({ enabled: true, traceContext });

    const controller = new AbortController();
    controller.abort(new Error("already aborted"));
    let caught: unknown;
    await internals
      .parkForCompactPause({ turnTraceContext: traceContext, abortSignal: controller.signal })
      .then(
        () => {
          caught = "resolved";
        },
        (error) => {
          caught = error;
        },
      );
    expect(caught).toBeInstanceOf(Error);
    expect(runtime.isCompactPaused()).toBe(false);
  });
});

describe("autoCompactIfNeeded park gate", () => {
  it("parks before compaction when armed and resumes into the same compact path", async () => {
    const sessionId = createSessionId("compact-pause-gate");
    const eventStore = createTestSessionEventStore();
    const { runtime, buildContextModel, getCompactModelCalls } = createGateTestRuntime(
      sessionId,
      eventStore,
    );
    const internals = internalsOf(runtime);
    const traceContext = createRootTraceContext({ sessionId });
    seedCompactEligibleHistory(internals, ["first pasted file", "second pasted file"]);
    await runtime.setCompactPause({ enabled: true, traceContext });

    let settled: { outcome?: string; error?: unknown } | undefined;
    const parkPromise = internals
      .autoCompactIfNeeded(traceContext, [], undefined, buildAutoCompactContext(internals, buildContextModel()))
      .then(
        (outcome) => {
          settled = { outcome };
        },
        (error) => {
          settled = { error };
        },
      );
    await waitForCompactPause(runtime, "gate park");
    // park 期间：不发起压缩（无摘要模型调用、无 CompactStarted），turn 挂起。
    expect(settled).toBeUndefined();
    expect(getCompactModelCalls()).toBe(0);
    const duringEvents = await eventStore.getEvents(sessionId);
    expect(
      duringEvents.some((event) => event.type === SessionEventType.CompactStarted),
    ).toBe(false);
    expect((await compactPauseEvents(eventStore, sessionId)).at(-1)).toEqual({
      armed: false,
      paused: true,
      parkId: 1,
    });

    expect(await runtime.resumeCompactPause({ parkId: 1, traceContext })).toBe("resumed");
    await parkPromise;
    expect(settled).toEqual({ outcome: "compacted" });
    expect(getCompactModelCalls()).toBe(1);
    expect((await compactPauseEvents(eventStore, sessionId)).at(-1)).toEqual({
      armed: false,
      paused: false,
      parkId: 1,
    });
  });

  it("consumes the one-shot flag and gives a re-armed park a fresh parkId", async () => {
    const sessionId = createSessionId("compact-pause-one-shot");
    const eventStore = createTestSessionEventStore();
    const { runtime, buildContextModel } = createGateTestRuntime(sessionId, eventStore);
    const internals = internalsOf(runtime);
    const traceContext = createRootTraceContext({ sessionId });
    seedCompactEligibleHistory(internals, ["first pasted file", "second pasted file"]);
    await runtime.setCompactPause({ enabled: true, traceContext });

    // 第一次 park + 恢复。
    let settled: { outcome?: string } | undefined;
    const first = internals
      .autoCompactIfNeeded(traceContext, [], undefined, buildAutoCompactContext(internals, buildContextModel()))
      .then((outcome) => {
        settled = { outcome };
      });
    await waitForCompactPause(runtime, "first park");
    expect(await runtime.resumeCompactPause({ parkId: 1, traceContext })).toBe("resumed");
    await first;
    expect(settled).toEqual({ outcome: "compacted" });

    // 一次性已消费：重新种足历史后，未再 arm 的合格触发直接压缩、不 park。
    seedCompactEligibleHistory(internals, ["third pasted file", "fourth pasted file"]);
    const second = await internals.autoCompactIfNeeded(
      traceContext,
      [],
      undefined,
      buildAutoCompactContext(internals, buildContextModel()),
    );
    expect(second).toBe("compacted");
    expect(runtime.isCompactPaused()).toBe(false);
    expect((await compactPauseEvents(eventStore, sessionId)).at(-1)).toEqual({
      armed: false,
      paused: false,
      parkId: 1,
    });

    // 显式再 arm：再次 park，parkId 递增；上一次的 parkId 是 stale。
    await runtime.setCompactPause({ enabled: true, traceContext });
    seedCompactEligibleHistory(internals, ["fifth pasted file", "sixth pasted file"]);
    let settledSecond: { outcome?: string } | undefined;
    const secondPark = internals
      .autoCompactIfNeeded(traceContext, [], undefined, buildAutoCompactContext(internals, buildContextModel()))
      .then((outcome) => {
        settledSecond = { outcome };
      });
    await waitForCompactPause(runtime, "second park");
    expect((await compactPauseEvents(eventStore, sessionId)).at(-1)).toEqual({
      armed: false,
      paused: true,
      parkId: 2,
    });
    expect(await runtime.resumeCompactPause({ parkId: 1, traceContext })).toBe("stale");
    expect(runtime.isCompactPaused()).toBe(true);
    expect(await runtime.resumeCompactPause({ parkId: 2, traceContext })).toBe("resumed");
    await secondPark;
    expect(settledSecond).toEqual({ outcome: "compacted" });
  });

  it("leaves the proactive path untouched while disarmed", async () => {
    const sessionId = createSessionId("compact-pause-disarmed");
    const eventStore = createTestSessionEventStore();
    const { runtime, buildContextModel, getCompactModelCalls } = createGateTestRuntime(
      sessionId,
      eventStore,
    );
    const internals = internalsOf(runtime);
    const traceContext = createRootTraceContext({ sessionId });
    seedCompactEligibleHistory(internals, ["first pasted file", "second pasted file"]);

    const outcome = await internals.autoCompactIfNeeded(
      traceContext,
      [],
      undefined,
      buildAutoCompactContext(internals, buildContextModel()),
    );
    expect(outcome).toBe("compacted");
    expect(getCompactModelCalls()).toBe(1);
    expect(runtime.isCompactPaused()).toBe(false);
    expect(await compactPauseEvents(eventStore, sessionId)).toEqual([]);
  });

  it("disarms before firing without parking", async () => {
    const sessionId = createSessionId("compact-pause-disarm-before");
    const eventStore = createTestSessionEventStore();
    const { runtime, buildContextModel } = createGateTestRuntime(sessionId, eventStore);
    const internals = internalsOf(runtime);
    const traceContext = createRootTraceContext({ sessionId });
    await runtime.setCompactPause({ enabled: true, traceContext });
    await runtime.setCompactPause({ enabled: false, traceContext });
    seedCompactEligibleHistory(internals, ["first pasted file", "second pasted file"]);

    const outcome = await internals.autoCompactIfNeeded(
      traceContext,
      [],
      undefined,
      buildAutoCompactContext(internals, buildContextModel()),
    );
    expect(outcome).toBe("compacted");
    expect(runtime.isCompactPaused()).toBe(false);
    expect((await compactPauseEvents(eventStore, sessionId)).at(-1)).toEqual({
      armed: false,
      paused: false,
      parkId: 0,
    });
  });

  it("does not intercept or consume the armed flag on the reactive fallback", async () => {
    const sessionId = createSessionId("compact-pause-reactive");
    const eventStore = createTestSessionEventStore();
    const { runtime, buildContextModel, getCompactModelCalls } = createGateTestRuntime(
      sessionId,
      eventStore,
    );
    const internals = internalsOf(runtime);
    const traceContext = createRootTraceContext({ sessionId });
    seedCompactEligibleHistory(internals, ["first pasted file", "second pasted file"]);
    await runtime.setCompactPause({ enabled: true, traceContext });

    const outcome = await internals.reactiveCompactAfterContextExceeded(
      createContextExceededError(),
      traceContext,
      [],
      undefined,
      buildReactiveContext(internals, buildContextModel()),
    );
    expect(outcome).toBe("compacted");
    expect(getCompactModelCalls()).toBe(1);
    // 闸只在主动路径：reactive 照常执行，armed 原样保留。
    expect(runtime.isCompactPaused()).toBe(false);
    expect((await compactPauseEvents(eventStore, sessionId)).at(-1)).toEqual({
      armed: true,
      paused: false,
      parkId: 0,
    });
  });
});
function createCompactPauseEntryStore() {
  const entries: SessionEntryInfo[] = [];
  const store = {
    saveSessionEntry: async (input: SessionEntryInfo) => {
      entries.push(input);
    },
    sessionEntries: async ({ type }: { type?: string }) =>
      entries.filter((entry) => type === undefined || entry.type === type),
  } as unknown as SessionStorePort;
  return { entries, store };
}

function lastCompactPauseEntry(entries: readonly SessionEntryInfo[]) {
  return entries.filter((entry) => entry.type === SESSION_ENTRY_COMPACT_PAUSE).at(-1);
}

describe("compact-pause durable park（重启后可恢复）", () => {
  it("park 写持久标记，resume 与 abort 收尾清除", async () => {
    const sessionId = createSessionId("compact-pause-durable");
    const eventStore = createTestSessionEventStore();
    const { entries, store } = createCompactPauseEntryStore();
    const runtime = createTestAgentRuntime(
      sessionId,
      { systemPrompt: "test" },
      { eventStore, sessionStore: store },
    );
    const internals = internalsOf(runtime);
    const traceContext = createRootTraceContext({ sessionId });
    await runtime.setCompactPause({ enabled: true, traceContext });

    const parkPromise = internals.parkForCompactPause({
      turnTraceContext: traceContext,
      abortSignal: undefined,
    });
    await waitForCompactPause(runtime, "durable park");
    expect(lastCompactPauseEntry(entries)?.data).toEqual({ paused: true, parkId: 1 });

    expect(await runtime.resumeCompactPause({ parkId: 1, traceContext })).toBe("resumed");
    await parkPromise;
    expect(lastCompactPauseEntry(entries)?.data).toEqual({ paused: false, parkId: 1 });

    // abort 收尾同样清标记：重启后不再误报 paused。
    await runtime.setCompactPause({ enabled: true, traceContext });
    const controller = new AbortController();
    const abortPark = internals
      .parkForCompactPause({ turnTraceContext: traceContext, abortSignal: controller.signal })
      .catch(() => undefined);
    await waitForCompactPause(runtime, "durable abort park");
    expect(lastCompactPauseEntry(entries)?.data).toEqual({ paused: true, parkId: 2 });
    controller.abort(new Error("test abort"));
    await abortPark;
    expect(lastCompactPauseEntry(entries)?.data).toEqual({ paused: false, parkId: 2 });
  });

  it("重启读 entry 重建 paused，resume 以 skipInputRecord 续跑原输入且不新增 user 消息", async () => {
    const sessionId = createSessionId("compact-pause-restart");
    const eventStore = createTestSessionEventStore();
    const { entries, store } = createCompactPauseEntryStore();
    const traceContext = createRootTraceContext({ sessionId });
    const runtime = createTestAgentRuntime(
      sessionId,
      { systemPrompt: "test" },
      { eventStore, sessionStore: store },
    );
    await runtime.setCompactPause({ enabled: true, traceContext });
    // 模拟进程死亡：park 后不再 resolve，marker 保持 paused。
    void internalsOf(runtime).parkForCompactPause({
      turnTraceContext: traceContext,
      abortSignal: undefined,
    });
    await waitForCompactPause(runtime, "restart park");
    expect(lastCompactPauseEntry(entries)?.data).toEqual({ paused: true, parkId: 1 });

    const messages = [
      {
        info: { id: "msg-user-1", sessionID: sessionId, role: "user", time: { created: 1 } },
        parts: [{ type: "text", text: "run the long task" }],
      },
    ] as unknown as MessageWithParts[];
    const restoredEventStore = createTestSessionEventStore();
    const restored = createTestAgentRuntime(
      sessionId,
      { systemPrompt: "test" },
      { eventStore: restoredEventStore, sessionStore: store },
    );
    await internalsOf(restored).restoreCompactPauseFromStore(messages, traceContext);
    expect(restored.isCompactPaused()).toBe(true);
    expect((await compactPauseEvents(restoredEventStore, sessionId)).at(-1)).toEqual({
      armed: false,
      paused: true,
      parkId: 1,
    });

    const admitCalls: Array<{
      input: string;
      options?: Record<string, unknown>;
    }> = [];
    (restored as unknown as { admitPrompt: (...args: never[]) => Promise<unknown> }).admitPrompt =
      async (input: string, _attachments: unknown, options?: Record<string, unknown>) => {
        admitCalls.push({ input, options });
        return { kind: "started", turnId: "turn-restored" };
      };
    expect(await restored.resumeCompactPause({ parkId: 99, traceContext })).toBe("stale");
    expect(admitCalls).toHaveLength(0);
    expect(await restored.resumeCompactPause({ parkId: 1, traceContext })).toBe("resumed");
    expect(admitCalls).toHaveLength(1);
    expect(admitCalls[0]?.input).toBe("run the long task");
    expect(admitCalls[0]?.options).toMatchObject({
      skipInputRecord: true,
      recordedInputMessageId: "msg-user-1",
    });
    expect(restored.isCompactPaused()).toBe(false);
    expect(lastCompactPauseEntry(entries)?.data).toEqual({ paused: false, parkId: 1 });
    // 重复投递：锚点已消费，不再续跑第二次。
    expect(await restored.resumeCompactPause({ parkId: 1, traceContext })).toBe("not_parked");
    expect(admitCalls).toHaveLength(1);
  });

  it("entry 无 paused 或锚点缺失时恢复保持未 park", async () => {
    const sessionId = createSessionId("compact-pause-restore-empty");
    const eventStore = createTestSessionEventStore();
    const { store } = createCompactPauseEntryStore();
    const runtime = createTestAgentRuntime(
      sessionId,
      { systemPrompt: "test" },
      { eventStore, sessionStore: store },
    );
    const traceContext = createRootTraceContext({ sessionId });
    await internalsOf(runtime).restoreCompactPauseFromStore([], traceContext);
    expect(runtime.isCompactPaused()).toBe(false);
    expect(await compactPauseEvents(eventStore, sessionId)).toEqual([]);
  });
});
