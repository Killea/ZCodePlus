import { useEffect, useState, type JSX } from "react";
import { MonitorSmartphone } from "lucide-react";
import type { LanRemoteControlStatus } from "@zcode/shared";
import { LanRemoteControlDialog } from "./LanRemoteControlDialog.js";
import { Button } from "@/components/ui/button.js";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { cn } from "@/components/lib/utils.js";

/** 桌面板左侧栏的 LAN 直连入口：独立于中继远控图标，点击打开二维码弹窗。 */
export function WorkspaceLanRemoteControlTrigger({
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
  initialTaskId,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  initialTaskId?: string;
}): JSX.Element {
  const platform = usePlatform();
  const { intl } = useZCodeIntl();
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<LanRemoteControlStatus["status"]>("idle");

  useEffect(() => {
    if (!platform.getLanRemoteControlStatus) return;
    let cancelled = false;
    const intervalId = window.setInterval(() => {
      void platform.getLanRemoteControlStatus!()
        .then((next) => {
          if (!cancelled) setStatus(next.status);
        })
        .catch(() => {});
    }, 2000);
    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
  }, [platform]);

  const tone =
    status === "active"
      ? "text-success hover:text-success"
      : status === "running" || status === "starting"
        ? "text-warning hover:text-warning"
        : status === "error"
          ? "text-destructive hover:text-destructive"
          : "text-foreground-subtlest hover:text-foreground";

  return (
    <>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid="workspace-lan-remote-control-trigger"
            className={cn("shrink-0", tone)}
            onClick={() => setOpen(true)}
          >
            <MonitorSmartphone className="size-4" />
          </Button>
        </TooltipTrigger>
        <TooltipContent>{intl.formatMessage({ id: "lanRemoteControl.trigger" })}</TooltipContent>
      </Tooltip>
      <LanRemoteControlDialog
        open={open}
        onOpenChange={setOpen}
        workspacePath={workspacePath}
        workspaceIdentity={workspaceIdentity}
        remoteSessionId={remoteSessionId}
        initialTaskId={initialTaskId}
      />
    </>
  );
}
