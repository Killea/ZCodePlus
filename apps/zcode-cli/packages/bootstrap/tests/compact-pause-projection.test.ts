// 「下次压缩上下文时暂停任务」投影测试（docs/conversation-product-protocol.md 同名节）：
// CompactPauseChanged → compactPause 事实 + control.canStop；availability/inputRouting 由
// availabilityContextOf（读 compactPause）在 materialize 时同源派生。形态与 golden 测试一致：
// 事件序列进、投影断言出。
import { describe, expect, it } from "vitest";
import type { EventId, SessionEvent, SessionId, TraceId, TurnId } from "@zcode/contracts";
import { SessionEventType } from "@zcode/contracts";
import { conversationSnapshotSchema } from "@zcode/shared/zcode-protocol-v4";
import { ProductProjection } from "../src/zcode-protocol-v4/index.js";

class EventLog {
  private seq = 0;
  readonly events: SessionEvent[] = [];

  constructor(private readonly sessionId = "session-1") {}

  push(
    type: SessionEvent["type"],
    payload: unknown,
    opts: { turnId?: string } = {},
  ): SessionEvent {
    this.seq += 1;
    const event: SessionEvent = {
      id: `event-${this.seq}` as EventId,
      sessionId: this.sessionId as SessionId,
      turnId: opts.turnId as TurnId | undefined,
      type,
      timestamp: new Date(1_700_000_000_000 + this.seq * 1000),
      traceId: "trace-1" as TraceId,
      sequenceNumber: this.seq,
      payload,
    };
    this.events.push(event);
    return event;
  }
}

function project(events: readonly SessionEvent[]): ProductProjection {
  const projection = new ProductProjection("session-1", "epoch-1");
  for (const event of events) projection.applyEvent(event);
  return projection;
}

const created = () => ({ mode: "default", contextWindow: 200_000 });

describe("compact-pause 投影", () => {
  it("初始快照携带关闭态 compactPause 事实", () => {
    const fresh = new ProductProjection("session-1", "epoch-1");
    expect(fresh.getSnapshot().compactPause).toEqual({ armed: false, paused: false, parkId: 0 });
    const log = new EventLog();
    log.push(SessionEventType.SessionCreated, created());
    expect(project(log.events).getSnapshot().compactPause).toEqual({
      armed: false,
      paused: false,
      parkId: 0,
    });
  });

  it("arm：事实投影，可用性不受影响（未 park）", () => {
    const log = new EventLog();
    log.push(SessionEventType.SessionCreated, created());
    log.push(SessionEventType.CompactPauseChanged, { armed: true, paused: false, parkId: 0 });
    const snapshot = project(log.events).getSnapshot();
    expect(snapshot.compactPause).toEqual({ armed: true, paused: false, parkId: 0 });
    // draft 态的原有裁决不变（idleCannotCompact / 非 running 不能提升）。
    expect(snapshot.availability.compact).toEqual({
      allowed: false,
      reasonCode: "idleCannotCompact",
    });
    expect(snapshot.availability.sendQueuedNow).toEqual({
      allowed: false,
      reasonCode: "sendQueuedNowRequiresRunning",
    });
  });

  it("park：canStop=false、compact/sendQueuedNow/pauseGoal 拒绝、输入 enqueue", () => {
    const log = new EventLog();
    log.push(SessionEventType.SessionCreated, created());
    log.push(SessionEventType.TurnStarted, { turnNumber: 1, input: "跑一个长任务" }, { turnId: "turn-1" });
    const projection = new ProductProjection("session-1", "epoch-1");
    projection.applyEvent(log.events[0]!);
    projection.applyEvent(log.events[1]!);
    const running = projection.getSnapshot();
    expect(running.control.canStop).toBe(true);
    expect(running.control.activeWorks.length).toBeGreaterThan(0);

    projection.applyEvent(
      log.push(SessionEventType.CompactPauseChanged, { armed: false, paused: true, parkId: 1 }),
    );
    const parked = projection.getSnapshot();
    expect(() => conversationSnapshotSchema.parse(parked)).not.toThrow();
    expect(parked.compactPause).toEqual({ armed: false, paused: true, parkId: 1 });
    // 投影契约：phase/activeWorks 保留（agent 视角仍是 running），canStop=false。
    expect(parked.control.phase).toBe("running");
    expect(parked.control.sessionEnded).toBe(false);
    expect(parked.control.activeWorks).toEqual(running.control.activeWorks);
    expect(parked.control.canStop).toBe(false);
    // 手动 compact 同锁拒绝（spec「手动 compact 规则」）；抢占动作 compactPaused 拒绝。
    expect(parked.availability.compact).toEqual({
      allowed: false,
      reasonCode: "compactOperationLock",
    });
    expect(parked.availability.sendQueuedNow).toEqual({
      allowed: false,
      reasonCode: "compactPaused",
    });
    expect(parked.availability.pauseGoal).toEqual({ allowed: false, reasonCode: "compactPaused" });
    // park 期间普通输入 deferred 入队，不做即时 steer。
    expect(parked.inputRouting).toEqual({
      mode: "enqueue",
      reasonCode: "compactPausedAcceptsFutureInput",
    });
  });

  it("resume：canStop 按剩余 activeWorks 还原，锁解除", () => {
    const log = new EventLog();
    log.push(SessionEventType.SessionCreated, created());
    log.push(SessionEventType.TurnStarted, { turnNumber: 1, input: "跑一个长任务" }, { turnId: "turn-1" });
    const projection = new ProductProjection("session-1", "epoch-1");
    projection.applyEvent(log.events[0]!);
    projection.applyEvent(log.events[1]!);
    projection.applyEvent(
      log.push(SessionEventType.CompactPauseChanged, { armed: false, paused: true, parkId: 1 }),
    );
    expect(projection.getSnapshot().control.canStop).toBe(false);

    projection.applyEvent(
      log.push(SessionEventType.CompactPauseChanged, { armed: false, paused: false, parkId: 1 }),
    );
    const resumed = projection.getSnapshot();
    expect(resumed.compactPause).toEqual({ armed: false, paused: false, parkId: 1 });
    // turn 仍在跑（随后进入 compact），stop 恢复可用；running 常规路由不受影响。
    expect(resumed.control.canStop).toBe(true);
    expect(resumed.availability.compact).toEqual({ allowed: true });
    expect(resumed.availability.sendQueuedNow).toEqual({ allowed: true });
    expect(resumed.inputRouting.mode).toBe("enqueue");
  });

  it("同值事实不重复下发", () => {
    const log = new EventLog();
    log.push(SessionEventType.SessionCreated, created());
    const projection = new ProductProjection("session-1", "epoch-1");
    projection.applyEvent(log.events[0]!);
    const first = projection.applyEvent(
      log.push(SessionEventType.CompactPauseChanged, { armed: true, paused: false, parkId: 0 }),
    );
    const revisionAfterFirst = projection.getSnapshot().revision;
    // 新事件 id、同 payload：投影事实未变 → 空 delta、revision 不动。
    const second = projection.applyEvent(
      log.push(SessionEventType.CompactPauseChanged, { armed: true, paused: false, parkId: 0 }),
    );
    expect(first.some((delta) => delta.op === "state.updated")).toBe(true);
    expect(second).toEqual([]);
    expect(projection.getSnapshot().revision).toBe(revisionAfterFirst);
  });
});