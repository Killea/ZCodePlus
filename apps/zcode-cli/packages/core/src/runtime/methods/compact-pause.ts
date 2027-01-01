// ============================================================
// 「下次压缩上下文时暂停任务」（docs/conversation-product-protocol.md）
// ============================================================
// 会话级一次性开关；三个 runtime 方法 + compact.ts 的 park 闸共用同一份状态：
// - setCompactPause：arm/解除开关（只置位，不即时拦截）。
// - resumeCompactPause：旁路恢复——parked turn 仍占用 runtime 命令通道，恢复经控制方法
//   直达，不进队列（排队会死锁），也不走 submitPrompt / goal 续跑。
// - isCompactPaused：命令边界 compactPaused 守卫的权威事实（stop/抢占拒绝）。
// 状态只在内存；runtime 重启（含 idle eviction）后 armed/paused 一并复位。子代理与工作流
// child 是独立 runtime 实例，字段不继承，天然不消费父开关。

import type { CompactPauseChangedPayload } from "@zcode/contracts";
import {
  SessionEventType,
  createSessionEvent,
  traceContextToLogContext,
  type TraceContext,
} from "../deps.js";
import { createTurnCancelledError, throwIfTurnAborted } from "../helpers/index.js";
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
  if (!resume) return "not_parked";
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

/** 命令边界 compactPaused 守卫的权威事实：当前是否处于 park（resolver 已挂载）。 */
export function isCompactPaused(this: AgentRuntimeInternal): boolean {
  return Boolean(this.compactPauseResume);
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
      await emitCompactPauseChanged(this, options.turnTraceContext);
    }
  }
}

async function emitCompactPauseChanged(
  runtime: AgentRuntimeInternal,
  traceContext: TraceContext,
): Promise<void> {
  const payload: CompactPauseChangedPayload = {
    armed: runtime.compactPauseArmed,
    paused: Boolean(runtime.compactPauseResume),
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