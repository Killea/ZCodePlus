import { memo } from "react";
import { CircleAlert, Cpu, LockKeyhole, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { useGpuHandoff } from "@/hooks/useSystemService.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type { GpuHandoffPanelProps } from "./contract.js";

function elapsed(start: number) {
  const seconds = Math.max(0, Math.floor((Date.now() - start) / 1000));
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((value) => String(value).padStart(2, "0"))
    .join(":");
}

export const GpuHandoffPanel = memo(function GpuHandoffPanel({
  sessionId,
  canManage,
}: GpuHandoffPanelProps) {
  const { intl } = useZCodeIntl();
  const { snapshot, pending, failed, change } = useGpuHandoff(sessionId);
  if (!snapshot) return null;
  const { phase, startedAt } = snapshot;
  const available = phase === "available";
  if (!canManage && (available || phase === "other")) return null;
  const active = phase === "releasing" || phase === "running" || phase === "restoring";
  const action = available
    ? "enable"
    : phase === "idle"
      ? "disable"
      : phase === "failed"
        ? "retry"
        : null;
  const Icon =
    phase === "failed"
      ? CircleAlert
      : phase === "other"
        ? LockKeyhole
        : phase === "restoring"
          ? RefreshCw
          : Cpu;
  const tone =
    phase === "failed"
      ? "bg-destructive-surface text-destructive-surface-foreground"
      : active
        ? "bg-warning-surface text-warning-surface-foreground"
        : phase === "idle"
          ? "bg-success-surface text-success-surface-foreground"
          : "bg-surface text-foreground-subtle";
  return (
    <div
      data-testid="gpu-handoff"
      data-phase={phase}
      className={`mb-2 flex w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-1 px-3 py-1.5 text-ui-sm ${tone}`}
    >
      <Icon className="size-4 shrink-0" aria-hidden="true" />
      <div className="min-w-0 flex-1 basis-40 break-words" role="status">
        <span className="font-medium">{intl.formatMessage({ id: "gpu." + phase })}</span>
        {active || phase === "failed" ? (
          <div className="text-ui-caption">
            {intl.formatMessage({ id: "gpu." + phase + ".detail" })}
          </div>
        ) : null}
      </div>
      {active && startedAt ? (
        <span className="font-mono tabular-nums">{elapsed(startedAt)}</span>
      ) : null}
      {canManage && action ? (
        <Button
          type="button"
          size="sm"
          variant={available ? "outline" : "ghost"}
          disabled={pending}
          onClick={() => void change(action)}
        >
          {intl.formatMessage({ id: "gpu." + action })}
        </Button>
      ) : null}
      {failed ? (
        <span role="alert" className="basis-full text-ui-caption">
          {intl.formatMessage({ id: "gpu.error" })}
        </span>
      ) : null}
    </div>
  );
});
