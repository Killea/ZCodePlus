import { memo, useCallback } from "react";
import { ArrowRight, CircleAlert, Cpu, LockKeyhole, RefreshCw } from "lucide-react";
import type { ProjectTask } from "@/project-sidebar/contract.js";
import { Button } from "@/components/ui/button.js";
import { useGpuHandoff } from "@/hooks/useSystemService.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
// 直接引目录 owner 而非侧栏 barrel：barrel 会把整个侧栏及其静态资源拖进任何挂面板的 bundle。
import { useOptionalProjectDirectory } from "@/project-sidebar/ProjectDirectoryProvider.js";
import { requestTaskNavigation } from "@/store/zcodeSessionStoreNavigation.js";
import type { GpuHandoffPanelProps } from "./contract.js";

function elapsed(start: number) {
  const seconds = Math.max(0, Math.floor((Date.now() - start) / 1000));
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((value) => String(value).padStart(2, "0"))
    .join(":");
}

// 目录树按数组引用缓存反查表，与 ConversationRowView 的同名函数同形；受管模块不能引其私有实现。
const taskByIdCache = new WeakMap<object, Map<string, ProjectTask>>();
function findTaskById(tasks: readonly ProjectTask[], taskId: string): ProjectTask | undefined {
  let index = taskByIdCache.get(tasks);
  if (!index) {
    index = new Map<string, ProjectTask>();
    for (const task of tasks) if (!index.has(task.taskId)) index.set(task.taskId, task);
    taskByIdCache.set(tasks, index);
  }
  return index.get(taskId);
}

export const GpuHandoffPanel = memo(function GpuHandoffPanel({
  sessionId,
  canManage,
}: GpuHandoffPanelProps) {
  const { intl } = useZCodeIntl();
  const { snapshot, pending, failed, change } = useGpuHandoff(sessionId);
  const directory = useOptionalProjectDirectory();
  const ownerSessionId = snapshot?.phase === "other" ? snapshot.ownerSessionId : undefined;
  // 归档会话仍在目录树里，所以已进历史的持有者也能定位；解析不到视为已删除。
  const owner =
    directory && ownerSessionId ? findTaskById(directory.tree.tasks, ownerSessionId) : undefined;
  const ownerGone = ownerSessionId !== undefined && !owner;
  const handleOpenOwner = useCallback(() => {
    if (!owner?.workspacePath) return;
    requestTaskNavigation({
      taskId: owner.taskId,
      workspacePath: owner.workspacePath,
      ...(owner.workspaceIdentity ? { workspaceIdentity: owner.workspaceIdentity } : {}),
    });
  }, [owner]);
  if (!snapshot) return null;
  const { phase, startedAt, handoffActive } = snapshot;
  const available = phase === "available";
  // 其他会话在交接进行中显示与持有者一致的橙色等待状态，而不是隐藏面板
  // （docs/chat/gpu-handoff.md「卸载期间其他会话保活」）。
  const waiting = phase === "other" && handoffActive === true;
  if (!canManage && (available || (phase === "other" && !waiting))) return null;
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
      : waiting || active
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
        <span className="font-medium">
          {intl.formatMessage({ id: waiting ? "gpu.waiting" : "gpu." + phase })}
        </span>
        {phase === "other" && ownerGone ? (
          <div className="text-ui-caption" data-testid="gpu-handoff-owner-gone">
            {intl.formatMessage({ id: "gpu.other.deleted" })}
          </div>
        ) : null}
        {waiting ? (
          <div className="text-ui-caption">{intl.formatMessage({ id: "gpu.waiting.detail" })}</div>
        ) : active || phase === "failed" ? (
          <div className="text-ui-caption">
            {intl.formatMessage({ id: "gpu." + phase + ".detail" })}
          </div>
        ) : null}
      </div>
      {(active || waiting) && startedAt ? (
        <span className="font-mono tabular-nums">{elapsed(startedAt)}</span>
      ) : null}
      {phase === "other" && owner ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-testid="gpu-handoff-open-owner"
          className="max-w-full"
          onClick={handleOpenOwner}
        >
          <ArrowRight className="size-4 shrink-0" aria-hidden="true" />
          <span className="truncate">
            {intl.formatMessage({ id: "gpu.other.open" }, { title: owner.title })}
          </span>
        </Button>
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
      {canManage && phase === "other" && ownerGone ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-testid="gpu-handoff-release-orphan"
          disabled={pending}
          onClick={() => void change("release-orphan")}
        >
          {intl.formatMessage({ id: "gpu.disable" })}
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
