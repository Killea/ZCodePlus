import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  SESSION_ENTRY_PROMPT_SNAPSHOT,
  createRootTraceContext,
  createSessionId,
  type FileSystemPort,
  type ModelRequest,
  type ModelResult,
  type SessionEntryInfo,
} from "@zcode/contracts";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestModelSelection } from "./test-model-selection.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createTestModelFactory } from "./test-runtime-model.js";
import { createRecordingMessageStore } from "./runtime-output-token-continuation-test-helpers.js";
import type { ToolEntry } from "../src/tool/types.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import type { AgentRuntimeConfig, AgentRuntimeDeps } from "../src/runtime/types.js";
import type { RuntimeMessageEntry } from "../src/agent/message-history.js";
import { rebuildContextPrefix } from "../src/runtime/methods/context-refresh.js";
import { createTurnModel } from "../src/runtime/methods/turn-model.js";
import {
  buildForkedPromptSnapshotEntry,
  recordPromptSnapshot,
  type PromptSnapshot,
} from "../src/runtime/helpers/prompt-snapshot.js";

const done: ModelResult = {
  finishReason: "stop",
  text: "Done.",
  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
};
let sessionId: ReturnType<typeof createSessionId>;
let store: ReturnType<typeof createStore>;
let requests: ModelRequest[];
const respond = vi.fn<(request: ModelRequest) => Promise<ModelResult>>();

/** 录制 store 加上 session entry 的读写；rewind 的分支信息用 updateSession 承接。 */
function createStore() {
  const recording = createRecordingMessageStore();
  const entries = new Map<string, SessionEntryInfo>();
  let writes = 0;
  const store = Object.assign(recording, {
    entries,
    async saveSessionEntry(entry: SessionEntryInfo) {
      if (entry.type === SESSION_ENTRY_PROMPT_SNAPSHOT) writes += 1;
      entries.set(entry.id, structuredClone(entry));
    },
    async sessionEntries(input: { sessionID: string; type?: string }) {
      return [...entries.values()].filter(
        (entry) =>
          entry.sessionID === input.sessionID && (!input.type || entry.type === input.type),
      );
    },
    async setRevert(input: { sessionID: string; revert: unknown }) {
      await recording.updateSession({ id: input.sessionID, revert: input.revert } as never);
    },
  });
  // Object.assign 会把对象字面量里的 getter 求值成静态值；defineProperty 保留实时读取（非枚举，
  // 不进 Object.keys/展开）。用于验证「一致即零写入」的 cache 保持语义。
  Object.defineProperty(store, "snapshotWrites", { get: () => writes });
  return store;
}

function createRuntime(
  config: Partial<AgentRuntimeConfig> = {},
  deps: Partial<AgentRuntimeDeps> = {},
  sessionStore: ReturnType<typeof createStore> = store,
) {
  return createTestAgentRuntime(
    sessionId,
    {
      mode: "yolo",
      compact: { enabled: false },
      titleGeneration: { enabled: false },
      systemPrompt: "Rules v1",
      ...config,
    },
    {
      eventStore: createTestSessionEventStore(),
      sessionStore: sessionStore as never,
      modelFactory: createTestModelFactory({
        generateText: async (request) => {
          requests.push(structuredClone({ ...request, abortSignal: undefined }));
          return respond(request);
        },
      }),
      ...deps,
    },
  );
}

function probeTool(name: string, description: string): ToolEntry {
  return {
    inputSchema: { type: "object", properties: { value: { type: "string" } } },
    metadata: {
      name,
      description,
      concurrentSafe: true,
      destructive: false,
      needsApproval: false,
      readOnly: true,
      riskLevel: "low",
      sideEffectScope: "none",
    },
    handler: async () => "probed",
  } as ToolEntry;
}

/** 冷恢复：新 store 复制已保存的消息与 entry，新 runtime 从中恢复。 */
async function resume(
  config: Partial<AgentRuntimeConfig> = {},
  tools: ToolEntry[] = [],
  prepare?: (cold: ReturnType<typeof createStore>) => void,
) {
  const cold = createStore();
  await cold.createSession(await store.getSession(sessionId));
  cold.savedMessages.push(...structuredClone(store.savedMessages));
  cold.savedParts.push(...structuredClone(store.savedParts));
  for (const [id, entry] of store.entries) cold.entries.set(id, structuredClone(entry));
  prepare?.(cold);
  const runtime = createRuntime(config, {}, cold);
  for (const tool of tools) runtime.getToolRegistry().register(tool);
  await runtime.resumeFromStore();
  return { runtime, cold };
}

const systemTexts = (request: ModelRequest | undefined) =>
  (request?.messages ?? [])
    .filter((message) => message.role === "system")
    .map((message) => String(message.content));
const toolShape = (request: ModelRequest | undefined) =>
  (request?.tools ?? []).map(({ name, description, inputSchema }) => ({
    name,
    description,
    inputSchema,
  }));
const snapshotOf = (value: ReturnType<typeof createStore>) =>
  [...value.entries.values()].find((entry) => entry.type === SESSION_ENTRY_PROMPT_SNAPSHOT)
    ?.data as (PromptSnapshot & { cleared?: true }) | undefined;
const recordedSystem = (value: ReturnType<typeof createStore>) =>
  (snapshotOf(value)?.system ?? []).map((message) => String(message.content)).join("");
const prefixSystem = (entries: readonly RuntimeMessageEntry[]) =>
  entries
    .flatMap((entry) =>
      entry.kind !== "attachment" && entry.message.role === "system"
        ? [String(entry.message.content)]
        : [],
    )
    .join("");
const trace = () => createRootTraceContext({ sessionId });

beforeEach(() => {
  sessionId = createSessionId();
  store = createStore();
  requests = [];
  respond.mockReset().mockResolvedValue(done);
});

describe("prompt snapshot", () => {
  it("records the first request, sends the changed system right away, and keeps tools current", async () => {
    const runtime = createRuntime();
    runtime.getToolRegistry().register(probeTool("Probe", "Probe v1"));
    await runtime.executeTurn("first");
    const first = requests.at(-1);
    const recorded = snapshotOf(store);
    expect(recorded?.model).toEqual({
      providerId: expect.any(String),
      modelId: expect.any(String),
    });
    expect(recorded?.system.map((message) => String(message.content)).join("")).toContain(
      "Rules v1",
    );
    // 只记录 system：MCP 工具在会话中途会变，记录的工具列表无法保持不变。
    expect(recorded).not.toHaveProperty("tools");

    // 修复原因：system 变更（升级、全局记忆勾选/取消、段落增删）即时生效——内容一致才复用（保
    // prompt cache），不一致就按当前代码重记录；工具始终按当前注册表。
    const { runtime: cold } = await resume({ systemPrompt: "Rules v2" }, [
      probeTool("Probe", "Probe v2"),
    ]);
    await cold.executeTurn("resumed");
    const resumed = requests.at(-1);
    expect(systemTexts(resumed).join("")).toContain("Rules v2");
    expect(systemTexts(resumed)).not.toEqual(systemTexts(first));
    expect(toolShape(first).find((tool) => tool.name === "Probe")?.description).toBe("Probe v1");
    expect(toolShape(resumed).find((tool) => tool.name === "Probe")?.description).toBe("Probe v2");
  });

  it("re-records for a new session model and leaves it alone for a temporary model", async () => {
    const runtime = createRuntime();
    await runtime.executeTurn("first");
    const recordedModel = snapshotOf(store)?.model;

    const { runtime: cold, cold: coldStore } = await resume({ systemPrompt: "Rules v2" });
    const internal = cold as unknown as AgentRuntimeInternal;
    internal.setSessionModelSelection(createTestModelSelection("test/other-model"));
    await cold.executeTurn("resumed");
    // 会话模型变了：按当前代码组装，并为新模型记录。
    expect(systemTexts(requests.at(-1)).join("")).toContain("Rules v2");
    expect(snapshotOf(coldStore)?.model).toEqual({ providerId: "test", modelId: "other-model" });
    expect(snapshotOf(coldStore)?.model).not.toEqual(recordedModel);

    // 固定执行模型（例如闲时执行）不写快照，也不改已有的快照。
    const before = structuredClone(snapshotOf(coldStore));
    await recordPromptSnapshot(internal, {
      model: { providerId: "test", modelId: "temporary" } as never,
      modelSelectionScope: "execution",
      entries: [],
      traceContext: createRootTraceContext({ sessionId }),
    });
    expect(snapshotOf(coldStore)).toEqual(before);
  });

  it("clears the snapshot after compaction and records the current code again", async () => {
    const runtime = createRuntime();
    await runtime.executeTurn("first");
    const internal = runtime as unknown as AgentRuntimeInternal;
    // 修复原因：system 文本变了（模拟新代码/全局记忆变化），不再冻结旧快照——按当前代码生效并重记录。
    internal.config.systemPrompt = "Rules v2";
    await runtime.executeTurn("second");
    expect(systemTexts(requests.at(-1)).join("")).toContain("Rules v2");

    const compacted = await internal.compactActiveConversation(
      undefined,
      createRootTraceContext({ sessionId }),
      [],
      {},
    );
    expect(compacted.outcome).toBe("compacted");
    expect(snapshotOf(store)).toEqual({ cleared: true });
    // compaction 返回的前缀已按当前代码重建。
    expect(
      compacted.entries
        .filter((entry) => entry.kind !== "attachment" && entry.message.role === "system")
        .map((entry) => (entry.kind === "attachment" ? "" : String(entry.message.content)))
        .join(""),
    ).toContain("Rules v2");

    await runtime.executeTurn("after compact");
    expect(systemTexts(requests.at(-1)).join("")).toContain("Rules v2");
    expect(
      snapshotOf(store)
        ?.system.map((message) => String(message.content))
        .join(""),
    ).toContain("Rules v2");
  });

  it("reuses the recorded system with zero writes while it stays identical, and re-records on change", async () => {
    const runtime = createRuntime();
    await runtime.executeTurn("first");
    const writes0 = store.snapshotWrites;
    // system 未变化：后续请求复用记录字节，不再写 session_entry（prompt cache 命中的前提）。
    await runtime.executeTurn("second");
    await runtime.executeTurn("third");
    expect(store.snapshotWrites).toBe(writes0);
    expect(systemTexts(requests.at(-1)).join("")).toContain("Rules v1");

    // system 变化（全局记忆勾选/取消、段落增删等）：即时生效并按当前代码覆盖同一行。
    const internal = runtime as unknown as AgentRuntimeInternal;
    internal.config.systemPrompt = "Rules v2";
    await runtime.executeTurn("fourth");
    expect(systemTexts(requests.at(-1)).join("")).toContain("Rules v2");
    expect(store.snapshotWrites).toBe(writes0 + 1);
    expect(
      snapshotOf(store)
        ?.system.map((message) => String(message.content))
        .join(""),
    ).toContain("Rules v2");
  });

  it("does not use a snapshot outside a main session", async () => {
    const runtime = createRuntime();
    const internal = runtime as unknown as AgentRuntimeInternal;
    internal.config.taskType = "subagent_child";
    await recordPromptSnapshot(internal, {
      model: { providerId: "test", modelId: "default-runtime-model" } as never,
      entries: [],
      traceContext: createRootTraceContext({ sessionId }),
    });
    expect(snapshotOf(store)).toBeUndefined();
  });

  it("copies the snapshot to a forked child session", async () => {
    const runtime = createRuntime();
    await runtime.executeTurn("first");
    const internal = runtime as unknown as AgentRuntimeInternal;
    const childId = createSessionId();
    const entry = buildForkedPromptSnapshotEntry(internal, childId);
    expect(entry).toMatchObject({
      id: `${childId}:runtime-prompt-snapshot`,
      sessionID: childId,
      type: SESSION_ENTRY_PROMPT_SNAPSHOT,
      touchSession: false,
      data: internal.promptSnapshot,
    });
  });

  it("keeps requests working when the snapshot cannot be read or written", async () => {
    const failingWrite = createStore();
    const save = failingWrite.saveSessionEntry;
    failingWrite.saveSessionEntry = async (entry) => {
      if (entry.type === SESSION_ENTRY_PROMPT_SNAPSHOT) throw new Error("disk full");
      return save(entry);
    };
    const runtime = createRuntime({}, {}, failingWrite);
    const outcome = await runtime.executeTurn("first");
    expect(outcome).toBeDefined();
    expect(requests).toHaveLength(1);

    await createRuntime().executeTurn("record");
    const { runtime: cold } = await resume({}, [], (coldStore) => {
      const read = coldStore.sessionEntries;
      coldStore.sessionEntries = async (input) => {
        if (input.type === SESSION_ENTRY_PROMPT_SNAPSHOT) throw new Error("busy");
        return read(input);
      };
    });
    await cold.executeTurn("resumed");
    expect(requests).toHaveLength(3);
  });

  it("does not record a snapshot for a model other than the session model", async () => {
    const internal = createRuntime() as unknown as AgentRuntimeInternal;
    // 降级模型：不是固定执行作用域，但也不是会话模型。
    await recordPromptSnapshot(internal, {
      model: createTurnModel(internal, { selection: createTestModelSelection("test/fallback") }),
      entries: [],
      traceContext: trace(),
    });
    expect(snapshotOf(store)).toBeUndefined();
  });

  it("bypasses the snapshot for a temporary model and does not re-record for the session model on a read", async () => {
    const runtime = createRuntime();
    await runtime.executeTurn("first");
    const internal = runtime as unknown as AgentRuntimeInternal;
    const recorded = structuredClone(snapshotOf(store));
    internal.config.systemPrompt = "Rules v2";

    const temporary = createTurnModel(internal, {
      selection: createTestModelSelection("test/temporary"),
    });
    await recordPromptSnapshot(internal, { model: temporary, entries: [], traceContext: trace() });
    // 临时模型不用也不改快照：system 按当前代码。
    expect(prefixSystem(rebuildContextPrefix(internal, { model: temporary }))).toContain(
      "Rules v2",
    );
    // 修复原因：system 已变化（v2），会话模型按当前构建发送；读侧（rebuildContextPrefix）不写快照
    // （它同时服务临时模型/配置刷新/rewind，写了会误改会话状态）；覆盖只发生在记录边界。
    expect(
      prefixSystem(rebuildContextPrefix(internal, { model: createTurnModel(internal) })),
    ).toContain("Rules v2");
    expect(snapshotOf(store)).toEqual(recorded);
  });

  it("keeps the snapshot when a rewind cuts the history", async () => {
    const runtime = createRuntime();
    await runtime.executeTurn("first");
    await runtime.executeTurn("second");
    const recorded = structuredClone(snapshotOf(store));
    // 冷恢复沿用同一 system（Rules v1）：内容一致 → 复用快照、零写入（保 prompt cache）。
    const { runtime: cold, cold: coldStore } = await resume();
    const second = coldStore.savedParts.find(
      (part) => (part as { text?: string }).text === "second",
    );
    expect(second).toBeDefined();
    await cold.rewindConversationToMessage({
      events: [],
      targetMessageId: second!.messageID,
      traceContext: trace(),
    });
    await cold.executeTurn("edited");
    expect(systemTexts(requests.at(-1)).join("")).toContain("Rules v1");
    expect(snapshotOf(coldStore)).toEqual(recorded);
  });

  it.each([
    ["no snapshot (an older session)", undefined],
    ["unreadable snapshot data", { model: "broken" }],
  ])("records the current code when a resumed session has %s", async (_label, data) => {
    const runtime = createRuntime();
    await runtime.executeTurn("first");
    const id = `${sessionId}:runtime-prompt-snapshot`;
    if (data === undefined) store.entries.delete(id);
    else store.entries.get(id)!.data = data;

    const { runtime: cold, cold: coldStore } = await resume({ systemPrompt: "Rules v2" });
    await cold.executeTurn("resumed");
    expect(systemTexts(requests.at(-1)).join("")).toContain("Rules v2");
    expect(recordedSystem(coldStore)).toContain("Rules v2");
  });

  it("assembles and records again when a cold resume finds the cleared snapshot", async () => {
    const runtime = createRuntime();
    await runtime.executeTurn("first");
    const compacted = await (runtime as unknown as AgentRuntimeInternal).compactActiveConversation(
      undefined,
      trace(),
      [],
      {},
    );
    expect(compacted.outcome).toBe("compacted");
    expect(snapshotOf(store)).toEqual({ cleared: true });

    const { runtime: cold, cold: coldStore } = await resume({ systemPrompt: "Rules v2" });
    await cold.executeTurn("resumed");
    expect(systemTexts(requests.at(-1)).join("")).toContain("Rules v2");
    expect(recordedSystem(coldStore)).toContain("Rules v2");
  });

  it("sends the recorded system for a manual compact right after a cold resume", async () => {
    await createRuntime().executeTurn("first");
    // 冷恢复沿用同一 system（Rules v1）：内容一致 → 手动压缩的前缀复用记录字节（零写入）。
    const { runtime: cold, cold: coldStore } = await resume();
    const before = requests.length;

    await cold.executeTurn("/compact");

    // 手动 /compact 也经过轮次入口：入口先按本轮模型重建前缀，system 未变化时复用记录的字节。
    expect(requests).toHaveLength(before + 1);
    expect(systemTexts(requests[before]).join("")).toContain("Rules v1");
    expect(snapshotOf(coldStore)).toEqual({ cleared: true });
  });

  it("clears the stored snapshot on compaction even when the resume could not read it", async () => {
    await createRuntime().executeTurn("first");
    const { runtime: unread, cold: unreadStore } = await resume(
      { systemPrompt: "Rules v2" },
      [],
      (coldStore) => {
        const read = coldStore.sessionEntries;
        coldStore.sessionEntries = async (input) => {
          if (input.type === SESSION_ENTRY_PROMPT_SNAPSHOT) throw new Error("busy");
          return read(input);
        };
      },
    );

    await unread.executeTurn("/compact");

    // 读取失败时内存里没有快照，但库里还是压缩前的那一行；压缩必须照样写清除标记。
    expect(snapshotOf(unreadStore)).toEqual({ cleared: true });
    store = unreadStore;
    const { runtime: next, cold: nextStore } = await resume({ systemPrompt: "Rules v3" });
    await next.executeTurn("after compact");
    expect(systemTexts(requests.at(-1)).join("")).toContain("Rules v3");
    expect(systemTexts(requests.at(-1)).join("")).not.toContain("Rules v1");
    expect(recordedSystem(nextStore)).toContain("Rules v3");
  });
});

describe("prompt snapshot with global memory", () => {
  // 全局记忆逐条 opt-in：仅当本轮 intent 携带选择且条目加载成功才注入。这里用默认 system prompt
  // + fileSystemPort mock 驱动完整链路（intent → loadTurnGlobalMemories → builder 注入 → 快照记录），
  // 验证选中/取消即时生效，不再冻结到下一次 compaction（全局记忆注入 bug 的回归）。
  const gmPort = {
    readTextFile: async ({ path }: { path: string }) =>
      path.endsWith("codex-pi.md") ? { content: "CODEX-PI-GM-BODY" } : { content: "" },
    writeTextFile: async () => {},
  } as unknown as FileSystemPort;
  const gmConfig: Partial<AgentRuntimeConfig> = {
    systemPrompt: undefined,
    memory: { globalEnabled: true, cliStorageRoot: "/gm-root" },
  };
  const selectGm = (ids: readonly string[]) => ({ intent: { includedGlobalMemoryIds: ids } });

  it("injects selected global memory immediately, reuses it while identical, drops it on deselection", async () => {
    const runtime = createRuntime(gmConfig, { fileSystemPort: gmPort });

    // 首轮无选择：system 没有 "# Global Memory" 段；记录首个快照。
    await runtime.executeTurn("t1");
    expect(systemTexts(requests.at(-1)).join("")).not.toContain("# Global Memory");
    const writesAfterFirst = store.snapshotWrites;

    // 修复原因：勾选 GM 时 leading system 真实变化（GM 段出现），matchingPromptSnapshot 内容比对
    // 不命中 → 立即覆盖同一行并按当前渲染生效，不再冻结到压缩（用户 bug：勾选了却看不到）。
    await runtime.executeTurn("t2", undefined, selectGm(["codex-pi"]));
    const withGm = systemTexts(requests.at(-1)).join("");
    expect(withGm).toContain("# Global Memory");
    expect(withGm).toContain("CODEX-PI-GM-BODY");
    expect(store.snapshotWrites).toBe(writesAfterFirst + 1);

    // 再次勾选（渲染逐字一致）→ 复用记录字节、零写入（保 prompt cache，不抖动）。
    await runtime.executeTurn("t3", undefined, selectGm(["codex-pi"]));
    expect(systemTexts(requests.at(-1)).join("")).toContain("# Global Memory");
    expect(store.snapshotWrites).toBe(writesAfterFirst + 1);

    // 修复原因：取消勾选（显式空数组）后 GM 段消失——反向泄漏修复（某一轮勾选的记忆不再在取消后
    // 继续到达模型）。内容比对不命中 → 覆盖同一行。
    await runtime.executeTurn("t4", undefined, selectGm([]));
    expect(systemTexts(requests.at(-1)).join("")).not.toContain("# Global Memory");
    expect(store.snapshotWrites).toBe(writesAfterFirst + 2);

    // 全程单行覆盖（无墓碑），最终内容是第 4 轮的 system（无 GM）。
    expect(
      [...store.entries.values()].filter((entry) => entry.type === SESSION_ENTRY_PROMPT_SNAPSHOT),
    ).toHaveLength(1);
    expect(recordedSystem(store)).not.toContain("# Global Memory");
  });
});
