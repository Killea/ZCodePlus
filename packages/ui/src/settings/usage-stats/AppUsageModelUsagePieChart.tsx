import { ChevronDown } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import { Cell, Pie, PieChart } from "recharts";
import {
  resolveTokenPriceTier,
  type AppUsageSnapshot,
  type ModelCostEstimate,
  type TokenPricing,
} from "@zcode/shared";
import { ChartContainer, ChartTooltip, ChartTooltipContent } from "@/components/ui/chart.js";
import { cn } from "@/components/lib/utils.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  buildAppUsageModelPieChartViewModel,
  type AppUsageModelPieSlice,
} from "@/settings/usage-stats/appUsageModelPieChartViewModel.js";
import {
  UsageEmptyState,
  formatCompactTokenUsage,
  formatPercent,
  formatUsageCost,
} from "@/settings/usage-stats/usageStatsUiParts.js";

const APP_USAGE_MODEL_PIE_CHART_MARGIN = {
  top: 4,
  right: 4,
  bottom: 4,
  left: 4,
} as const;

type PieCenterMode = "tokens" | "cost";

export function AppUsageModelUsagePieChart({
  snapshot,
  pricing,
}: {
  snapshot: AppUsageSnapshot;
  pricing: TokenPricing;
}) {
  const { intl, locale } = useZCodeIntl();
  const [centerMode, setCenterMode] = useState<PieCenterMode>("tokens");
  const [expandedKeys, setExpandedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const { chartConfig, chartData, totalModelTokens, totalCost } = useMemo(
    // Recharts 会镜像 data/config props 到内部 store；稳定饼图数据可避免设置页刷新时重复派发。
    () => buildAppUsageModelPieChartViewModel({ intl, snapshot, pricing }),
    [intl, snapshot, pricing],
  );
  const tokenUnit = intl.formatMessage({ id: "settings.usage.tokenUnit" });
  const costLabel = intl.formatMessage({ id: "settings.usage.cost.total" });
  const tier = resolveTokenPriceTier(pricing);

  const toggleCenterMode = useCallback(() => {
    setCenterMode((mode) => (mode === "tokens" ? "cost" : "tokens"));
  }, []);

  const toggleExpand = useCallback((key: string) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  }, []);

  const formatTooltipItem = useCallback(
    (value: unknown, _name: unknown, item: { color?: string; payload?: unknown }) => {
      const slice = item.payload as AppUsageModelPieSlice | undefined;
      const totalTokens = typeof value === "number" ? value : (slice?.totalTokens ?? 0);
      const share = slice?.share ?? 0;
      return (
        <>
          <span
            className="size-2 shrink-0 self-center rounded-full"
            style={{ backgroundColor: item.color ?? slice?.color }}
          />
          <div className="grid min-w-0 flex-1 gap-1">
            <div className="truncate text-foreground-subtle">{slice?.label ?? String(_name)}</div>
            <div className="flex items-center justify-between gap-3">
              <span className="flex items-baseline gap-1 text-foreground">
                <span className="font-mono font-medium tabular-nums">
                  {formatCompactTokenUsage(locale, totalTokens)}
                </span>
                <span className="text-foreground-subtle">{tokenUnit}</span>
              </span>
              <span className="font-mono text-foreground-subtle tabular-nums">
                {formatPercent(locale, share)}
              </span>
            </div>
            {slice ? (
              <div className="font-mono text-ui-sm tabular-nums text-foreground-subtle">
                {formatUsageCost(slice.cost.total, pricing)}
              </div>
            ) : null}
          </div>
        </>
      );
    },
    [locale, pricing, tokenUnit],
  );
  const tooltipContent = useMemo(
    () => <ChartTooltipContent hideLabel indicator="line" formatter={formatTooltipItem} />,
    [formatTooltipItem],
  );

  return (
    <section className="space-y-3 rounded-xl bg-surface p-4">
      <h3 className="text-ui-base font-medium text-foreground">
        {intl.formatMessage({ id: "settings.usage.modelChartTitle" })}
      </h3>
      {totalModelTokens <= 0 ? (
        <UsageEmptyState
          title={intl.formatMessage({ id: "settings.usage.emptyTitle" })}
          description={intl.formatMessage({
            id: "settings.usage.emptyDescription",
          })}
        />
      ) : (
        <div className="grid gap-4 px-3 py-3 md:grid-cols-2">
          <div className="relative mx-auto h-56 w-full max-w-64 self-center md:h-64 md:max-w-72">
            <ChartContainer config={chartConfig} className="relative z-20 h-56 w-full md:h-64">
              <PieChart accessibilityLayer margin={APP_USAGE_MODEL_PIE_CHART_MARGIN}>
                <ChartTooltip cursor={false} content={tooltipContent} />
                <Pie
                  data={chartData}
                  dataKey="totalTokens"
                  nameKey="key"
                  innerRadius="56%"
                  outerRadius="86%"
                  paddingAngle={chartData.length > 1 ? 2 : 0}
                  stroke="var(--color-surface)"
                  strokeWidth={2}
                >
                  {chartData.map((slice) => (
                    <Cell key={slice.key} fill={`var(--color-${slice.key})`} />
                  ))}
                </Pie>
              </PieChart>
            </ChartContainer>
            <div className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center px-8 text-center">
              <button
                type="button"
                onClick={toggleCenterMode}
                title={
                  centerMode === "tokens"
                    ? intl.formatMessage({ id: "settings.usage.cost.showCost" })
                    : intl.formatMessage({ id: "settings.usage.cost.showTokens" })
                }
                aria-label={
                  centerMode === "tokens"
                    ? intl.formatMessage({ id: "settings.usage.cost.showCost" })
                    : intl.formatMessage({ id: "settings.usage.cost.showTokens" })
                }
                className="pointer-events-auto max-w-full truncate rounded text-ui-sm font-semibold text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {centerMode === "tokens"
                  ? formatCompactTokenUsage(locale, totalModelTokens)
                  : formatUsageCost(totalCost.total, pricing)}
              </button>
              <div className="max-w-full truncate text-ui-sm text-foreground-subtle">
                {centerMode === "tokens" ? tokenUnit : costLabel}
              </div>
            </div>
          </div>
          <div className="min-w-0 self-center" role="list">
            {chartData.map((slice) => {
              const expanded = expandedKeys.has(slice.key);
              return (
                <div
                  key={slice.key}
                  className="border-b border-border/70 py-2 last:border-b-0"
                  role="listitem"
                >
                  <div className="grid grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-x-2 gap-y-1">
                    <span
                      className="size-2.5 shrink-0 rounded-sm"
                      style={{ backgroundColor: slice.color }}
                    />
                    <span className="min-w-0 truncate font-mono text-ui-sm text-foreground">
                      {slice.label}
                    </span>
                    <span className="font-mono text-ui-sm text-foreground-subtle tabular-nums">
                      {formatPercent(locale, slice.share)}
                    </span>
                    <button
                      type="button"
                      onClick={() => toggleExpand(slice.key)}
                      aria-expanded={expanded}
                      aria-label={intl.formatMessage({ id: "settings.usage.cost.breakdown" })}
                      className="flex size-5 items-center justify-center rounded text-foreground-subtle hover:bg-background hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <ChevronDown
                        className={cn("size-3.5 transition-transform", expanded && "rotate-180")}
                      />
                    </button>
                    <span className="col-start-2 col-span-3 flex min-w-0 flex-wrap items-baseline gap-x-1.5 text-ui-sm text-foreground-subtle">
                      <span className="truncate">
                        {formatCompactTokenUsage(locale, slice.totalTokens)} {tokenUnit}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums text-foreground">
                        {formatUsageCost(slice.cost.total, pricing)}
                      </span>
                    </span>
                  </div>
                  {expanded ? (
                    <ModelCostBreakdown
                      cost={slice.cost}
                      pricing={pricing}
                      tier={tier}
                      locale={locale}
                      tokenUnit={tokenUnit}
                    />
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}

function ModelCostBreakdown({
  cost,
  pricing,
  tier,
  locale,
  tokenUnit,
}: {
  cost: ModelCostEstimate;
  pricing: TokenPricing;
  tier: { input: number; output: number; cacheRead: number };
  locale: string;
  tokenUnit: string;
}) {
  const { intl } = useZCodeIntl();
  const rows = [
    {
      label: intl.formatMessage({ id: "settings.usage.cost.category.input" }),
      tokens: cost.inputTokens,
      unitPrice: tier.input,
      subtotal: cost.input,
    },
    {
      label: intl.formatMessage({ id: "settings.usage.cost.category.output" }),
      tokens: cost.outputTokens,
      unitPrice: tier.output,
      subtotal: cost.output,
    },
    {
      label: intl.formatMessage({ id: "settings.usage.cost.category.cacheRead" }),
      tokens: cost.cacheReadTokens,
      unitPrice: tier.cacheRead,
      subtotal: cost.cacheRead,
    },
  ];
  return (
    <div className="mt-1.5 space-y-1 rounded-md bg-background/60 px-2.5 py-2">
      {rows.map((row) => (
        <div key={row.label} className="flex items-baseline justify-between gap-2 text-ui-sm">
          <span className="shrink-0 text-foreground-subtle">{row.label}</span>
          <span className="min-w-0 flex-1 truncate text-center font-mono tabular-nums text-foreground-subtle">
            {formatCompactTokenUsage(locale, row.tokens)} {tokenUnit} ×{" "}
            {formatUsageCost(row.unitPrice, pricing)}/M
          </span>
          <span className="shrink-0 font-mono tabular-nums text-foreground">
            {formatUsageCost(row.subtotal, pricing)}
          </span>
        </div>
      ))}
    </div>
  );
}