import { useEffect, useRef, useState } from "react";
import {
  DEFAULT_TOKEN_PRICING,
  type TokenPriceMode,
  type TokenPriceTier,
  type TokenPricing,
  type TokenPricingCurrency,
} from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { Switch } from "@/components/ui/switch.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

type TierField = keyof TokenPriceTier;

const TIER_FIELDS: readonly TierField[] = ["input", "output", "cacheRead"];

/** 数值以字符串驻留草稿，允许 "0." 这类中间态输入；保存时才解析。 */
interface TierDraft {
  input: string;
  output: string;
  cacheRead: string;
}

interface PricingDraft {
  priceMode: TokenPriceMode;
  currency: TokenPricingCurrency;
  exchangeRate: string;
  offPeak: TierDraft;
  unified: TierDraft;
}

function tierToDraft(tier: TokenPriceTier): TierDraft {
  return {
    input: String(tier.input),
    output: String(tier.output),
    cacheRead: String(tier.cacheRead),
  };
}

function pricingToDraft(pricing: TokenPricing): PricingDraft {
  return {
    priceMode: pricing.priceMode,
    currency: pricing.currency,
    exchangeRate: String(pricing.exchangeRate),
    offPeak: tierToDraft(pricing.offPeak),
    unified: tierToDraft(pricing.unified),
  };
}

/**
 * 只接受十进制数字（可含前导/末尾小数点），拒绝 0x10、1e5、Infinity、NaN、
 * 数字分隔符等 Number() 也会解析但并非用户本意的写法；非法输入回退当前值。
 */
const DECIMAL_INPUT_PATTERN = /^\d*\.?\d*$/;

function parsePriceInput(raw: string, fallback: number): number {
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  if (!DECIMAL_INPUT_PATTERN.test(trimmed)) return fallback;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function parseRateInput(raw: string, fallback: number): number {
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  if (!DECIMAL_INPUT_PATTERN.test(trimmed)) return fallback;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * 「自定义价格」对话框：价格模式 / 币种 switch、当前模式单价编辑、
 * CNY 汇率输入与恢复默认。两档单价都保留在草稿里（切换模式即时换显示值），
 * 保存时组装完整 TokenPricing 交给宿主持久化（appSettings 浅合并要求整对象提交）。
 */
export function TokenPricingDialog({
  open,
  pricing,
  onOpenChange,
  onSave,
}: {
  open: boolean;
  pricing: TokenPricing;
  onOpenChange: (open: boolean) => void;
  onSave: (pricing: TokenPricing) => void;
}) {
  const { intl } = useZCodeIntl();
  const [draft, setDraft] = useState<PricingDraft>(() => pricingToDraft(pricing));

  // 用 ref 持有最新 pricing：草稿只在"打开"这一跃迁时重置（依赖仅 open）。
  // 若把 pricing 放进依赖，父组件因无关原因重渲染导致 pricing 对象身份变化时，
  // 会在对话框打开期间覆盖用户未保存的编辑；ref 读取避免了这一身份耦合。
  const latestPricingRef = useRef(pricing);
  latestPricingRef.current = pricing;

  // 每次打开都从当前生效定价重置草稿，避免残留上次未保存的编辑。
  useEffect(() => {
    if (!open) return;
    setDraft(pricingToDraft(latestPricingRef.current));
  }, [open]);

  const priceModeLabel = intl.formatMessage({ id: "settings.usage.cost.priceMode" });
  const activeTier = draft[draft.priceMode];

  const handlePriceModeChange = (offPeak: boolean) => {
    setDraft((prev) => ({ ...prev, priceMode: offPeak ? "offPeak" : "unified" }));
  };

  const handleCurrencyChange = (cny: boolean) => {
    setDraft((prev) => ({ ...prev, currency: cny ? "CNY" : "USD" }));
  };

  const handleTierFieldChange = (field: TierField, value: string) => {
    setDraft((prev) => {
      if (prev.priceMode === "offPeak") {
        return { ...prev, offPeak: { ...prev.offPeak, [field]: value } };
      }
      return { ...prev, unified: { ...prev.unified, [field]: value } };
    });
  };

  const handleSave = () => {
    // 空或非法输入回退当前值，避免静默写入 0 / NaN 污染本机定价。
    onSave({
      priceMode: draft.priceMode,
      currency: draft.currency,
      exchangeRate: parseRateInput(draft.exchangeRate, pricing.exchangeRate),
      offPeak: {
        input: parsePriceInput(draft.offPeak.input, pricing.offPeak.input),
        output: parsePriceInput(draft.offPeak.output, pricing.offPeak.output),
        cacheRead: parsePriceInput(draft.offPeak.cacheRead, pricing.offPeak.cacheRead),
      },
      unified: {
        input: parsePriceInput(draft.unified.input, pricing.unified.input),
        output: parsePriceInput(draft.unified.output, pricing.unified.output),
        cacheRead: parsePriceInput(draft.unified.cacheRead, pricing.unified.cacheRead),
      },
    });
  };

  const modeLabel = (mode: TokenPriceMode) =>
    intl.formatMessage({
      id:
        mode === "offPeak"
          ? "settings.usage.cost.priceMode.offPeak"
          : "settings.usage.cost.priceMode.unified",
    });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="w-[min(420px,calc(100vw-2rem))] max-w-none"
        data-testid="token-pricing-dialog"
      >
        <DialogHeader>
          <DialogTitle>{intl.formatMessage({ id: "settings.usage.cost.customize" })}</DialogTitle>
          <DialogDescription className="text-ui-sm">
            {intl.formatMessage({ id: "settings.usage.cost.scopeNote" })}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="flex items-center justify-between gap-4">
            <div className="min-w-0">
              <div className="text-ui-base text-foreground">{priceModeLabel}</div>
              <div className="text-ui-sm text-foreground-subtle">
                {intl.formatMessage({ id: "settings.usage.cost.priceModeHint" })}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <span className="text-ui-sm text-foreground-subtle">
                {modeLabel(draft.priceMode)}
              </span>
              <Switch
                data-testid="token-pricing-mode"
                aria-label={priceModeLabel}
                checked={draft.priceMode === "offPeak"}
                onCheckedChange={handlePriceModeChange}
              />
            </div>
          </div>

          <div className="flex items-center justify-between gap-4">
            <div className="text-ui-base text-foreground">
              {intl.formatMessage({ id: "settings.usage.cost.currency" })}
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <span className="text-ui-sm text-foreground-subtle">{draft.currency}</span>
              <Switch
                data-testid="token-pricing-currency"
                aria-label={intl.formatMessage({ id: "settings.usage.cost.currency" })}
                checked={draft.currency === "CNY"}
                onCheckedChange={handleCurrencyChange}
              />
            </div>
          </div>

          {draft.currency === "CNY" ? (
            <div className="space-y-1">
              <div className="flex items-center justify-between gap-4">
                <span className="text-ui-base text-foreground">
                  {intl.formatMessage({ id: "settings.usage.cost.exchangeRate" })}
                </span>
                <Input
                  data-testid="token-pricing-exchange-rate"
                  className="w-24 text-right font-mono tabular-nums"
                  value={draft.exchangeRate}
                  inputMode="decimal"
                  aria-label={intl.formatMessage({ id: "settings.usage.cost.exchangeRate" })}
                  onChange={(event) =>
                    setDraft((prev) => ({ ...prev, exchangeRate: event.target.value }))
                  }
                />
              </div>
              <p className="text-right text-ui-sm text-foreground-subtle">
                {intl.formatMessage({ id: "settings.usage.cost.exchangeRateHint" })}
              </p>
            </div>
          ) : null}

          <div className="space-y-2">
            <div className="text-ui-base text-foreground">
              {intl.formatMessage({ id: "settings.usage.cost.unitPrice" })}
            </div>
            {TIER_FIELDS.map((field) => {
              const categoryLabel = intl.formatMessage({
                id: `settings.usage.cost.category.${field}`,
              });
              return (
                <div key={field} className="flex items-center justify-between gap-4">
                  <span className="text-ui-base text-foreground-subtle">{categoryLabel}</span>
                  <Input
                    data-testid={`token-pricing-${field}`}
                    className="w-28 text-right font-mono tabular-nums"
                    value={activeTier[field]}
                    inputMode="decimal"
                    aria-label={`${categoryLabel} ${intl.formatMessage({
                      id: "settings.usage.cost.unitPrice",
                    })}`}
                    onChange={(event) => handleTierFieldChange(field, event.target.value)}
                  />
                </div>
              );
            })}
          </div>
        </div>

        <DialogFooter className="flex flex-row items-center justify-between gap-3 sm:justify-between">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="token-pricing-restore-default"
            onClick={() => setDraft(pricingToDraft(DEFAULT_TOKEN_PRICING))}
          >
            {intl.formatMessage({ id: "settings.usage.cost.restoreDefault" })}
          </Button>
          <div className="flex items-center gap-2">
            <Button type="button" variant="secondary" size="sm" onClick={() => onOpenChange(false)}>
              {intl.formatMessage({ id: "common.cancel" })}
            </Button>
            <Button type="button" size="sm" data-testid="token-pricing-save" onClick={handleSave}>
              {intl.formatMessage({ id: "common.confirm" })}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
