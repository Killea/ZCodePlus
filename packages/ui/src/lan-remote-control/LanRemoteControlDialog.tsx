import { memo, useEffect, useMemo, useState } from "react";
import QRCode from "qrcode";
import type { LanRemoteControlStatus } from "@zcode/shared";
import { CopyIcon, LoaderCircle, MonitorSmartphone, RefreshCw, Unplug } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { toast } from "@/components/ui/toast.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";

/** LAN 直连弹窗：二维码 + 可复制地址/端口 + 状态。能力与中继一致，差异只在传输。 */
export const LanRemoteControlDialog = memo(function LanRemoteControlDialogComponent({
  open,
  onOpenChange,
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
  initialTaskId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  initialTaskId?: string;
}) {
  const platform = usePlatform();
  const { intl } = useZCodeIntl();
  const [status, setStatus] = useState<LanRemoteControlStatus>({ status: "idle" });
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [selectedAddress, setSelectedAddress] = useState<string | null>(null);

  const fmt = intl.formatMessage;

  // 打开即启动/复用会话；启动后进入轮询。模式与 WebRemoteControlDialog 一致。
  useEffect(() => {
    if (!open || !platform.startLanRemoteControl || !platform.getLanRemoteControlStatus) return;
    let cancelled = false;
    void (async () => {
      try {
        const current = await platform.getLanRemoteControlStatus!();
        if (
          current.status === "running" ||
          current.status === "active" ||
          current.status === "starting"
        ) {
          if (!cancelled) setStatus(current);
          return;
        }
        const result = await platform.startLanRemoteControl!({
          workspacePath,
          workspaceIdentity,
          remoteSessionId,
          initialTaskId,
        });
        if (!cancelled) {
          setStatus({
            status: result.status,
            qrUrl: result.qrUrl,
            connectUrl: result.connectUrl,
            addresses: result.addresses,
            port: result.port,
            workspacePath,
            workspaceIdentity,
            remoteSessionId,
            initialTaskId,
          });
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.error("[LanRemoteControlDialog] start failed", { error: message });
        if (!cancelled) {
          setStatus({
            status: "error",
            error: message,
            failure: { reason: "unexpected-error", message },
          });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, platform, workspacePath, workspaceIdentity, remoteSessionId, initialTaskId]);

  useEffect(() => {
    if (!open || !platform.getLanRemoteControlStatus) return;
    let cancelled = false;
    const intervalId = window.setInterval(() => {
      void platform.getLanRemoteControlStatus!()
        .then((next) => {
          if (!cancelled)
            setStatus((current) =>
              next.status === "idle" && current.status !== "idle" ? current : next,
            );
        })
        .catch(() => {});
    }, 1000);
    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
  }, [open, platform]);

  const addresses = useMemo(() => status.addresses ?? [], [status.addresses]);
  const primary = addresses.find((item) => item.primary) ?? addresses[0];
  // 多网卡场景自动排序可能选中不可达网段；用户可手动切换，二维码/链接按选中地址重写 host。
  // URL 中 sid/token 等会话参数与地址无关，客户端替换 hostname 即可，无需新增 IPC。
  const effectiveAddress =
    selectedAddress && addresses.some((item) => item.address === selectedAddress)
      ? selectedAddress
      : primary?.address;
  const activeUrl = useMemo(() => {
    if (!status.connectUrl || !effectiveAddress) return status.connectUrl;
    try {
      const url = new URL(status.connectUrl);
      url.hostname = effectiveAddress;
      return url.toString();
    } catch {
      return status.connectUrl;
    }
  }, [status.connectUrl, effectiveAddress]);

  useEffect(() => {
    if (!activeUrl) {
      setQrDataUrl(null);
      return;
    }
    let cancelled = false;
    void QRCode.toDataURL(activeUrl, { width: 220, margin: 1 })
      .then((url) => {
        if (!cancelled) setQrDataUrl(url);
      })
      .catch(() => setQrDataUrl(null));
    return () => {
      cancelled = true;
    };
  }, [activeUrl]);

  const copyText = async (text: string, labelId: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast(fmt({ id: labelId }));
    } catch {
      toast(fmt({ id: "lanRemoteControl.copyFailed" }));
    }
  };

  const statusLabel = (() => {
    switch (status.status) {
      case "active":
        return fmt({ id: "lanRemoteControl.status.active" });
      case "running":
        return fmt({ id: "lanRemoteControl.status.running" });
      case "starting":
        return fmt({ id: "lanRemoteControl.status.starting" });
      case "error":
        return fmt({ id: "lanRemoteControl.status.error" });
      case "unavailable":
        return fmt({ id: "lanRemoteControl.status.unavailable" });
      default:
        return fmt({ id: "lanRemoteControl.status.idle" });
    }
  })();

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md" data-testid="lan-remote-control-dialog">
        <DialogHeader>
          <DialogTitle>{fmt({ id: "lanRemoteControl.title" })}</DialogTitle>
          <DialogDescription>{fmt({ id: "lanRemoteControl.description" })}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-4">
          <div className="flex items-start gap-4">
            <div className="flex size-[120px] shrink-0 items-center justify-center rounded-lg border border-border bg-surface p-1">
              {qrDataUrl ? (
                <img src={qrDataUrl} alt="LAN remote control QR" className="size-full" />
              ) : status.status === "starting" ? (
                <LoaderCircle className="size-6 animate-spin text-foreground-subtle" />
              ) : (
                <MonitorSmartphone className="size-6 text-foreground-subtlest" />
              )}
            </div>
            <div className="flex min-w-0 flex-1 flex-col gap-1.5">
              <div className="flex items-center gap-2">
                <span
                  className={`size-2 rounded-full ${
                    status.status === "active"
                      ? "bg-success"
                      : status.status === "error"
                        ? "bg-destructive"
                        : "bg-warning"
                  }`}
                />
                <span className="text-ui-sm font-medium text-foreground">{statusLabel}</span>
              </div>
              {status.mobileDeviceInfo?.platform || status.mobileDeviceInfo?.name ? (
                <span className="text-ui-xs text-foreground-subtle">
                  {[status.mobileDeviceInfo.name, status.mobileDeviceInfo.platform]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              ) : null}
              <span className="text-ui-xs text-warning">
                {fmt({ id: "lanRemoteControl.trustedNetworkWarning" })}
              </span>
            </div>
          </div>

          {primary ? (
            <div className="flex flex-col gap-2 rounded-lg border border-border bg-surface px-3 py-2.5">
              <span className="text-ui-xs text-foreground-subtle">
                {fmt({ id: "lanRemoteControl.selectAddressHint" })}
              </span>
              <div className="flex max-h-36 flex-col gap-1 overflow-y-auto">
                {addresses.map((item) => {
                  const selected = item.address === effectiveAddress;
                  return (
                    <div
                      key={`${item.interfaceName}-${item.address}`}
                      className={`flex cursor-pointer items-center justify-between gap-2 rounded-md border px-2 py-1 ${
                        selected
                          ? "border-primary bg-surface-hover"
                          : "border-transparent hover:bg-surface-hover"
                      }`}
                      data-testid={`lan-remote-control-address-option-${item.address}`}
                      onClick={() => setSelectedAddress(item.address)}
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <span
                          className={`size-2 shrink-0 rounded-full border ${
                            selected
                              ? "border-primary bg-primary"
                              : "border-foreground-subtlest bg-transparent"
                          }`}
                        />
                        <span
                          className={`truncate font-mono text-ui-sm ${
                            selected ? "text-foreground" : "text-foreground-subtle"
                          }`}
                        >
                          {item.address}:{status.port ?? ""}
                        </span>
                        <span className="shrink-0 text-ui-xs text-foreground-subtlest">
                          {item.interfaceName}
                        </span>
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        onClick={(event) => {
                          event.stopPropagation();
                          void copyText(
                            `${item.address}:${status.port ?? ""}`,
                            "lanRemoteControl.copied",
                          );
                        }}
                      >
                        <CopyIcon className="size-3" />
                      </Button>
                    </div>
                  );
                })}
              </div>
              {activeUrl ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="w-full"
                  data-testid="lan-remote-control-copy-link"
                  onClick={() => void copyText(activeUrl, "lanRemoteControl.copied")}
                >
                  <CopyIcon className="size-3.5" />
                  {fmt({ id: "lanRemoteControl.copyLink" })}
                </Button>
              ) : null}
            </div>
          ) : null}

          {status.failure?.reason === "no-lan-address" ? (
            <div className="text-ui-sm text-destructive">
              {fmt({ id: "lanRemoteControl.noLanAddress" })}
            </div>
          ) : null}
          {status.error ? <div className="text-ui-sm text-destructive">{status.error}</div> : null}

          <div className="flex items-center justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={
                !platform.refreshLanRemoteControlQr ||
                (status.status !== "running" && status.status !== "active")
              }
              data-testid="lan-remote-control-refresh"
              onClick={() => {
                void platform.refreshLanRemoteControlQr?.().catch((error: unknown) => {
                  toast(fmt({ id: "lanRemoteControl.copyFailed" }));
                  logger.warn("[LanRemoteControlDialog] refresh failed", error);
                });
              }}
            >
              <RefreshCw className="size-3.5" />
              {fmt({ id: "lanRemoteControl.refreshQr" })}
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={!platform.stopLanRemoteControl || status.status === "idle"}
              data-testid="lan-remote-control-stop"
              onClick={() => {
                void platform.stopLanRemoteControl?.().then(() => {
                  setStatus({ status: "idle" });
                });
              }}
            >
              <Unplug className="size-3.5" />
              {fmt({ id: "lanRemoteControl.stop" })}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
});
