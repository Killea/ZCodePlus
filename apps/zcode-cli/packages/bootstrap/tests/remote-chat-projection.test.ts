// 「远程链接对话」投影测试（docs/conversation-product-protocol.md 同名节）：
// RemoteChatChanged → remoteChat 事实；形态与 compact-pause 投影测试一致。
import { describe, expect, it } from "vitest";
import type { EventId, SessionEvent, SessionId, TraceId, TurnId } from "@zcode/contracts";
import { SessionEventType } from "@zcode/contracts";
import { ProductProjection } from "../src/zcode-protocol-v4/index.js";

class EventLog {
  private seq = 0;
  readonly events: SessionEvent[] = [];

  constructor(private readonly sessionId = "session-1") {}

  push(type: SessionEvent["type"], payload: unknown): SessionEvent {
    this.seq += 1;
    const event: SessionEvent = {
      id: `event-${this.seq}` as EventId,
      sessionId: this.sessionId as SessionId,
      turnId: undefined as TurnId | undefined,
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

describe("远程链接对话投影", () => {
  it("初始快照携带关闭态 remoteChat 事实", () => {
    const fresh = new ProductProjection("session-1", "epoch-1");
    expect(fresh.getSnapshot().remoteChat).toEqual({ enabled: false });
    const log = new EventLog();
    log.push(SessionEventType.SessionCreated, created());
    expect(project(log.events).getSnapshot().remoteChat).toEqual({ enabled: false });
  });

  it("开启/关闭：事实投影，重复投递去重不产 delta", () => {
    const log = new EventLog();
    log.push(SessionEventType.SessionCreated, created());
    const enabled = log.push(SessionEventType.RemoteChatChanged, {
      enabled: true,
      token: "tok-1",
    });
    const projection = project(log.events);
    expect(projection.getSnapshot().remoteChat).toEqual({ enabled: true, token: "tok-1" });
    // 同值重复事件不产 delta（applyEvent 返回空数组）。
    expect(projection.applyEvent(enabled)).toEqual([]);
    // token 变化（重新开启换 token）应产 delta。
    const renewed = log.push(SessionEventType.RemoteChatChanged, {
      enabled: true,
      token: "tok-2",
    });
    expect(projection.applyEvent(renewed)).toHaveLength(1);
    expect(projection.getSnapshot().remoteChat).toEqual({ enabled: true, token: "tok-2" });
    projection.applyEvent(log.push(SessionEventType.RemoteChatChanged, { enabled: false }));
    expect(projection.getSnapshot().remoteChat).toEqual({ enabled: false });
  });
});
