// GPU 交接 Host 投影与 release-orphan 守卫（docs/chat/gpu-handoff.md「定位持有者」）。
// 助手调用被拦截并记录；真实助手行为由 scripts/gpu-handoff/handoff.test.mjs 覆盖。
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// vi.mock 会被提升到文件顶部，它引用的状态必须同样经 vi.hoisted 声明。
const { calls } = vi.hoisted(() => ({ calls: [] as string[][] }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFile: (
      file: string,
      args: readonly string[],
      opts: unknown,
      cb: (err: Error | null) => void,
    ) => {
      if (!file.endsWith("gpu-handoff")) {
        return (actual.execFile as unknown as Function)(file, args, opts, cb);
      }
      calls.push([...args]);
      setImmediate(() => cb(null));
      return undefined;
    },
  };
});

const { createSystemService } = await import("../src/system/systemService.js");

const REVISION = "11111111-1111-4111-8111-111111111111";
const OTHER_REVISION = "22222222-2222-4222-8222-222222222222";
let home: string;
let dir: string;

async function writeControl(control: unknown) {
  await mkdir(join(dir, "state"), { recursive: true });
  await writeFile(join(dir, "state", "control.json"), JSON.stringify(control));
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "gpu-handoff-"));
  dir = join(home, ".config", "zcode-gpu-handoff");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "config.json"), JSON.stringify({ version: 2, enabled: true }));
  calls.length = 0;
  process.env.HOME = home;
});

afterEach(async () => {
  delete process.env.HOME;
  await rm(home, { recursive: true, force: true });
});

const service = () => createSystemService({ localDesktop: true, platform: "linux" });

describe("gpuHandoff other 阶段投影", () => {
  it("向其他会话透出持有者 ID，供目录树解析标题与跳转", async () => {
    await writeControl({ phase: "idle", session: "A", revision: REVISION });
    expect(await service().gpuHandoff({ sessionId: "B" })).toEqual({
      phase: "other",
      revision: REVISION,
      ownerSessionId: "A",
    });
  });

  // 交接进行中（releasing/running/restoring）投影等待标志与起始时间，其他会话据此
  // 显示与持有者一致的橙色等待状态（docs/chat/gpu-handoff.md「卸载期间其他会话保活」）。
  it.each(["releasing", "running", "restoring"] as const)(
    "交接进行中（%s）时向其他会话投影 handoffActive 与 startedAt",
    async (phase) => {
      await writeControl({
        phase,
        session: "A",
        revision: REVISION,
        startedAt: 1_735_689_600_000,
      });
      expect(await service().gpuHandoff({ sessionId: "B" })).toEqual({
        phase: "other",
        revision: REVISION,
        ownerSessionId: "A",
        handoffActive: true,
        startedAt: 1_735_689_600_000,
      });
    },
  );

  it("failed 不算交接中，bystander 不投影等待标志", async () => {
    await writeControl({
      phase: "failed",
      session: "A",
      revision: REVISION,
      startedAt: 1_735_689_600_000,
    });
    expect(await service().gpuHandoff({ sessionId: "B" })).toEqual({
      phase: "other",
      revision: REVISION,
      ownerSessionId: "A",
    });
  });

  it("guardian 已死（遗留记录）时 bystander 不投影等待标志", async () => {
    // 与持有者视图 lost 检查对齐：guardian 死亡则无人推进恢复，不显示「自动继续」。
    await writeControl({
      phase: "running",
      session: "A",
      revision: REVISION,
      startedAt: 1_735_689_600_000,
      guardian: { pid: 999_999_999, start: "12345", boot: "boot" },
    });
    expect(await service().gpuHandoff({ sessionId: "B" })).toEqual({
      phase: "other",
      revision: REVISION,
      ownerSessionId: "A",
    });
  });

  it("guardian 存活时 bystander 仍投影等待标志", async () => {
    // 用测试进程自身身份（starttime + boot_id）作存活 guardian；正常交接不被误伤。
    const stat = await readFile("/proc/self/stat", "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const boot = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
    await writeControl({
      phase: "running",
      session: "A",
      revision: REVISION,
      startedAt: 1_735_689_600_000,
      guardian: { pid: process.pid, start: fields[19], boot },
    });
    expect(await service().gpuHandoff({ sessionId: "B" })).toEqual({
      phase: "other",
      revision: REVISION,
      ownerSessionId: "A",
      handoffActive: true,
      startedAt: 1_735_689_600_000,
    });
  });

  it("持有者自己查询时不带 ownerSessionId", async () => {
    await writeControl({ phase: "idle", session: "A", revision: REVISION });
    const snapshot = await service().gpuHandoff({ sessionId: "A" });
    expect(snapshot).toEqual({ phase: "idle", revision: REVISION });
  });
});

describe("gpuHandoff release-orphan", () => {
  it("核对持有者与版本后，以持有者名义调助手 disable", async () => {
    await writeControl({ phase: "idle", session: "A", revision: REVISION });
    await service().gpuHandoff({
      sessionId: "B",
      change: { action: "release-orphan", revision: REVISION, ownerSessionId: "A" },
    });
    expect(calls).toEqual([["control", "disable", "A", REVISION]]);
  });

  it("持有者已换人时拒绝，不调用助手", async () => {
    await writeControl({ phase: "idle", session: "C", revision: REVISION });
    await expect(
      service().gpuHandoff({
        sessionId: "B",
        change: { action: "release-orphan", revision: REVISION, ownerSessionId: "A" },
      }),
    ).rejects.toThrow("gpu_handoff_change_rejected");
    expect(calls).toEqual([]);
  });

  it("版本过期时拒绝，不调用助手", async () => {
    await writeControl({ phase: "idle", session: "A", revision: OTHER_REVISION });
    await expect(
      service().gpuHandoff({
        sessionId: "B",
        change: { action: "release-orphan", revision: REVISION, ownerSessionId: "A" },
      }),
    ).rejects.toThrow("gpu_handoff_change_rejected");
    expect(calls).toEqual([]);
  });

  it("缺少持有者 ID 时拒绝，不调用助手", async () => {
    await writeControl({ phase: "idle", session: "A", revision: REVISION });
    await expect(
      service().gpuHandoff({
        sessionId: "B",
        change: { action: "release-orphan", revision: REVISION },
      }),
    ).rejects.toThrow("gpu_handoff_change_rejected");
    expect(calls).toEqual([]);
  });

  it("持有者不能借 release-orphan 解除自己（走普通 disable 即可）", async () => {
    await writeControl({ phase: "idle", session: "A", revision: REVISION });
    await expect(
      service().gpuHandoff({
        sessionId: "A",
        change: { action: "release-orphan", revision: REVISION, ownerSessionId: "A" },
      }),
    ).rejects.toThrow("gpu_handoff_change_rejected");
    expect(calls).toEqual([]);
  });

  it("普通 disable 仍以请求方名义调用，不受影响", async () => {
    await writeControl({ phase: "idle", session: "A", revision: REVISION });
    await service().gpuHandoff({
      sessionId: "A",
      change: { action: "disable", revision: REVISION },
    });
    expect(calls).toEqual([["control", "disable", "A", REVISION]]);
  });
});
