import type { AppUsageRange, TokenPricing } from "@zcode/shared";
import { Flame } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { formatCompactTokenNumber } from "@/lib/tokenNumberFormat.js";

export const RANGE_OPTIONS: AppUsageRange[] = ["7d", "30d"];
export const USAGE_STATS_TABS_LIST_CLASS =
  "flex h-7 rounded-full bg-surface p-0.5 group-data-horizontal/tabs:h-7";
export const USAGE_STATS_TABS_TRIGGER_CLASS =
  "h-6 flex-none justify-center rounded-full border-transparent bg-transparent px-2.5 py-0 text-ui-sm font-medium text-foreground-subtle data-active:border-transparent data-active:bg-background data-active:text-foreground data-active:shadow-none dark:data-active:border-transparent dark:data-active:bg-background";

export function formatCompactNumber(locale: string, value: number): string {
  if (!Number.isFinite(value)) {
    return "--";
  }
  return new Intl.NumberFormat(locale, {
    notation: value >= 1000 ? "compact" : "standard",
    maximumFractionDigits: value >= 1000 ? 1 : 0,
  }).format(value);
}

export function formatCompactTokenUsage(_locale: string, value: number): string {
  // 使用统计的 token 数值是技术统计口径：所有 locale 统一英文 K/M/B，
  // 不随中文 localized compact 渲染为万/亿。共享 formatCompactTokenNumber
  // 仍保留 locale 行为，供 Start Plan 等其它展示场景使用。
  return formatCompactTokenNumber("en-US", value);
}

export function formatSummaryCompactTokenUsage(locale: string, value: number): string {
  return formatCompactTokenUsage(locale, value);
}

export function formatPercent(locale: string, value: number): string {
  return new Intl.NumberFormat(locale, {
    style: "percent",
    maximumFractionDigits: value >= 0.1 ? 0 : 1,
  }).format(value);
}

/**
 * 把 USD 成本换算成显示币种并格式化（货币符号 + 数值）。
 * CNY 按 pricing.exchangeRate 换算；大数值用英文 K/M/B 紧凑单位（与 token 口径一致，强制 en-US）。
 * 成本恒非负；小于 1 时保留至多 4 位小数。
 */
export function formatUsageCost(usd: number, pricing: TokenPricing): string {
  if (!Number.isFinite(usd)) {
    return "--";
  }
  const isCny = pricing.currency === "CNY";
  const rate = isCny && pricing.exchangeRate > 0 ? pricing.exchangeRate : 1;
  const value = usd * rate;
  // 汇率换算可能把极大输入（如 1e308 × 7.2）推成 Infinity，
  // 与格式化前的有限检查同等对待，避免显示 "¥∞"。
  if (!Number.isFinite(value)) {
    return "--";
  }
  const symbol = isCny ? "¥" : "$";
  const abs = Math.abs(value);
  if (abs === 0) {
    return `${symbol}0`;
  }
  // 4 位小数会把 0 < |value| < 0.00005 的非零成本舍入成 0（显示 "$0"），
  // 让缓存读取这类极小值看起来像免费。用 "<$0.0001" 明确"非零但低于显示精度"。
  if (abs < 0.00005) {
    return `<${symbol}0.0001`;
  }
  const number =
    abs >= 1000
      ? new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(abs)
      : new Intl.NumberFormat("en-US", {
          maximumFractionDigits: abs >= 1 ? 2 : 4,
        }).format(abs);
  return `${symbol}${number}`;
}

export function formatDay(locale: string, dateKey: string | null): string {
  if (!dateKey) {
    return "--";
  }
  const date = new Date(`${dateKey}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime())) {
    // BigModel monitor 接口偶尔返回空字符串或非 yyyy-MM-dd 格式的日期,
    // 之前直接交给 Intl.DateTimeFormat 会抛 RangeError 把整个图表炸掉。
    return dateKey;
  }
  return new Intl.DateTimeFormat(locale, {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
  }).format(date);
}

export function formatFullDay(locale: string, dateKey: string | null): string {
  if (!dateKey) {
    return "--";
  }
  const date = new Date(`${dateKey}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime())) {
    return dateKey;
  }
  return new Intl.DateTimeFormat(locale, {
    timeZone: "UTC",
    year: "numeric",
    month: "long",
    day: "numeric",
  }).format(date);
}

export function formatMonth(locale: string, dateKey: string): string {
  const date = new Date(`${dateKey}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime())) {
    return dateKey.slice(5, 7);
  }
  return new Intl.DateTimeFormat(locale, {
    timeZone: "UTC",
    month: "short",
  }).format(date);
}

export function resolveModelLabel(
  intl: ReturnType<typeof useZCodeIntl>["intl"],
  modelId: string | null,
): string {
  return (
    modelId?.trim() || intl.formatMessage({ id: "settings.usage.unknownModel" })
  );
}

export function UsageMetricCard({
  icon: Icon,
  label,
  value,
  helper,
  helperPlacement = "below",
  valueSize = "xl",
}: {
  icon: typeof Flame;
  label: string;
  value: string;
  helper?: string;
  helperPlacement?: "below" | "inline";
  valueSize?: "sm" | "base" | "lg" | "xl";
}) {
  const valueNode = (
    <div
      className={cn(
        "truncate font-semibold text-foreground",
        valueSize === "sm"
          ? "text-ui-base"
          : valueSize === "base"
          ? "text-ui-lg"
          : valueSize === "lg"
            ? "text-lg"
            : "text-3xl",
      )}
    >
      {value}
    </div>
  );

  return (
    <div className="min-w-0 rounded-xl bg-surface px-3.5 py-3">
      <div className="flex min-w-0 items-center gap-2 text-ui-base text-foreground-subtle">
        <Icon className="size-3.5 shrink-0 text-foreground-subtle" />
        <span className="truncate">{label}</span>
      </div>
      {helperPlacement === "inline" && helper ? (
        <div className="mt-2 flex min-w-0 items-baseline gap-2">
          {valueNode}
          <div className="min-w-0 truncate text-ui-base text-foreground-subtle">
            {helper}
          </div>
        </div>
      ) : (
        <div className="mt-2">{valueNode}</div>
      )}
      {helper && helperPlacement === "below" ? (
        <div className="mt-0.5 truncate text-ui-base text-foreground-subtle">
          {helper}
        </div>
      ) : null}
    </div>
  );
}

export function UsageEmptyState({
  title,
  description,
}: {
  title: string;
  description: string;
}) {
  return (
    <div className="rounded-xl border border-dashed border-border px-4 py-10 text-center">
      <div className="text-ui-base font-medium text-foreground">{title}</div>
      <div className="mt-2 text-ui-base text-foreground-subtle">{description}</div>
    </div>
  );
}
