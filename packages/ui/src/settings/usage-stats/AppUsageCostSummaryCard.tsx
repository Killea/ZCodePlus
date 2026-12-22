import { SlidersHorizontal } from "lucide-react";
import {
  DEFAULT_TOKEN_PRICING,
  estimateUsageCost,
  type AppUsageSnapshot,
  type TokenPricing,
} from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { formatUsageCost } from "@/settings/usage-stats/usageStatsUiParts.js";

/**
 * 「成本估算」摘要卡：当前范围内全部模型 token 用量的折合成本 +
 * 读取/生成/缓存读取三类拆分 + 定价依据说明 + 「自定义价格」入口。
 * 与模型用量饼图共用同一份范围 snapshot，范围切换即重算。
 */
export function AppUsageCostSummaryCard({
  snapshot,
  pricing,
  onCustomize,
}: {
  snapshot: AppUsageSnapshot;
  pricing: TokenPricing;
  onCustomize: () => void;
}) {
  const { intl } = useZCodeIntl();
  const totalCost = estimateUsageCost(snapshot.models, pricing);
  const categories = [
    {
      label: intl.formatMessage({ id: "settings.usage.cost.category.input" }),
      value: totalCost.input,
    },
    {
      label: intl.formatMessage({ id: "settings.usage.cost.category.output" }),
      value: totalCost.output,
    },
    {
      label: intl.formatMessage({ id: "settings.usage.cost.category.cacheRead" }),
      value: totalCost.cacheRead,
    },
  ];
  const modeLabel = intl.formatMessage({
    id:
      pricing.priceMode === "offPeak"
        ? "settings.usage.cost.priceMode.offPeak"
        : "settings.usage.cost.priceMode.unified",
  });
  const note = isDefaultTokenPricing(pricing)
    ? intl.formatMessage({ id: "settings.usage.cost.pricingNoteDefault" }, { mode: modeLabel })
    : intl.formatMessage({ id: "settings.usage.cost.pricingNoteCustom" });

  return (
    <section className="space-y-3 rounded-xl bg-surface p-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-ui-base font-medium text-foreground">
          {intl.formatMessage({ id: "settings.usage.cost.title" })}
        </h3>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-8 rounded-md bg-background"
          onClick={onCustomize}
        >
          <SlidersHorizontal className="size-3.5" />
          {intl.formatMessage({ id: "settings.usage.cost.customize" })}
        </Button>
      </div>
      <div className="flex flex-wrap items-baseline gap-x-2">
        <span className="font-mono text-3xl font-semibold tabular-nums text-foreground">
          {formatUsageCost(totalCost.total, pricing)}
        </span>
        <span className="text-ui-base text-foreground-subtle">
          {intl.formatMessage({ id: "settings.usage.cost.total" })}
        </span>
      </div>
      <p className="text-ui-sm text-foreground-subtle">{note}</p>
      <div className="grid grid-cols-3 gap-2">
        {categories.map((category) => (
          <div key={category.label} className="min-w-0 rounded-lg bg-background/60 px-3 py-2">
            <div className="truncate text-ui-sm text-foreground-subtle">{category.label}</div>
            <div className="mt-0.5 truncate font-mono text-ui-base tabular-nums text-foreground">
              {formatUsageCost(category.value, pricing)}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

/** 与默认参考定价完全一致（模式/币种/汇率/两档单价）时展示 DeepSeek 参考价说明。 */
function isDefaultTokenPricing(pricing: TokenPricing): boolean {
  return (
    pricing.priceMode === DEFAULT_TOKEN_PRICING.priceMode &&
    pricing.currency === DEFAULT_TOKEN_PRICING.currency &&
    pricing.exchangeRate === DEFAULT_TOKEN_PRICING.exchangeRate &&
    pricing.offPeak.input === DEFAULT_TOKEN_PRICING.offPeak.input &&
    pricing.offPeak.output === DEFAULT_TOKEN_PRICING.offPeak.output &&
    pricing.offPeak.cacheRead === DEFAULT_TOKEN_PRICING.offPeak.cacheRead &&
    pricing.unified.input === DEFAULT_TOKEN_PRICING.unified.input &&
    pricing.unified.output === DEFAULT_TOKEN_PRICING.unified.output &&
    pricing.unified.cacheRead === DEFAULT_TOKEN_PRICING.unified.cacheRead
  );
}
