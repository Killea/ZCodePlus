import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gpuHandoffControlPath, isGpuHandoffHolding } from "../src/model/gpu-handoff-hold.js";

// docs/chat/gpu-handoff.md「卸载期间其他会话保活」：唯一判定源是助手的 control.json，
// 阶段 releasing/running/restoring 即交接中；读不到、解析不了、其它阶段都按「没有交接」处理。
let home: string;
const homedirFn = () => home;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "gpu-handoff-hold-"));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

async function writeControl(control: unknown) {
  const dir = join(home, ".config", "zcode-gpu-handoff", "state");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "control.json"), JSON.stringify(control));
}

describe("gpuHandoffControlPath", () => {
  it("resolves the helper's control file under the given home", () => {
    expect(gpuHandoffControlPath(() => "/home/u")).toBe(
      "/home/u/.config/zcode-gpu-handoff/state/control.json",
    );
  });
});

describe("isGpuHandoffHolding", () => {
  it.each(["releasing", "running", "restoring"])("holds while phase is %s", async (phase) => {
    await writeControl({ phase, session: "A", revision: "r" });
    expect(await isGpuHandoffHolding({ homedir: homedirFn })).toBe(true);
  });

  it.each(["available", "idle", "failed"])("does not hold while phase is %s", async (phase) => {
    await writeControl({ phase, session: phase === "available" ? null : "A", revision: "r" });
    expect(await isGpuHandoffHolding({ homedir: homedirFn })).toBe(false);
  });

  it("does not hold when the helper is not installed", async () => {
    expect(await isGpuHandoffHolding({ homedir: homedirFn })).toBe(false);
  });

  it("does not hold when the control file is unreadable or malformed", async () => {
    await writeControl("{ not json");
    expect(await isGpuHandoffHolding({ homedir: homedirFn })).toBe(false);
    await writeControl({ phase: 42 });
    expect(await isGpuHandoffHolding({ homedir: homedirFn })).toBe(false);
    await writeControl({});
    expect(await isGpuHandoffHolding({ homedir: homedirFn })).toBe(false);
  });

  it("does not hold when the recorded guardian is dead (stuck residual record)", async () => {
    // 永不存在的 pid（超过 pid_max）→ /proc 读取 ENOENT → 死亡；无人推进恢复，按「没有交接」处理。
    await writeControl({
      phase: "running",
      session: "A",
      revision: "r",
      guardian: { pid: 999_999_999, start: "12345", boot: "boot" },
    });
    expect(await isGpuHandoffHolding({ homedir: homedirFn })).toBe(false);
  });

  it("holds while the recorded guardian is alive", async () => {
    // 用测试进程自身身份（starttime + boot_id）作存活 guardian；正常交接不被误伤。
    const stat = await readFile("/proc/self/stat", "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const boot = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
    await writeControl({
      phase: "running",
      session: "A",
      revision: "r",
      guardian: { pid: process.pid, start: fields[19], boot },
    });
    expect(await isGpuHandoffHolding({ homedir: homedirFn })).toBe(true);
  });
});
