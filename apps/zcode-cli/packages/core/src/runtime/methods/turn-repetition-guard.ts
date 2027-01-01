import { SessionEventType, createMessageId, traceContextToLogContext } from "../deps.js";
import type {
  MessageId,
  ModelAnomalyGuardMarker,
  ModelToolCall,
  TraceContext,
} from "../deps.js";
import {
  createModelRepetitionLoopError,
  createRepetitionLoopDetector,
  isModelRepetitionLoopError,
  stableJson,
  type RepetitionLoopDetection,
} from "../helpers/index.js";
import type { AgentRuntimeInternal } from "../internal.js";
import {
  REPETITION_LOOP_NUDGE_SOURCE,
  createRuntimeUserEntry,
} from "../../agent/message-history.js";
import { persistUserPrompt } from "./message-persistence.js";
import { commitTurnRequestEntries } from "./turn-output-token-continuation.js";
import type { RegularTurnLoopState } from "./turn-loop-state.js";

const DEFAULT_REPETITION_LOOP_MAX_RESENDS = 2;

/** 重复循环用户级「继续」指令的每 turn 上限（model-anomaly-fallbacks.md §5.5）。 */
export const MAX_REPETITION_LOOP_NUDGES = 5;

/**
 * 重复循环预算耗尽后系统代用户注入的「继续」指令正文（§5.5）。与 OUTPUT_TOKEN_CONTINUE_PROMPT
 * 同风格：固定英文、model-only 语义（UI 尾巴只是渲染层标记，不进正文）。
 */
export const REPETITION_LOOP_NUDGE_PROMPT =
  "You got stuck in a repetition loop. Resume directly — no apology, no recap of what you were doing. Pick up mid-thought if that is where the loop started.";
const REASONING_STREAM_KEY = "reasoning";
const TEXT_STREAM_KEY = "text";

/** 一次模型请求的流式回调包装：检测到重复循环时抛出 ModelRepetitionLoopError，结束对上游流的读取。 */
export interface ModelStepRepetitionGuard {
  onReasoningDelta(text: string): void;
  onTextDelta(text: string): void;
  onToolInputDelta(toolCallId: string, delta: string): void;
  onToolCall(toolCall: ModelToolCall): void;
}

const INACTIVE_GUARD: ModelStepRepetitionGuard = {
  onReasoningDelta: () => undefined,
  onTextDelta: () => undefined,
  onToolInputDelta: () => undefined,
  onToolCall: () => undefined,
};

/**
 * docs/design/v2/loop/model-anomaly-fallbacks.md §5。重发预算用完（或配置为 0）时返回空实现：
 * 该请求按原样走完，必要时由 output-token continuation 接手，而不是一直截断重发。
 */
export function createModelStepRepetitionGuard(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
): ModelStepRepetitionGuard {
  const maxResends =
    runtime.config.modelAnomalyGuard?.repetitionLoopMaxResends ??
    DEFAULT_REPETITION_LOOP_MAX_RESENDS;
  if (maxResends <= 0 || (state.repetitionLoopResendCount ?? 0) >= maxResends) {
    return INACTIVE_GUARD;
  }
  const detector = createRepetitionLoopDetector();
  const raise = (detection: RepetitionLoopDetection | undefined): void => {
    if (detection) throw createModelRepetitionLoopError(detection);
  };
  return {
    onReasoningDelta: (text) =>
      raise(detector.observeDelta("reasoning", REASONING_STREAM_KEY, text)),
    onTextDelta: (text) => raise(detector.observeDelta("text", TEXT_STREAM_KEY, text)),
    onToolInputDelta: (toolCallId, delta) =>
      raise(detector.observeDelta("tool_input", toolCallId, delta)),
    onToolCall: (toolCall) =>
      raise(detector.observeToolCall(toolCall.name, stableJson(toolCall.input))),
  };
}

/**
 * 模型请求失败时调用：是重复循环就发事件、记日志、占用一次重发预算，并为下一次（重发的）请求
 * 打上 header 标记；返回 true 表示调用方应把它交给 stream recovery。
 */
export async function recordRepetitionLoopFailure(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  error: unknown,
  traceContext: TraceContext,
): Promise<boolean> {
  if (!isModelRepetitionLoopError(error) || state.turnAbortSignal.aborted) return false;
  const { detection } = error;
  state.repetitionLoopResendCount = (state.repetitionLoopResendCount ?? 0) + 1;
  runtime.logger?.warn("Model output degenerated into a repetition loop; re-issuing the request", {
    ...traceContextToLogContext(traceContext),
    event: "model.anomaly.repetition_loop",
    module: "core.runtime",
    compressionRatio: detection.compressionRatio,
    detectionKind: detection.kind,
    generatedChars: detection.generatedChars,
    resendNumber: state.repetitionLoopResendCount,
    stream: detection.stream,
    toolName: detection.toolName,
    unitPreview: detection.unitPreview,
  });
  const warningEvent = runtime.createEvent(
    SessionEventType.ModelAnomalyWarning,
    {
      category: "repetition_loop",
      severity: "warning",
      observedCount: state.repetitionLoopResendCount,
      ...(detection.toolName ? { toolName: detection.toolName } : {}),
      warningInjected: false,
    },
    traceContext,
  );
  await runtime.appendEvent(warningEvent, traceContext);
  state.events.push(warningEvent);
  addPendingAnomalyGuardMarker(state, "repetition_loop_resend");
  return true;
}

/** 一次模型请求正常结束：重发预算按请求链计，清零。 */
export function completeRepetitionGuardStep(state: RegularTurnLoopState): void {
  state.repetitionLoopResendCount = 0;
}

/** 取走下一次模型请求要写入 `x-zcode-anomaly-guard` 的标记。 */
export function takePendingAnomalyGuardMarkers(
  state: RegularTurnLoopState,
): ModelAnomalyGuardMarker[] | undefined {
  const markers = state.pendingAnomalyGuardMarkers;
  state.pendingAnomalyGuardMarkers = undefined;
  return markers && markers.length > 0 ? markers : undefined;
}

export function addPendingAnomalyGuardMarker(
  state: RegularTurnLoopState,
  marker: ModelAnomalyGuardMarker,
): void {
  state.pendingAnomalyGuardMarkers = [
    ...new Set([...(state.pendingAnomalyGuardMarkers ?? []), marker]),
  ];
}

/**
 * 重复循环用户级兜底（model-anomaly-fallbacks.md §5.5）：stream recovery 预算耗尽后，模拟用户
 * 发一条「继续」指令，让模型带着旧上下文自我修复。三步缺一不可：
 * 1. persist 可见 user 消息（systemAutoSent + guide），UI 渲染用户气泡 + 「系统自动发送」尾巴；
 * 2. 进入本轮请求（source=repetition_loop_nudge，不算用户输入，与 output_token_continuation 同档）；
 * 3. 发 TurnSteerDrained（systemAutoSent），live 与冷恢复 synthesis 走同一投影入口。
 * 调用方负责先丢弃未提交 tail（coordinator.discardUncommittedOutputForRepetitionLoopNudge）再调用本函数。
 */
export async function appendRepetitionLoopNudge(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  options: { traceContext: TraceContext },
): Promise<void> {
  const messageId = createMessageId();
  await persistUserPrompt.call(
    runtime,
    messageId,
    REPETITION_LOOP_NUDGE_PROMPT,
    undefined,
    options.traceContext,
    { steerDelivery: "guide", systemAutoSent: true },
  );
  const entry = createRuntimeUserEntry(REPETITION_LOOP_NUDGE_PROMPT, {
    source: REPETITION_LOOP_NUDGE_SOURCE,
  });
  commitTurnRequestEntries(runtime, state.turnRequestState, [entry]);
  // 重武装：清零重发计数，让被 nudged 的请求重新启用 §5.3 检测（否则 guard 已 INACTIVE）。
  state.repetitionLoopResendCount = 0;
  state.repetitionLoopNudgeCount = (state.repetitionLoopNudgeCount ?? 0) + 1;
  const pendingInputId = `repetition-loop-nudge-${messageId}`;
  const event = runtime.createEvent(
    SessionEventType.TurnSteerDrained,
    {
      pendingInputIds: [pendingInputId],
      injectedMessageIds: [messageId],
      drainedInputs: [
        {
          pendingInputId,
          messageId,
          text: REPETITION_LOOP_NUDGE_PROMPT,
          delivery: "guide",
          systemAutoSent: true,
        },
      ],
      targetTurnId: state.turnId,
    },
    options.traceContext,
  );
  await runtime.appendEvent(event, options.traceContext);
  state.events.push(event);
  runtime.logger?.info("Repetition-loop nudge injected after stream recovery budget exhausted", {
    ...traceContextToLogContext(options.traceContext),
    event: "model.anomaly.repetition_loop_nudge",
    module: "core.runtime",
    maxNudges: MAX_REPETITION_LOOP_NUDGES,
    nudgeNumber: state.repetitionLoopNudgeCount,
    status: "completed",
  });
}
