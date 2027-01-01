// ============================================================
// 主会话 prompt 快照（docs/design/v2/loop/prompt-snapshot.md）
// ============================================================
// 记录主会话发出的 system，之后的请求在内容逐字一致时按记录发送（冷恢复和升级保字节），不一致即覆盖重记录、真实变更即时生效。
// 工具不记录：MCP 工具在会话中途会变，每次请求按当前注册表发送。
// 存在 session_entry（每个会话一行，覆盖写）；runtime.promptSnapshot 是内存副本，
// undefined 表示还没有快照，null 表示 compaction 已清掉。

import { SESSION_ENTRY_PROMPT_SNAPSHOT, type ModelInputMessage } from "@zcode/contracts";
import {
  countContextPrefixMessages,
  type RuntimeMessageEntry,
} from "../../agent/message-history.js";
import { traceContextToLogContext, type Model, type TraceContext } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { querySourceForTask } from "../methods/turn-model-step-usage.js";

type ModelIdentity = Pick<Model, "providerId" | "modelId">;

export interface PromptSnapshot {
  model: { providerId: string; modelId: string };
  system: ModelInputMessage[];
}

/** 只有带 session store 的主会话使用快照；子 agent 与工作流 actor 不用。 */
export function usesPromptSnapshot(runtime: AgentRuntimeInternal): boolean {
  return (
    Boolean(runtime.sessionStore) && querySourceForTask(runtime.config.taskType) === "main_turn"
  );
}

/** 请求模型与快照模型相同（只比较 provider 与 model id）时返回快照。 */
export function promptSnapshotFor(
  runtime: AgentRuntimeInternal,
  model: ModelIdentity | undefined,
): PromptSnapshot | undefined {
  const snapshot = runtime.promptSnapshot;
  if (!snapshot || !model || !usesPromptSnapshot(runtime)) return undefined;
  return snapshot.model.providerId === model.providerId && snapshot.model.modelId === model.modelId
    ? snapshot
    : undefined;
}

/**
 * 快照复用谓词：模型匹配「且」完整 leading system 与当前渲染逐字一致时才返回快照。
 * rebuildContextPrefix（读侧复用）与 recordPromptSnapshot（写侧覆盖判定）共用；
 * runtime.promptSnapshot 仍是唯一内存快照所有者——不需要 dirty flag、上一次选择集或指纹。
 */
export function matchingPromptSnapshot(
  runtime: AgentRuntimeInternal,
  model: ModelIdentity | undefined,
  system: readonly ModelInputMessage[],
): PromptSnapshot | undefined {
  const snapshot = promptSnapshotFor(runtime, model);
  return snapshot && sameSystemMessages(snapshot.system, system) ? snapshot : undefined;
}

/** 逐条按序比较 leading system 消息：role、content（字符串或块数组）、cacheControl；其余字段不参与。 */
function sameSystemMessages(
  a: readonly ModelInputMessage[],
  b: readonly ModelInputMessage[],
): boolean {
  if (a.length !== b.length) return false;
  return a.every((message, index) => {
    const other = b[index];
    return (
      message.role === other.role &&
      sameJsonValue(message.content, other.content) &&
      sameJsonValue(message.cacheControl, other.cacheControl)
    );
  });
}

/** JSON 结构相等：字符串直比、数组逐元素、对象忽略键序且 undefined 视同缺省（与落盘序列化语义一致）。 */
function sameJsonValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((value, index) => sameJsonValue(value, b[index]));
  }
  const recordA = a as Record<string, unknown>;
  const recordB = b as Record<string, unknown>;
  const keysA = Object.keys(recordA).filter((key) => recordA[key] !== undefined);
  const keysB = Object.keys(recordB).filter((key) => recordB[key] !== undefined);
  if (keysA.length !== keysB.length) return false;
  return keysA.every(
    (key) => Object.hasOwn(recordB, key) && sameJsonValue(recordA[key], recordB[key]),
  );
}

/** 恢复会话时读取快照；读取失败或数据无效都按没有快照处理，不阻断恢复。 */
export async function loadPromptSnapshot(
  runtime: AgentRuntimeInternal,
  traceContext: TraceContext,
): Promise<void> {
  runtime.promptSnapshot = undefined;
  if (!usesPromptSnapshot(runtime)) return;
  try {
    const entries = await runtime.sessionStore?.sessionEntries?.({
      sessionID: runtime.sessionId,
      type: SESSION_ENTRY_PROMPT_SNAPSHOT,
    });
    runtime.promptSnapshot = parsePromptSnapshot(entries?.at(-1)?.data);
  } catch (error) {
    runtime.logger?.warn("Prompt snapshot read failed", {
      ...traceContextToLogContext(traceContext),
      error: error instanceof Error ? error.message : String(error),
      event: "prompt_snapshot.read_failed",
    });
  }
}

/**
 * 主循环请求准备之后调用：请求用的是会话模型（不是固定执行模型）时，按本次请求的前缀记录 system。
 * 已有快照内容逐字一致时跳过写入（保住 prompt cache）；不一致（全局记忆逐条 opt-in、段落增删等）
 * 时覆盖同一行——变更即时生效，不再等下一次 compaction。
 */
export async function recordPromptSnapshot(
  runtime: AgentRuntimeInternal,
  input: {
    model: ModelIdentity;
    modelSelectionScope?: "execution";
    entries: readonly RuntimeMessageEntry[];
    traceContext: TraceContext;
  },
): Promise<void> {
  if (!usesPromptSnapshot(runtime)) return;
  if (input.modelSelectionScope === "execution" || !isSessionModel(runtime, input.model)) return;
  const system = leadingSystemMessages(input.entries);
  // 修复原因：同一模型的 system 也会随轮次变化（全局记忆勾选/取消、段落增删）；仅内容逐字一致
  // 才跳过写入以保住 prompt cache，不一致即覆盖（同 id 单行），冷恢复下次加载会再与新渲染比对。
  if (matchingPromptSnapshot(runtime, input.model, system)) return;
  const snapshot: PromptSnapshot = {
    model: { providerId: input.model.providerId, modelId: input.model.modelId },
    system,
  };
  runtime.promptSnapshot = snapshot;
  await savePromptSnapshotEntry(runtime, snapshot, input.traceContext);
}

/** compaction 成功后清掉快照；返回之前是否有快照（有则调用方要重建前缀）。 */
export async function clearPromptSnapshot(
  runtime: AgentRuntimeInternal,
  traceContext: TraceContext,
): Promise<boolean> {
  if (!usesPromptSnapshot(runtime)) return false;
  const hadSnapshot = Boolean(runtime.promptSnapshot);
  runtime.promptSnapshot = null;
  // 修复原因：原来内存里没有快照就不写清除标记。冷恢复读快照失败时内存为空，库里却还是
  // 压缩前那一行；压缩后没再记录就退出，下次冷恢复会把压缩前的 system 用到压缩后的窗口。
  // 库里的行是否清掉不能由内存副本决定，主会话每次压缩成功都写。
  await savePromptSnapshotEntry(runtime, { cleared: true }, traceContext);
  return hadSnapshot;
}

/** fork 时复制到 child 会话的 entry；没有快照时不复制。 */
export function buildForkedPromptSnapshotEntry(
  runtime: AgentRuntimeInternal,
  childSessionId: AgentRuntimeInternal["sessionId"],
) {
  const snapshot = runtime.promptSnapshot;
  if (!snapshot || !usesPromptSnapshot(runtime)) return undefined;
  return promptSnapshotEntry(childSessionId, structuredClone(snapshot));
}

/**
 * legacy fork 建 child 后复制父会话当前的快照；没有快照时不写。
 * 写入失败只记 warning、不中断 fork，与主会话的快照写入相同：child 少一份快照无害，第一个请求会
 * 自己记录；中断则会留下一个没有消息的 child。
 */
export async function copyPromptSnapshotToFork(
  runtime: AgentRuntimeInternal,
  childSessionId: AgentRuntimeInternal["sessionId"],
  traceContext: TraceContext,
): Promise<void> {
  const entry = buildForkedPromptSnapshotEntry(runtime, childSessionId);
  if (entry) await saveEntry(runtime, entry, traceContext);
}

function isSessionModel(runtime: AgentRuntimeInternal, model: ModelIdentity): boolean {
  const selection = runtime.getSessionModelSelection();
  return selection?.providerId === model.providerId && selection.modelId === model.modelId;
}

function leadingSystemMessages(entries: readonly RuntimeMessageEntry[]): ModelInputMessage[] {
  return entries.slice(0, countContextPrefixMessages(entries)).flatMap((entry) =>
    entry.kind !== "attachment" && entry.message.role === "system"
      ? [
          {
            role: "system" as const,
            content: structuredClone(entry.message.content),
            ...(entry.message.cacheControl
              ? { cacheControl: { ...entry.message.cacheControl } }
              : {}),
          },
        ]
      : [],
  );
}

async function savePromptSnapshotEntry(
  runtime: AgentRuntimeInternal,
  data: PromptSnapshot | { cleared: true },
  traceContext: TraceContext,
): Promise<void> {
  await saveEntry(runtime, promptSnapshotEntry(runtime.sessionId, data), traceContext);
}

/** 快照行写入失败只记 warning，不中断调用方。 */
async function saveEntry(
  runtime: AgentRuntimeInternal,
  entry: ReturnType<typeof promptSnapshotEntry>,
  traceContext: TraceContext,
): Promise<void> {
  try {
    await runtime.sessionStore?.saveSessionEntry?.(entry);
  } catch (error) {
    runtime.logger?.warn("Prompt snapshot write failed", {
      ...traceContextToLogContext(traceContext),
      error: error instanceof Error ? error.message : String(error),
      event: "prompt_snapshot.write_failed",
    });
  }
}

function promptSnapshotEntry(
  sessionId: AgentRuntimeInternal["sessionId"],
  data: PromptSnapshot | { cleared: true },
) {
  const timestamp = Date.now();
  return {
    id: `${sessionId}:runtime-prompt-snapshot`,
    sessionID: sessionId,
    type: SESSION_ENTRY_PROMPT_SNAPSHOT,
    touchSession: false,
    time: { created: timestamp, updated: timestamp },
    data,
  };
}

export function parsePromptSnapshot(data: unknown): PromptSnapshot | null | undefined {
  if (!isRecord(data)) return undefined;
  if (data.cleared === true) return null;
  const { model, system } = data;
  if (
    !isRecord(model) ||
    typeof model.providerId !== "string" ||
    typeof model.modelId !== "string" ||
    !Array.isArray(system)
  )
    return undefined;
  const systemValid = system.every(
    (message) =>
      isRecord(message) &&
      message.role === "system" &&
      (typeof message.content === "string" || Array.isArray(message.content)) &&
      (message.cacheControl === undefined || isRecord(message.cacheControl)),
  );
  if (!systemValid) return undefined;
  return {
    model: { providerId: model.providerId, modelId: model.modelId },
    system: system as ModelInputMessage[],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
