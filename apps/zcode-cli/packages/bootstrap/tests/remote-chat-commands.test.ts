// 远程链接对话命令面（docs/conversation-product-protocol.md「远程链接对话」）：
// setRemoteChat / pingRemoteChat 直达 runtime；sendText 的 remote-api 守卫；
// steerQueuedItem 只引导 remote-api 排队项。形态与 v4-native-goal-compact.test.ts 一致。
import { describe, expect, it, vi } from "vitest";
import type { CommandEnvelope } from "@zcode/shared/zcode-protocol-v4";
import { V4CommandExecutor } from "../src/zcode-protocol-v4/commands/executor.js";
import type {
  V4CommandCoreHost,
  V4SessionRecordView,
} from "../src/zcode-protocol-v4/commands/types.js";

function makeApp(overrides: Record<string, unknown> = {}) {
  return {
    sessionId: "s1",
    runtime: {
      getActiveTurnInfo: vi.fn().mockReturnValue(undefined),
      setExecutionState: vi.fn().mockResolvedValue(undefined),
      isCompactPaused: vi.fn().mockReturnValue(false),
      isRemoteChatEnabled: vi.fn().mockReturnValue(false),
      isRemoteChatTokenValid: vi.fn().mockReturnValue(true),
      setRemoteChat: vi.fn().mockResolvedValue(undefined),
      stopActiveForegroundExecution: vi.fn().mockResolvedValue(undefined),
    },
    getModel: vi.fn().mockReturnValue("primary-provider/default-model"),
    getThoughtLevel: vi.fn().mockReturnValue("high"),
    getMode: vi.fn().mockReturnValue("auto"),
    submitPrompt: vi.fn().mockResolvedValue({}),
    steerTurn: vi.fn().mockResolvedValue({ kind: "queued" }),
    sendInput: vi.fn().mockResolvedValue({ kind: "started_turn" }),
    reserveQueueItem: vi.fn().mockResolvedValue(true),
    releaseQueueItemReservation: vi.fn().mockResolvedValue(true),
    removeQueueItem: vi.fn().mockResolvedValue(true),
    ...overrides,
  };
}

function makeRecord(
  overrides: Partial<V4SessionRecordView> & { app?: ReturnType<typeof makeApp> } = {},
): V4SessionRecordView {
  return {
    app: (overrides.app ?? makeApp()) as unknown as V4SessionRecordView["app"],
    workspace: { workspacePath: "/w" },
    persistence: "immediate",
    traceContext: { traceId: "trace-1" },
    ...overrides,
  } as V4SessionRecordView;
}

function makeHost(
  record: V4SessionRecordView,
  overrides: Partial<V4CommandCoreHost> = {},
): V4CommandCoreHost {
  return {
    getRecord: (id) => (id === "s1" ? record : undefined),
    ...overrides,
  };
}

function envelope(type: string, payload: unknown): CommandEnvelope {
  return {
    type,
    payload,
    sessionId: "s1",
    commandId: "cmd-1",
    baseRevision: 0,
  } as unknown as CommandEnvelope;
}

describe("v4 远程链接对话命令", () => {
  it("setRemoteChat / pingRemoteChat / steerQueuedItem 已原生", () => {
    const executor = new V4CommandExecutor(makeHost(makeRecord()));
    expect(executor.supports("setRemoteChat")).toBe(true);
    expect(executor.supports("pingRemoteChat")).toBe(true);
    expect(executor.supports("steerQueuedItem")).toBe(true);
  });

  it("setRemoteChat 直达 runtime 控制方法，不走 submitPrompt / steerTurn", async () => {
    const app = makeApp();
    await new V4CommandExecutor(makeHost(makeRecord({ app }))).execute(
      envelope("setRemoteChat", { enabled: true }),
    );
    expect(app.runtime.setRemoteChat).toHaveBeenCalledWith(
      expect.objectContaining({ enabled: true }),
    );
    expect(app.submitPrompt).not.toHaveBeenCalled();
    expect(app.steerTurn).not.toHaveBeenCalled();
  });

  it("setRemoteChat 只读子会话拒绝直接开启，不触达 runtime", async () => {
    const app = makeApp();
    await expect(
      new V4CommandExecutor(makeHost(makeRecord({ app, taskType: "subagent_child" }))).execute(
        envelope("setRemoteChat", { enabled: true }),
      ),
    ).rejects.toMatchObject({ reasonCode: "guard.subagentReadOnly" });
    expect(app.runtime.setRemoteChat).not.toHaveBeenCalled();
  });

  it("pingRemoteChat：开启 accepted，未开启 rejected remoteChatDisabled", async () => {
    const enabledApp = makeApp();
    enabledApp.runtime.isRemoteChatEnabled.mockReturnValue(true);
    await expect(
      new V4CommandExecutor(makeHost(makeRecord({ app: enabledApp }))).execute(
        envelope("pingRemoteChat", {}),
      ),
    ).resolves.toBeUndefined();
    await expect(
      new V4CommandExecutor(makeHost(makeRecord({ app: makeApp() }))).execute(
        envelope("pingRemoteChat", {}),
      ),
    ).rejects.toMatchObject({ reasonCode: "remoteChatDisabled" });
  });

  it("pingRemoteChat：携带 token 时校验本会话 token，不匹配 rejected remoteChatTokenMismatch", async () => {
    const enabledApp = makeApp();
    enabledApp.runtime.isRemoteChatEnabled.mockReturnValue(true);
    enabledApp.runtime.isRemoteChatTokenValid.mockReturnValue(false);
    await expect(
      new V4CommandExecutor(makeHost(makeRecord({ app: enabledApp }))).execute(
        envelope("pingRemoteChat", { token: "wrong" }),
      ),
    ).rejects.toMatchObject({ reasonCode: "remoteChatTokenMismatch" });
    expect(enabledApp.runtime.isRemoteChatTokenValid).toHaveBeenCalledWith("wrong");

    const okApp = makeApp();
    okApp.runtime.isRemoteChatEnabled.mockReturnValue(true);
    okApp.runtime.isRemoteChatTokenValid.mockReturnValue(true);
    await expect(
      new V4CommandExecutor(makeHost(makeRecord({ app: okApp }))).execute(
        envelope("pingRemoteChat", { token: "right" }),
      ),
    ).resolves.toBeUndefined();
  });

  it("sendText remote-api 守卫：未开启在副作用前拒绝", async () => {
    const app = makeApp();
    await expect(
      new V4CommandExecutor(makeHost(makeRecord({ app }))).execute(
        envelope("sendText", { text: "hi", source: { kind: "remote-api" } }),
      ),
    ).rejects.toMatchObject({ reasonCode: "remoteChatDisabled" });
    expect(app.sendInput).not.toHaveBeenCalled();
  });

  it("sendText remote-api 守卫：park 期间拒绝，不打扰等待", async () => {
    const app = makeApp();
    app.runtime.isRemoteChatEnabled.mockReturnValue(true);
    app.runtime.isCompactPaused.mockReturnValue(true);
    await expect(
      new V4CommandExecutor(makeHost(makeRecord({ app }))).execute(
        envelope("sendText", { text: "hi", source: { kind: "remote-api" } }),
      ),
    ).rejects.toMatchObject({ reasonCode: "remoteChatCompactPaused" });
    expect(app.sendInput).not.toHaveBeenCalled();
  });

  it("steerQueuedItem：非 remote-api 排队项拒绝，不 reserve", async () => {
    const app = makeApp();
    const host = makeHost(makeRecord({ app }), {
      getQueueItem: () =>
        ({
          queueItemId: "q1",
          sourceCommandId: "cmd-orig",
          text: "local text",
          kind: "sendText",
          order: { admissionSeq: 1 },
          delivery: { requested: "queue", admitted: "queue" },
          source: { kind: "session", sessionId: "s1" },
        }) as never,
    });
    await expect(
      new V4CommandExecutor(host).execute(envelope("steerQueuedItem", { queueItemId: "q1" })),
    ).rejects.toMatchObject({ reasonCode: "guard.remoteChatNotRemoteItem" });
    expect(app.reserveQueueItem).not.toHaveBeenCalled();
  });

  it("steerQueuedItem：remote-api 排队项以 guide 接纳后 remove，失败回滚保留", async () => {
    const app = makeApp();
    const remoteItem = {
      queueItemId: "q2",
      sourceCommandId: "remote-chat:rid-1",
      text: "steer me",
      kind: "sendText",
      order: { admissionSeq: 2 },
      delivery: { requested: "queue", admitted: "queue" },
      source: { kind: "remote-api" },
    } as never;
    const host = makeHost(makeRecord({ app }), { getQueueItem: () => remoteItem });
    await expect(
      new V4CommandExecutor(host).execute(envelope("steerQueuedItem", { queueItemId: "q2" })),
    ).resolves.toBeUndefined();
    expect(app.reserveQueueItem).toHaveBeenCalledWith("q2", "cmd-1", expect.anything());
    expect(app.removeQueueItem).toHaveBeenCalledWith(
      "q2",
      expect.objectContaining({ reason: "promoted", reservationId: "cmd-1" }),
    );
    expect(app.releaseQueueItemReservation).not.toHaveBeenCalled();
  });

  it("steerQueuedItem：admission 未接纳时释放 reservation、保留队列项", async () => {
    const app = makeApp();
    app.sendInput.mockResolvedValue({ kind: "queued" });
    const remoteItem = {
      queueItemId: "q3",
      sourceCommandId: "remote-chat:rid-2",
      text: "steer me",
      kind: "sendText",
      order: { admissionSeq: 3 },
      delivery: { requested: "queue", admitted: "queue" },
      source: { kind: "remote-api" },
    } as never;
    const host = makeHost(makeRecord({ app }), { getQueueItem: () => remoteItem });
    await expect(
      new V4CommandExecutor(host).execute(envelope("steerQueuedItem", { queueItemId: "q3" })),
    ).rejects.toMatchObject({ reasonCode: "guard.remoteChatSteerNotAdmitted" });
    expect(app.releaseQueueItemReservation).toHaveBeenCalledWith(
      "q3",
      "cmd-1",
      expect.anything(),
    );
    expect(app.removeQueueItem).not.toHaveBeenCalled();
  });
});
