import { memo } from "react";
import { CirclePause } from "lucide-react";
import {
  TID_COMPACT_PAUSE_BANNER,
  TID_COMPACT_PAUSE_RESUME,
} from "@zcode/shared/test-ids";
import { Button } from "@/components/ui/button.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

export interface CompactPauseBannerProps {
  onResume: () => void;
}

/**
 * 「下次压缩上下文时暂停任务」parked 等待条（docs/conversation-product-protocol.md）。
 * 渲染在 composer 上方状态区，独立于上下文用量面板——面板可能因用量数据缺失或
 * modelLocked 抑制而不渲染，park 后恢复入口必须始终可达。橙色等待 tone 与 GPU
 * handoff bystander 同语义：本轮停在下一个自动压缩点，恢复后继续压缩并推进。
 * 只读投影 compactPause.paused；UI 不另存第二份状态。
 */
export const CompactPauseBanner = memo(function CompactPauseBanner({
  onResume,
}: CompactPauseBannerProps) {
  const { intl } = useZCodeIntl();
  return (
    <div
      data-testid={TID_COMPACT_PAUSE_BANNER}
      className="mb-2 flex w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-1 bg-warning-surface px-3 py-1.5 text-ui-sm text-warning-surface-foreground"
    >
      <CirclePause className="size-4 shrink-0" aria-hidden="true" />
      <div className="min-w-0 flex-1 basis-40 break-words" role="status">
        <span className="font-medium">
          {intl.formatMessage({ id: "compactPause.waiting" })}
        </span>
        <div className="text-ui-caption">
          {intl.formatMessage({ id: "compactPause.waiting.detail" })}
        </div>
      </div>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        data-testid={TID_COMPACT_PAUSE_RESUME}
        onClick={onResume}
      >
        {intl.formatMessage({ id: "compactPause.resume" })}
      </Button>
    </div>
  );
});