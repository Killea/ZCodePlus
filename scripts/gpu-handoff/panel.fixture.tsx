// 只在浏览器验收中注入 Host 快照。实际操作请求、轮询、换会话、控件与样式均走产品组件。
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { GpuHandoffPanel } from "@/gpu-handoff/index.js";
import { ServiceProvider } from "@/hooks/useServices.js";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";
import type { IServiceAccessor, ISystemService } from "@zcode/services";
let session: string | null = null;
let phase = "idle";
// 夹具记录 Host 收到的写请求，供浏览器脚本断言 release-orphan 携带了正确的持有者。
const writes: { action: string; sessionId: string; ownerSessionId?: string }[] = [];
const services = {
  systemService: {
    async gpuHandoff({ sessionId, change }: Parameters<ISystemService["gpuHandoff"]>[0]) {
      if (change) {
        writes.push({
          action: change.action,
          sessionId,
          ...(change.ownerSessionId ? { ownerSessionId: change.ownerSessionId } : {}),
        });
        // 与 Host 一致：release-orphan 只在携带的持有者仍是当前持有者时生效。
        if (change.action === "release-orphan") {
          if (session && session === change.ownerSessionId) session = null;
        } else if (change.action === "enable" && !session) session = sessionId;
        else if (change.action === "disable" && session === sessionId) session = null;
      }
      const heldByOther = !!session && session !== sessionId;
      return {
        phase: !session ? "available" : session === sessionId ? phase : "other",
        revision: "initial",
        startedAt: Date.now() - 4023000,
        ...(heldByOther
          ? {
              ownerSessionId: session,
              // 与 Host 投影一致：交接进行中（releasing/running/restoring）额外投影等待标志，
              // 其他会话据此显示橙色等待状态（docs/chat/gpu-handoff.md「卸载期间其他会话保活」）。
              ...(phase === "releasing" || phase === "running" || phase === "restoring"
                ? { handoffActive: true }
                : {}),
            }
          : {}),
      };
    },
  },
} as unknown as IServiceAccessor;
declare global {
  interface Window {
    __gpuWrites?: typeof writes;
  }
}
window.__gpuWrites = writes;
function Demo() {
  const [sid, setSid] = useState("A");
  const [generation, refresh] = useState(0);
  const [mobile, setMobile] = useState(false);
  return (
    <ZCodeIntlProvider initialLocale="zh-CN">
      <ServiceProvider services={services}>
        <main className="bg-background text-foreground p-3">
          <GpuHandoffPanel key={sid + generation} sessionId={sid} canManage={!mobile} />
          <button id="switch" onClick={() => setSid(sid === "A" ? "B" : "A")}>
            Switch
          </button>
          <button id="mobile" onClick={() => setMobile(!mobile)}>
            Mobile
          </button>
          <select
            id="stage"
            value={phase}
            onChange={(e) => {
              phase = e.target.value;
              refresh(generation + 1);
            }}
          >
            {["idle", "releasing", "running", "restoring", "failed"].map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
        </main>
      </ServiceProvider>
    </ZCodeIntlProvider>
  );
}
createRoot(document.querySelector("#root")!).render(<Demo />);
