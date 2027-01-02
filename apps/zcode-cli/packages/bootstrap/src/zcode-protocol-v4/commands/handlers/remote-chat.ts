// 远程链接对话组（docs/conversation-product-protocol.md「远程链接对话」）：
// setRemoteChat 开关 + steerQueuedItem 强行推送。HTTP 层只转发，启用裁决在 runtime。
import type {
  CommandEnvelope,
  CommandPayloadMap,
  CommandResult,
} from "@zcode/shared/zcode-protocol-v4";
import { isReadonlyAgentSessionKind } from "@zcode/shared";
import { inputIntentMetadataFromQueueItem } from "../input-intent.js";
import { startPromptTurn, turnBackgroundAttributionOf } from "../prompt-turn.js";
import { requireRecord } from "../record-access.js";
import type { V4CommandCoreHost } from "../types.js";
import { V4GoalCompactRejectedError } from "./goal-compact.js";
import { V4RemoteChatDisabledError, V4RemoteChatTokenMismatchError } from "./session-flow.js";
import {
  V4QueueItemReservedError,
  V4QueueItemTextUnavailableError,
  V4QueuePromotionCommitError,
} from "./queue.js";

/** steer 目标不是远程链接对话的排队项。 */
export class V4RemoteChatNotRemoteItemError extends Error {
  readonly reasonCode = "guard.remoteChatNotRemoteItem";
  constructor(queueItemId: string) {
    super(`v4 steerQueuedItem queue item is not remote-api: ${queueItemId}`);
    this.name = "V4RemoteChatNotRemoteItemError";
  }
}

/** steer 未被 admission 接纳（当前 turn 不可 steer 或已拒绝）：队列项原位保留。 */
export class V4RemoteChatSteerNotAdmittedError extends Error {
  readonly reasonCode = "guard.remoteChatSteerNotAdmitted";
  constructor(queueItemId: string) {
    super(`v4 steerQueuedItem not admitted: ${queueItemId}`);
    this.name = "V4RemoteChatSteerNotAdmittedError";
  }
}

/**
 * setRemoteChat：「远程链接对话」开关（会话级，内存态，默认关闭）。只置位/解除；
 * 只读子会话（subagent/workflow child）拒绝直接开启——与父开关无继承关系。
 */
async function setRemoteChat(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const record = requireRecord(host, envelope.sessionId);
  if (isReadonlyAgentSessionKind(record.taskType)) {
    throw new V4GoalCompactRejectedError(
      "guard.subagentReadOnly",
      "Subagent sessions are read-only",
    );
  }
  const payload = envelope.payload as CommandPayloadMap["setRemoteChat"];
  await record.app.runtime.setRemoteChat({
    enabled: payload.enabled,
    traceContext: record.traceContext,
  });
  return undefined;
}

/**
 * steerQueuedItem：把 source.kind === "remote-api" 的排队项以 guide 引导进当前 turn。
 * 不 abort 当前 turn、不抢占前台执行（区别于 sendQueuedNow 的 after-current 提升）；
 * reserve 后按原意图重走 startPromptTurn，admission 成功才 remove 队列项，失败回滚保留。
 */
async function steerQueuedItem(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["steerQueuedItem"];
  const record = requireRecord(host, envelope.sessionId);
  const queueItem = host.getQueueItem?.(record.app.sessionId, payload.queueItemId) ?? null;
  if (queueItem === null) {
    throw new V4QueueItemTextUnavailableError(payload.queueItemId);
  }
  if (queueItem.source?.kind !== "remote-api") {
    throw new V4RemoteChatNotRemoteItemError(payload.queueItemId);
  }
  const reservationId = envelope.commandId;
  const traceOptions = { traceContext: record.traceContext };
  let queueItemReserved = false;
  let startAdmitted = false;
  try {
    if (!(await record.app.reserveQueueItem(payload.queueItemId, reservationId, traceOptions))) {
      throw new V4QueueItemReservedError(payload.queueItemId);
    }
    queueItemReserved = true;
    const intent = inputIntentMetadataFromQueueItem(queueItem, queueItem.text);
    intent.requestedDelivery = "guide";
    const started = await startPromptTurn(host, record, {
      content: queueItem.text,
      inputId: queueItem.sourceCommandId,
      intent,
      ...turnBackgroundAttributionOf({ automationId: queueItem.automationId }),
      ...(queueItem.toolDisallowlist ? { toolDisallowlist: queueItem.toolDisallowlist } : {}),
    });
    if (started.admission.kind === "queued" || started.admission.kind === "rejected") {
      throw new V4RemoteChatSteerNotAdmittedError(payload.queueItemId);
    }
    startAdmitted = true;
    const removed = await record.app.removeQueueItem(payload.queueItemId, {
      reason: "promoted",
      reservationId,
      ...traceOptions,
    });
    if (!removed) throw new V4QueuePromotionCommitError(payload.queueItemId);
    return undefined;
  } finally {
    if (queueItemReserved && !startAdmitted) {
      await record.app.releaseQueueItemReservation(
        payload.queueItemId,
        reservationId,
        traceOptions,
      );
    }
  }
}

/** pingRemoteChat：无副作用启用+token 探测，未开启即拒绝；携带 token 时须匹配本会话（context/messages/steer 前校验）。 */
async function pingRemoteChat(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const record = requireRecord(host, envelope.sessionId);
  if (!record.app.runtime?.isRemoteChatEnabled?.()) {
    throw new V4RemoteChatDisabledError(record.app.sessionId);
  }
  const token = (envelope.payload as CommandPayloadMap["pingRemoteChat"] | undefined)?.token;
  if (!record.app.runtime?.isRemoteChatTokenValid?.(token)) {
    throw new V4RemoteChatTokenMismatchError(record.app.sessionId);
  }
  return undefined;
}

export const remoteChatHandlers = {
  setRemoteChat,
  pingRemoteChat,
  steerQueuedItem,
};
