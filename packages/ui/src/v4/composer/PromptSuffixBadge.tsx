import { SparklesIcon } from "lucide-react";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { cn } from "@/components/lib/utils.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import type { ModelSelectionView } from "@zcode/services";

/** 从模型选择视图解析指定模型的 prompt 尾巴；未配置时返回 undefined。 */
export function resolvePromptSuffix(
  modelSelectionView: ModelSelectionView | null | undefined,
  providerId: string | undefined,
  modelId: string | undefined,
): string | undefined {
  if (!modelSelectionView || !providerId || !modelId) return undefined;
  return modelSelectionView.providers
    .find((provider) => provider.providerId === providerId)
    ?.models.find((model) => model.modelId === modelId)?.config.properties.promptSuffix
    ?.trim() || undefined;
}

/**
 * 当前模型配置了 `properties.promptSuffix` 时显示的只读徽章：
 * 提示用户本轮消息会带固定尾巴。数据来自 modelSelectionView 投影，不另存状态。
 * 尾巴全文见 hover tooltip；不提供编辑入口（编辑走模型设置）。
 */
export function PromptSuffixBadge({
  modelSelectionView,
  providerId,
  modelId,
}: {
  modelSelectionView?: ModelSelectionView | null;
  providerId?: string;
  modelId?: string;
}) {
  const { intl } = useZCodeIntl();
  const suffix = resolvePromptSuffix(modelSelectionView, providerId, modelId);
  if (!suffix) return null;
  return (
    <ControlHintTooltip
      title={intl.formatMessage({ id: "chat.toolbar.promptSuffix.tooltipLabel" })}
      description={suffix}
      side="top"
    >
      <span
        data-testid="v4-composer-prompt-suffix-badge"
        className={cn(
          "inline-flex h-7 shrink-0 items-center gap-1 rounded-full border border-primary/30 bg-primary/10 px-2",
          "text-ui-xs text-primary",
        )}
      >
        <SparklesIcon className="size-3.5" aria-hidden />
        {intl.formatMessage({ id: "chat.toolbar.promptSuffix.label" })}
      </span>
    </ControlHintTooltip>
  );
}
