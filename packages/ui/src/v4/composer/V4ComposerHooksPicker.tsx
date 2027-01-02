// Composer「结束时触发的 hook」下拉。
// 契约与 V4ComposerMemoryPicker 同款（宿主注入、菜单打开时宿主拉取、写路径回传 boolean）：
// - 只渲染 event === "Stop" 的 hook（会话结束/模型步无 tool call 时触发）；新建/编辑固定 event=Stop。
// - 行内 hover 操作条：启用/停用 + 编辑 + 删除；顶部「新建 hook」行。
// - 打开弹层前先关菜单（菜单 z-[60] 高于 Dialog z-50，叠层会盖住弹层）。
// - 写路径由宿主注入（onCreateHook/onUpdateHook/onDeleteHook/onToggleHook，成功返回 true）；
//   宿主对接 hooksStore（乐观更新 + saveHooks 整表写 + 回滚），picker 不接触 service。
import { memo, useCallback, useState, type ReactNode } from "react";
import { PencilIcon, PlusIcon, TrashIcon, WebhookIcon } from "lucide-react";
import type { Hook, HookConfig } from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog.js";
import { cn } from "@/components/lib/utils.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  TID_V4_COMPOSER_HOOKS_PICKER,
  TID_V4_COMPOSER_INPUT,
} from "@zcode/shared/test-ids";
import { isCoarseTouchDevice } from "@/lib/pickerFocus.js";

export interface V4ComposerHooksPickerProps {
  /** 当前 workspace 下 event === "Stop" 的 hook 清单（宿主过滤后注入）。 */
  hooks: readonly Hook[];
  loading: boolean;
  error: string | null;
  /** 菜单开合上报：宿主据此拉取最新清单。 */
  onMenuOpenChange?: (open: boolean) => void;
  /** 新建 Stop hook；成功 true / 失败 false（弹层保持打开报错）。 */
  onCreateHook?: (config: HookConfig) => Promise<boolean>;
  /** 编辑单条 hook；成功 true / 失败 false。 */
  onUpdateHook?: (id: string, config: HookConfig) => Promise<boolean>;
  /** 删除单条 hook；成功 true / 失败 false。 */
  onDeleteHook?: (id: string) => Promise<boolean>;
  /** 启用/停用单条 hook；成功 true / 失败 false。 */
  onToggleHook?: (id: string, enabled: boolean) => Promise<boolean>;
  disabled?: boolean;
}

/** 弹层草稿：command 必填，statusMessage 可选；event 固定 Stop。 */
interface HookDraft {
  command: string;
  statusMessage: string;
}

type HookDialogKind = { kind: "create" } | { kind: "edit"; id: string } | { kind: "delete"; id: string };

function V4ComposerHooksPickerImpl({
  hooks,
  loading,
  error,
  onMenuOpenChange,
  onCreateHook,
  onUpdateHook,
  onDeleteHook,
  onToggleHook,
  disabled,
}: V4ComposerHooksPickerProps) {
  const { intl } = useZCodeIntl();
  const [open, setOpen] = useState(false);
  const [dialog, setDialog] = useState<HookDialogKind | null>(null);
  const [draft, setDraft] = useState<HookDraft>({ command: "", statusMessage: "" });

  const handleMenuOpenChange = useCallback(
    (nextOpen: boolean) => {
      setOpen(nextOpen);
      onMenuOpenChange?.(nextOpen);
    },
    [onMenuOpenChange],
  );

  // 弹层打开前先关菜单（菜单 z-[60] 高于 Dialog z-50）。
  const closeMenuForDialog = useCallback((next: HookDialogKind) => {
    setDialog(next);
    setOpen(false);
  }, []);

  const handleOpenCreate = useCallback(() => {
    setDraft({ command: "", statusMessage: "" });
    closeMenuForDialog({ kind: "create" });
  }, [closeMenuForDialog]);

  const handleOpenEdit = useCallback(
    (hook: Hook) => {
      setDraft({ command: hook.command, statusMessage: hook.statusMessage ?? "" });
      closeMenuForDialog({ kind: "edit", id: hook.id });
    },
    [closeMenuForDialog],
  );

  const handleOpenDelete = useCallback(
    (hook: Hook) => {
      closeMenuForDialog({ kind: "delete", id: hook.id });
    },
    [closeMenuForDialog],
  );

  const handleDialogSave = useCallback(
    async (input: HookDraft): Promise<boolean> => {
      if (!dialog) return false;
      const config: HookConfig = {
        event: "Stop",
        type: "command",
        command: input.command.trim(),
        ...(input.statusMessage.trim() ? { statusMessage: input.statusMessage.trim() } : {}),
        enabled: true,
      };
      if (dialog.kind === "create" && onCreateHook) return onCreateHook(config);
      if (dialog.kind === "edit" && onUpdateHook) return onUpdateHook(dialog.id, config);
      return false;
    },
    [dialog, onCreateHook, onUpdateHook],
  );

  const handleDeleteConfirm = useCallback(async (): Promise<boolean> => {
    if (!dialog || dialog.kind !== "delete" || !onDeleteHook) return false;
    return onDeleteHook(dialog.id);
  }, [dialog, onDeleteHook]);

  const handleToggle = useCallback(
    async (hook: Hook) => {
      if (!onToggleHook) return;
      await onToggleHook(hook.id, !hook.enabled);
    },
    [onToggleHook],
  );

  const deleteHook = dialog?.kind === "delete" ? hooks.find((h) => h.id === dialog.id) : undefined;
  const hasActions = Boolean(onCreateHook || onUpdateHook || onDeleteHook || onToggleHook);

  const renderRowAction = (
    suffix: string,
    icon: ReactNode,
    label: string,
    run: () => void,
  ) => (
    <span
      role="button"
      tabIndex={-1}
      aria-label={label}
      data-testid={`${TID_V4_COMPOSER_HOOKS_PICKER}-item-action-${suffix}`}
      className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-foreground-subtle hover:bg-accent hover:text-foreground"
      onPointerDown={(event) => event.stopPropagation()}
      onPointerUp={(event) => event.stopPropagation()}
      onPointerCancel={(event) => event.stopPropagation()}
      onMouseDown={(event) => {
        event.stopPropagation();
        event.preventDefault();
      }}
      onClick={(event) => {
        event.stopPropagation();
        event.preventDefault();
        run();
      }}
    >
      {icon}
    </span>
  );

  return (
    <>
      <DropdownMenu open={open} onOpenChange={handleMenuOpenChange}>
        <ControlHintTooltip
          title={intl.formatMessage({ id: "chat.toolbar.hooks.label" })}
          description={intl.formatMessage({ id: "chat.toolbar.hooks.tooltip" })}
          open={open ? false : undefined}
        >
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={disabled}
              aria-label={intl.formatMessage({ id: "chat.toolbar.hooks.label" })}
              data-testid={TID_V4_COMPOSER_HOOKS_PICKER}
              data-composer-collapse-priority="3"
              className="group/hooks h-7 w-auto gap-1 whitespace-nowrap rounded-lg px-2 text-foreground-subtle hover:text-foreground-subtle"
            >
              <WebhookIcon className="size-4" />
              <span className="hidden @xl/composer:inline group-data-[composer-compact=true]/hooks:hidden">
                {intl.formatMessage({ id: "chat.toolbar.hooks.label" })}
              </span>
            </Button>
          </DropdownMenuTrigger>
        </ControlHintTooltip>
        <DropdownMenuContent
          side="top"
          sideOffset={4}
          data-testid={`${TID_V4_COMPOSER_HOOKS_PICKER}-content`}
          className="w-80"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (!isCoarseTouchDevice())
              document
                .querySelector<HTMLElement>(`[data-testid="${TID_V4_COMPOSER_INPUT}"]`)
                ?.focus();
          }}
        >
          <div className="max-h-[320px] overflow-y-auto">
            <DropdownMenuLabel className="text-ui-xs text-foreground-subtlest">
              {intl.formatMessage({ id: "chat.toolbar.hooks.section" })}
            </DropdownMenuLabel>
            {onCreateHook ? (
              <DropdownMenuItem
                onSelect={handleOpenCreate}
                data-testid={`${TID_V4_COMPOSER_HOOKS_PICKER}-new`}
                className="min-h-9 py-1.5"
              >
                <PlusIcon className="size-4 shrink-0 text-foreground-subtle" />
                {intl.formatMessage({ id: "chat.toolbar.hooks.new" })}
              </DropdownMenuItem>
            ) : null}
            {loading ? (
              <div className="px-2 py-1.5 text-ui-sm text-foreground-subtlest">
                {intl.formatMessage({ id: "common.loading" })}
              </div>
            ) : error ? (
              <div className="px-2 py-1.5 text-ui-sm text-destructive">
                {intl.formatMessage({ id: "chat.toolbar.hooks.error" })}
              </div>
            ) : hooks.length === 0 ? (
              <div className="px-2 py-1.5 text-ui-sm text-foreground-subtlest">
                {intl.formatMessage({ id: "chat.toolbar.hooks.empty" })}
              </div>
            ) : (
              hooks.map((hook) => (
                <DropdownMenuItem
                  key={hook.id}
                  data-testid={`${TID_V4_COMPOSER_HOOKS_PICKER}-item-${hook.id}`}
                  className="group/hooks-item min-h-10 items-center gap-2 py-1.5"
                  onSelect={(event) => event.preventDefault()}
                >
                  <WebhookIcon
                    className={cn(
                      "size-4 shrink-0",
                      hook.enabled ? "text-foreground-subtle" : "text-foreground-subtlest opacity-50",
                    )}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-ui-base text-foreground">{hook.command}</span>
                    <span className="block text-ui-xs text-foreground-subtlest">
                      {hook.enabled
                        ? intl.formatMessage({ id: "chat.toolbar.hooks.enabled" })
                        : intl.formatMessage({ id: "chat.toolbar.hooks.disabled" })}
                    </span>
                  </span>
                  {hasActions ? (
                    <span className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover/hooks-item:opacity-100">
                      {onToggleHook
                        ? renderRowAction(
                            hook.enabled ? "disable" : "enable",
                            <WebhookIcon className="size-3.5" />,
                            hook.enabled
                              ? intl.formatMessage({ id: "chat.toolbar.hooks.disable" })
                              : intl.formatMessage({ id: "chat.toolbar.hooks.enable" }),
                            () => void handleToggle(hook),
                          )
                        : null}
                      {onUpdateHook
                        ? renderRowAction(
                            "edit",
                            <PencilIcon className="size-3.5" />,
                            intl.formatMessage({ id: "chat.toolbar.hooks.edit" }),
                            () => handleOpenEdit(hook),
                          )
                        : null}
                      {onDeleteHook
                        ? renderRowAction(
                            "delete",
                            <TrashIcon className="size-3.5" />,
                            intl.formatMessage({ id: "chat.toolbar.hooks.delete" }),
                            () => handleOpenDelete(hook),
                          )
                        : null}
                    </span>
                  ) : null}
                </DropdownMenuItem>
              ))
            )}
          </div>
        </DropdownMenuContent>
      </DropdownMenu>
      {dialog && dialog.kind !== "delete" ? (
        <Dialog
          open
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setDialog(null);
          }}
        >
          <DialogContent className="w-[min(90vw,32rem)]">
            <DialogHeader>
              <DialogTitle data-testid={`${TID_V4_COMPOSER_HOOKS_PICKER}-dialog-title`}>
                {dialog.kind === "edit"
                  ? intl.formatMessage({ id: "chat.toolbar.hooks.dialogTitleEdit" })
                  : intl.formatMessage({ id: "chat.toolbar.hooks.dialogTitleCreate" })}
              </DialogTitle>
              <DialogDescription>
                {intl.formatMessage({ id: "chat.toolbar.hooks.dialogDescription" })}
              </DialogDescription>
            </DialogHeader>
            <div className="flex flex-col gap-2">
              <Input
                value={draft.command}
                onChange={(event) => setDraft((d) => ({ ...d, command: event.target.value }))}
                placeholder={intl.formatMessage({ id: "chat.toolbar.hooks.commandPlaceholder" })}
                aria-label={intl.formatMessage({ id: "chat.toolbar.hooks.commandLabel" })}
                data-testid={`${TID_V4_COMPOSER_HOOKS_PICKER}-dialog-command`}
                className="rounded-lg border border-input-border bg-input px-2 py-1.5 text-ui-base shadow-none"
              />
              <Input
                value={draft.statusMessage}
                onChange={(event) => setDraft((d) => ({ ...d, statusMessage: event.target.value }))}
                placeholder={intl.formatMessage({ id: "chat.toolbar.hooks.statusPlaceholder" })}
                aria-label={intl.formatMessage({ id: "chat.toolbar.hooks.statusLabel" })}
                data-testid={`${TID_V4_COMPOSER_HOOKS_PICKER}-dialog-status`}
                className="rounded-lg border border-input-border bg-input px-2 py-1.5 text-ui-base shadow-none"
              />
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" size="sm" onClick={() => setDialog(null)}>
                {intl.formatMessage({ id: "common.cancel" })}
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={!draft.command.trim()}
                onClick={() => {
                  void handleDialogSave(draft).then((ok) => {
                    if (ok) setDialog(null);
                  });
                }}
                data-testid={`${TID_V4_COMPOSER_HOOKS_PICKER}-dialog-save`}
              >
                {intl.formatMessage({ id: "common.save" })}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
      {dialog?.kind === "delete" ? (
        <AlertDialog
          open
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setDialog(null);
          }}
        >
          <AlertDialogContent data-testid={`${TID_V4_COMPOSER_HOOKS_PICKER}-delete-confirm`}>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {intl.formatMessage({ id: "chat.toolbar.hooks.deleteConfirmTitle" })}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {deleteHook ? deleteHook.command : ""}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel size="sm">{intl.formatMessage({ id: "common.cancel" })}</AlertDialogCancel>
              <AlertDialogAction
                size="sm"
                className="text-destructive-foreground bg-destructive hover:bg-destructive/90"
                onClick={(event) => {
                  event.preventDefault();
                  void handleDeleteConfirm().then((ok) => {
                    if (ok) setDialog(null);
                  });
                }}
              >
                {intl.formatMessage({ id: "common.delete" })}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      ) : null}
    </>
  );
}

export const V4ComposerHooksPicker = memo(V4ComposerHooksPickerImpl);