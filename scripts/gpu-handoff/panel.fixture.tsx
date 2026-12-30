// 只在浏览器验收中注入 Host 快照。实际操作请求、轮询、换会话、控件与样式均走产品组件。
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { GpuHandoffPanel } from "@/gpu-handoff/index.js";
import { ServiceProvider } from "@/hooks/useServices.js";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";
import type { IServiceAccessor, ISystemService } from "@zcode/services";
let session: string | null = null;
let phase = "idle";
const services = {
  systemService: {
    async gpuHandoff({ sessionId, change }: Parameters<ISystemService["gpuHandoff"]>[0]) {
      if (change?.action === "enable" && !session) session = sessionId;
      if (change?.action === "disable" && session === sessionId) session = null;
      return {
        phase: !session ? "available" : session === sessionId ? phase : "other",
        revision: "initial",
        startedAt: Date.now() - 4023000,
      };
    },
  },
} as unknown as IServiceAccessor;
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
