import type { Locale } from "@zcode/shared";
import type { TurnHeaderRow } from "@zcode/shared/zcode-protocol-v4";
import type { IntlInstance } from "@/i18n/IntlProvider.js";
import { workDurationUnitSeparator } from "@/lib/workDuration.js";
import { formatMessageTimeLabel } from "@/v4/messageTimeLabel.js";

function formatDurationUnit(
  value: number,
  messageId: string,
  intl: IntlInstance,
  locale: Locale,
): string {
  const unit = intl.formatMessage({ id: messageId });
  // 与 lib/workDuration 共用分隔规则（中文、俄语留空格），避免轮头与完成卡写法不一致。
  return `${value}${workDurationUnitSeparator(locale)}${unit}`;
}

/** Desktop 与 Share 共用的工作时长文案，避免同一轮在两个 surface 显示不同单位。 */
export function formatConversationWorkDuration(
  durationMs: number | undefined,
  intl: IntlInstance,
  locale: Locale,
): string | null {
  if (durationMs === undefined) return null;

  const totalSeconds = Math.max(1, Math.round(durationMs / 1000));
  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  const parts: string[] = [];

  if (days > 0) parts.push(formatDurationUnit(days, "chat.history.duration.day", intl, locale));
  if (hours > 0) parts.push(formatDurationUnit(hours, "chat.history.duration.hour", intl, locale));
  if (minutes > 0)
    parts.push(formatDurationUnit(minutes, "chat.history.duration.minute", intl, locale));
  if (seconds > 0 || parts.length === 0) {
    parts.push(formatDurationUnit(seconds, "chat.history.duration.second", intl, locale));
  }

  return parts.slice(0, 2).join(" ");
}

/**
 * 轮终端摘要使用 wall-clock 总用时（含权限/问答等待），不是 `activeMs` 的权威工时；
 * 数据仍只读消费 turnHeader，缺起止时间的旧快照不展示。
 */
export function formatConversationTurnTerminalSummary(
  header: TurnHeaderRow | undefined,
  intl: IntlInstance,
  locale: Locale,
): string | null {
  if (!header || header.executionKind === "controlOnly" || header.state === "running") {
    return null;
  }
  const { startedAt, endedAt } = header;
  if (
    typeof startedAt !== "number" ||
    typeof endedAt !== "number" ||
    !Number.isFinite(startedAt) ||
    !Number.isFinite(endedAt) ||
    startedAt < 0 ||
    endedAt <= 0
  ) {
    return null;
  }
  const duration = formatConversationWorkDuration(Math.max(0, endedAt - startedAt), intl, locale);
  const time = formatMessageTimeLabel(endedAt, locale, intl);
  if (!duration || !time) return null;
  return intl.formatMessage({ id: "chat.history.turnTerminalSummary" }, { duration, time });
}
