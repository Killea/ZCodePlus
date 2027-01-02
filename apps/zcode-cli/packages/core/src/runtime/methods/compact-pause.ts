// ============================================================
// 「下次压缩上下文时暂停任务」（docs/conversation-product-protocol.md）
// ============================================================
// 会话级一次性开关；三个 runtime 方法 + compact.ts 的 park 闸共用同一份状态：
// - setCompactPause：arm/解除开关（只置位，不即时拦截）。
// - resumeCompactPause：旁路恢复——parked turn 仍占用 runtime 命令通道，恢复经控制方法
//   直达，不进队列（排队会死锁），也不走 submitPrompt / goal 续跑。重启后无 live resolver
//   时以 skipInputRecord 续跑原输入（不新增 user 消息），续跑 turn 首个 model step 边界
//   经现有 autoCompactIfNeeded 压缩后继续。
// - isCompactPaused：命令边界 compactPaused 守卫的权威事实（stop/抢占拒绝）。
// armed 是内存态，重启复位；paused 持久化为 session_entry runtime/compact_pause
// （park 写、resume/abort 清），进程死亡保留，resume 时读 entry 重建。子代理与工作流
// child 是独立 runtime 实例，字段不继承，天然不消费父开关。

import {
  SESSION_ENTRY_COMPACT_PAUSE,
  type CompactPauseChangedPayload,
  type MessageWithParts,
  type SessionEntryInfo,
} from "@zcode/contracts";
import {
  SessionEventType,
  createSessionEvent,
  traceContextToLogContext,
  type TraceContext,
} from "../deps.js";
import {
  createTurnCancelledError,
  isHiddenReminderMessage,
  throwIfTurnAborted,
} from "../helpers/index.js";
import type { AgentRuntimeInternal } from "../internal.js";

export type ResumeCompactPauseResult = "resumed" | "stale" | "not_parked";

/**
 * （v4 setCompactPause）：翻转一次性 armed 标志。arm 后从下一个未经过的闸生效（含 mid-turn
 * 工具边界），不追溯拦截已开始的压缩；触发前解除 = 不 park。
 */
export async function setCompactPause(
  this: AgentRuntimeInternal,
  options: {
    enabled: boolean;
    traceContext: TraceContext;
  },
): Promise<void> {
  this.compactPauseArmed = options.enabled;
  this.logger?.info("Compact pause switch changed", {
    ...traceContextToLogContext(options.traceContext),
    event: "compact_pause.switch_changed",
    module: "core.runtime",
    armed: options.enabled,
  });
  await emitCompactPauseChanged(this, options.traceContext);
}

/**
 * （v4 resumeCompactPause）：旁路恢复。原子取用并清除 resolver、只 resolve 一次；重复投递
 * 看到 not_parked。parkId 不匹配 = 迟到的 resume，不释放后续 park（stale-resume 防护）。
 * 先发 paused=false 事件再放行等待——投影在 compact 开始前翻回可停。
 */
export async function resumeCompactPause(
  this: AgentRuntimeInternal,
  options: {
    parkId: number;
    traceContext: TraceContext;
  },
): Promise<ResumeCompactPauseResult> {
  const resume = this.compactPauseResume;
  if (!resume) {
    // 重启后恢复的 park：无 live resolver，以 skipInputRecord 续跑原输入。
    // parkId 不匹配 = 迟到的 resume（stale）；锚点已消费 = 重复投递（not_parked）。
    if (!this.compactPauseRestored) return "not_parked";
    if (options.parkId !== this.compactPauseParkId) {
      this.logger?.info("Compact pause resume rejected as stale", {
        ...traceContextToLogContext(options.traceContext),
        event: "compact_pause.resume_stale",
        module: "core.runtime",
        parkId: options.parkId,
        currentParkId: this.compactPauseParkId,
      });
      return "stale";
    }
    const restored = this.compactPauseRestored;
    this.compactPauseRestored = undefined;
    await clearCompactPauseMarker(this);
    await emitCompactPauseChanged(this, options.traceContext);
    // 原输入已在历史中（park 前已记录）；续跑不重复记 user 消息，模型上下文照常含原输入。
    // 续跑 turn 首个 model step 边界经现有 autoCompactIfNeeded 压缩后继续，与 live 恢复同路径。
    await this.admitPrompt(restored.inputText, undefined, {
      skipInputRecord: true,
      recordedInputMessageId: restored.messageId,
      ...(restored.inputId ? { inputId: restored.inputId } : {}),
      traceContext: options.traceContext,
    });
    this.logger?.info("Compact pause resumed after restart", {
      ...traceContextToLogContext(options.traceContext),
      event: "compact_pause.resumed_after_restart",
      module: "core.runtime",
      parkId: options.parkId,
    });
    return "resumed";
  }
  if (options.parkId !== this.compactPauseParkId) {
    this.logger?.info("Compact pause resume rejected as stale", {
      ...traceContextToLogContext(options.traceContext),
      event: "compact_pause.resume_stale",
      module: "core.runtime",
      parkId: options.parkId,
      currentParkId: this.compactPauseParkId,
    });
    return "stale";
  }
  // 原子取用并清除：并发或重复 resume 在这里看到 undefined，resolver 只触发一次。
  this.compactPauseResume = undefined;
  await clearCompactPauseMarker(this);
  await emitCompactPauseChanged(this, options.traceContext);
  resume();
  this.logger?.info("Compact pause resumed", {
    ...traceContextToLogContext(options.traceContext),
    event: "compact_pause.resumed",
    module: "core.runtime",
    parkId: options.parkId,
  });
  return "resumed";
}

/** 命令边界 compactPaused 守卫的权威事实：当前是否处于 park（resolver 已挂载或重启锚点在场）。 */
export function isCompactPaused(this: AgentRuntimeInternal): boolean {
  return Boolean(this.compactPauseResume || this.compactPauseRestored);
}

/**
 * park 闸（唯一调用点：autoCompactIfNeeded 的 rapid-refill 检查之后、compactActiveConversation
 * 之前；只拦主动 token 策略路径）。armed 原子消费 + park 标识递增 + 装好恢复 resolver 后发
 * paused，再等恢复或 abort/shutdown——abort 时向上传播取消，不启动压缩，不挂住 shutdown 生命周期。
 */
export async function parkForCompactPause(
  this: AgentRuntimeInternal,
  options: {
    turnTraceContext: TraceContext;
    abortSignal: AbortSignal | undefined;
  },
): Promise<void> {
  // 一次性标志在触发时消费：下游 compact 随后 skipped/failed 也照样已消费。
  this.compactPauseArmed = false;
  this.compactPauseParkId += 1;
  const parkId = this.compactPauseParkId;
  let installed: (() => void) | undefined;
  const resumed = new Promise<void>((resolve) => {
    installed = resolve;
    this.compactPauseResume = resolve;
  });
  // 持久标记先于 paused 事件落盘：进程在事件发出后死亡时，重启仍能从 entry 重建 paused。
  await writeCompactPauseMarker(this, parkId);
  await emitCompactPauseChanged(this, options.turnTraceContext);
  this.logger?.info("Compact pause parked", {
    ...traceContextToLogContext(options.turnTraceContext),
    event: "compact_pause.parked",
    module: "core.runtime",
    parkId,
  });
  try {
    // turn 信号 = 前台执行 controller 信号（stop/shutdown 都会 abort 它）；shutdownSignal 兜底。
    const outcome = await waitForCompactPauseResume(
      resumed,
      options.abortSignal,
      this.shutdownSignal,
    );
    if (outcome === "aborted") {
      throwIfTurnAborted(options.abortSignal);
      // 只有 shutdown 触发、turn 信号未连带时：以 shutdown 原因抛取消，不进入压缩。
      throw createTurnCancelledError(this.shutdownSignal.reason);
    }
  } finally {
    // 只清掉自己装的那个：resume 路径已取走并清除（且已发 paused=false），这里不再重复发。
    if (installed && this.compactPauseResume === installed) {
      this.compactPauseResume = undefined;
      await clearCompactPauseMarker(this);
      await emitCompactPauseChanged(this, options.turnTraceContext);
    }
  }
}

interface CompactPauseMarkerData {
  paused: boolean;
  parkId: number;
  inputId?: string;
}

function compactPauseMarkerEntry(
  runtime: AgentRuntimeInternal,
  data: CompactPauseMarkerData,
): SessionEntryInfo {
  const timestamp = Date.now();
  return {
    id: `${runtime.sessionId}:runtime-compact-pause`,
    sessionID: runtime.sessionId,
    type: SESSION_ENTRY_COMPACT_PAUSE,
    touchSession: false,
    time: { created: timestamp, updated: timestamp },
    data,
  };
}

async function writeCompactPauseMarker(
  runtime: AgentRuntimeInternal,
  parkId: number,
): Promise<void> {
  if (!runtime.sessionStore?.saveSessionEntry) return;
  try {
    await runtime.sessionStore.saveSessionEntry(
      compactPauseMarkerEntry(runtime, {
        paused: true,
        parkId,
        ...(runtime.activeTurn?.inputId ? { inputId: runtime.activeTurn.inputId } : {}),
      }),
    );
  } catch (error) {
    // 标记落盘失败不阻塞 park 本身：live 恢复不受影响，重启时退化为无 paused。
    runtime.logger?.warn("Compact pause marker persist failed", {
      event: "compact_pause.marker_persist_failed",
      module: "core.runtime",
      parkId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function clearCompactPauseMarker(runtime: AgentRuntimeInternal): Promise<void> {
  if (!runtime.sessionStore?.saveSessionEntry) return;
  try {
    await runtime.sessionStore.saveSessionEntry(
      compactPauseMarkerEntry(runtime, { paused: false, parkId: runtime.compactPauseParkId }),
    );
  } catch {
    // 清除失败仅影响下次重启的 paused 重建，不阻塞恢复路径。
  }
}

function parseCompactPauseMarkerData(data: unknown): CompactPauseMarkerData | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const record = data as Record<string, unknown>;
  if (typeof record.paused !== "boolean" || typeof record.parkId !== "number") return undefined;
  return {
    paused: record.paused,
    parkId: record.parkId,
    ...(typeof record.inputId === "string" ? { inputId: record.inputId } : {}),
  };
}

/**
 * 冷恢复：读 runtime/compact_pause entry 重建 paused。entry 是 paused 的唯一持久权威
 * （CompactPauseChanged 事件不参与冷合并）。以 entry 的 inputId 经 session_input 反查
 * promoted 消息为续跑锚点；查不到时退化为历史中最后一条真实 user 消息，仍无则清 marker
 * 并保持未 park。成功重建时发 paused=true 事件，投影/banner/守卫随 live 事件恢复。
 */
export async function restoreCompactPauseFromStore(
  this: AgentRuntimeInternal,
  messages: readonly MessageWithParts[],
  traceContext: TraceContext,
): Promise<void> {
  if (!this.sessionStore?.sessionEntries) return;
  const entries = await this.sessionStore.sessionEntries({
    sessionID: this.sessionId,
    type: SESSION_ENTRY_COMPACT_PAUSE,
  });
  const marker = parseCompactPauseMarkerData(entries?.at(-1)?.data);
  if (!marker?.paused) return;
  let anchor: MessageWithParts | undefined;
  if (marker.inputId && this.sessionStore.getSessionInputById) {
    const input = await this.sessionStore.getSessionInputById(marker.inputId).catch(() => null);
    if (input?.promotedMessageID) {
      anchor = messages.find((message) => message.info.id === input.promotedMessageID);
    }
  }
  anchor ??= [...messages]
    .reverse()
    .find(
      (message) =>
        message.info.role === "user" && !message.info.summary && !isHiddenReminderMessage(message),
    );
  const inputText = anchor
    ? anchor.parts
        .filter((part) => part.type === "text")
        .map((part) => (part as { text?: string }).text ?? "")
        .join("")
    : "";
  if (!anchor || !inputText) {
    await clearCompactPauseMarker(this);
    return;
  }
  this.compactPauseParkId = marker.parkId;
  this.compactPauseRestored = {
    inputText,
    messageId: anchor.info.id,
    ...(marker.inputId ? { inputId: marker.inputId } : {}),
  };
  await emitCompactPauseChanged(this, traceContext);
  this.logger?.info("Compact pause restored from store", {
    ...traceContextToLogContext(traceContext),
    event: "compact_pause.restored",
    module: "core.runtime",
    parkId: marker.parkId,
  });
}

async function emitCompactPauseChanged(
  runtime: AgentRuntimeInternal,
  traceContext: TraceContext,
): Promise<void> {
  const payload: CompactPauseChangedPayload = {
    armed: runtime.compactPauseArmed,
    paused: Boolean(runtime.compactPauseResume || runtime.compactPauseRestored),
    parkId: runtime.compactPauseParkId,
  };
  const event = createSessionEvent(
    SessionEventType.CompactPauseChanged,
    runtime.sessionId,
    payload,
    { traceId: traceContext.traceId },
  );
  await runtime.appendEvent(event, traceContext);
}

async function waitForCompactPauseResume(
  resumed: Promise<void>,
  abortSignal: AbortSignal | undefined,
  shutdownSignal: AbortSignal,
): Promise<"resumed" | "aborted"> {
  // 已 abort 先判：否则 turn 信号已 abort、只剩未 abort 的 shutdown 时 race 会挂住。
  if (abortSignal?.aborted || shutdownSignal.aborted) return "aborted";
  const live = [abortSignal, shutdownSignal].filter(
    (signal): signal is AbortSignal => signal !== undefined,
  );
  const aborted = new Promise<"aborted">((resolve) => {
    const listeners = live.map((signal) => {
      const onAbort = () => resolve("aborted");
      signal.addEventListener("abort", onAbort, { once: true });
      return { signal, onAbort };
    });
    resumed.finally(() => {
      for (const { signal, onAbort } of listeners) {
        signal.removeEventListener("abort", onAbort);
      }
    });
  });
  return await Promise.race([resumed.then(() => "resumed" as const), aborted]);
}