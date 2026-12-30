// Linux 上单个受管实例。所有写操作都由持有交接锁的 guardian 调用。
import { readFile, readlink } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { once } from "node:events";
const exec = promisify(execFile);
export async function identity(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return null;
  try {
    const stat = await readFile("/proc/" + pid + "/stat", "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (["Z", "X"].includes(fields[0])) return null;
    return {
      pid,
      start: fields[19],
      boot: (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim(),
    };
  } catch (e) {
    if (e.code === "ENOENT" || e.code === "ESRCH") return null;
    throw e;
  }
}
export async function alive(ref) {
  if (!ref) return false;
  const current = await identity(ref.pid);
  return !!current && current.start === ref.start && current.boot === ref.boot;
}
async function request(port, path, timeout, method = "GET") {
  const r = await fetch("http://127.0.0.1:" + port + path, {
    method,
    redirect: "error",
    signal: AbortSignal.timeout(Math.max(1, timeout)),
  });
  if (!r.ok) throw Error("http_" + r.status);
  return r.json();
}
async function probe(cfg, deadline) {
  for (let i = 0; i < cfg.llamazeApiPortRange && Date.now() < deadline; i++) {
    const port = cfg.llamazeApiPort + i;
    try {
      if (
        (await request(port, "/", Math.min(1500, deadline - Date.now()))).service ===
        "llama-server-gui"
      )
        return port;
    } catch {}
  }
  throw Error("gui_unavailable");
}
async function status(port, ms) {
  const s = await request(port, "/status", ms);
  if (typeof s.running !== "boolean" || (s.running && (!Number.isSafeInteger(s.pid) || s.pid < 2)))
    throw Error("invalid_status");
  return s;
}
async function modelId(port, ms) {
  const list = await request(port, "/v1/models", ms);
  const id = list.data?.[0]?.id;
  if (typeof id !== "string" || !id) throw Error("invalid_model");
  return id;
}
async function healthy(target, deadline) {
  try {
    const ms = () => Math.min(3000, deadline - Date.now());
    return (
      (await request(target.port, "/health", ms())).status === "ok" &&
      (await modelId(target.port, ms())) === target.id
    );
  } catch {
    return false;
  }
}
async function capture(pid, port, id) {
  // 只重放目标实例的绝对路径及运行所需变量。旧版完整 environ 中可能包含用户凭据。
  const root = "/proc/" + pid;
  const ref = await identity(pid);
  const exe = await readlink(root + "/exe");
  const argv = (await readFile(root + "/cmdline", "utf8")).split("\0");
  argv.pop();
  if (
    !ref ||
    basename(exe) !== "ninfer-serve" ||
    !isAbsolute(exe) ||
    argv[0] !== exe ||
    Number(argv[argv.indexOf("--port") + 1]) !== port ||
    argv[argv.indexOf("--model-id") + 1] !== id ||
    argv.some((x) => /^--.*(?:api-key|password|secret|token)(?:=|$)/i.test(x))
  )
    return null;
  const env = {};
  for (const item of (await readFile(root + "/environ", "utf8")).split("\0")) {
    const i = item.indexOf("="),
      key = item.slice(0, i);
    if (
      /^(?:HOME|USER|LANG|PATH|LD_LIBRARY_PATH|LC_ALL|OMP_NUM_THREADS|CUDA_VISIBLE_DEVICES|CUDA_DEVICE_ORDER|XDG_CACHE_HOME)$/.test(
        key,
      )
    )
      env[key] = item.slice(i + 1);
  }
  const cwd = await readlink(root + "/cwd");
  if (!(await alive(ref))) throw Error("instance_changed");
  return { exe, args: argv.slice(1), cwd, env };
}
export async function inspect(cfg) {
  const url = new URL(cfg.healthUrl);
  if (
    url.hostname !== "127.0.0.1" ||
    url.protocol !== "http:" ||
    url.pathname !== "/health" ||
    !url.port
  )
    throw Error("invalid_endpoint");
  const port = Number(url.port);
  const gui = await probe(cfg, Date.now() + 15000);
  const s = await status(gui, cfg.statusRequestMs);
  if (!s.running || !s.model || Number(s.port) !== port) throw Error("model_not_managed");
  const id = await modelId(port, cfg.statusRequestMs);
  const target = { gui, port, id, model: s.model, pid: s.pid };
  if (!(await healthy(target, Date.now() + cfg.statusRequestMs))) throw Error("model_not_ready");
  if (cfg.respawnFallback) {
    target.launch = await capture(s.pid, port, id);
    if (!target.launch) throw Error("unverified_process");
  }
  return target;
}
async function gpuFree(cfg, deadline) {
  // nvidia-smi 失败是未知状态，绝不能当作显存已释放。
  do {
    try {
      const { stdout } = await exec(
        "nvidia-smi",
        ["--query-gpu=memory.used", "--format=csv,noheader,nounits"],
        { timeout: Math.max(1, Math.min(5000, deadline - Date.now())) },
      );
      const value = stdout.trim().split("\n")[0];
      if (/^\d+$/.test(value) && Number(value) <= cfg.gpuFreeThresholdMiB) return true;
    } catch {}
    await sleep(Math.max(0, Math.min(cfg.healthPollMs, deadline - Date.now())));
  } while (Date.now() < deadline);
  return false;
}
export async function releaseGpu(cfg, t) {
  const s = await status(t.gui, cfg.statusRequestMs);
  if (!s.running || s.pid !== t.pid || s.model !== t.model || Number(s.port) !== t.port)
    throw Error("instance_changed");
  const stopped = await request(t.gui, "/stop", cfg.stopRequestMs, "POST");
  if (stopped.stopped !== true) throw Error("stop_failed");
  if (!(await gpuFree(cfg, Date.now() + cfg.vramWaitMs))) throw Error("gpu_busy_or_unknown");
}
async function launchDirect(launch) {
  if (!launch || !isAbsolute(launch.exe) || basename(launch.exe) !== "ninfer-serve")
    throw Error("no_verified_launch");
  const child = spawn(launch.exe, launch.args, {
    env: launch.env,
    cwd: launch.cwd,
    detached: true,
    stdio: "ignore",
  });
  // spawn 的异步错误须由事件接住，否则会直接终止负责恢复的进程。
  await once(child, "spawn");
  child.unref();
  return identity(child.pid);
}
export async function restore(cfg, t, log) {
  const deadline = Date.now() + cfg.postBudgetMs + cfg.guardianCeilingMs;
  let direct = null,
    attempt = 0,
    nextStart = 0;
  const remaining = (ms) => Math.max(1, Math.min(ms, deadline - Date.now()));
  const ramDeadline = Math.min(deadline, Date.now() + cfg.hostRamWaitMs);
  while (Date.now() < deadline) {
    if (await healthy(t, deadline)) return;
    try {
      const available =
        Number((await readFile("/proc/meminfo", "utf8")).match(/^MemAvailable:\s+(\d+)/m)?.[1]) /
        1024;
      if (available < cfg.hostRamMinAvailableMiB && Date.now() < ramDeadline) {
        await sleep(remaining(cfg.healthPollMs));
        continue;
      }
      if (Date.now() >= nextStart && !(await alive(direct))) {
        let gui;
        try {
          gui = await probe(cfg, deadline);
        } catch {}
        let startDirect = !gui;
        if (gui) {
          const s = await status(gui, remaining(cfg.statusRequestMs));
          if (s.model !== t.model || Number(s.port) !== t.port) throw Error("model_changed");
          if (s.running) {
            await sleep(remaining(cfg.healthPollMs));
            continue;
          }
          const r = await request(gui, "/start", remaining(cfg.startRequestMs), "POST");
          startDirect = r.started !== true && !/already running/i.test(r.error ?? "");
        }
        if (startDirect && cfg.respawnFallback && t.launch && Date.now() < deadline) {
          // GUI 失联时避免误杀其它服务；目标已恢复或显存仍占用时不启动第二个实例。
          if (await healthy(t, deadline)) return;
          if (
            (await gpuFree(cfg, Math.min(deadline, Date.now() + cfg.vramWaitMs))) &&
            Date.now() < deadline
          ) {
            direct = await launchDirect(t.launch);
            await log("direct_start");
          }
        }
        nextStart =
          Date.now() + Math.min(30000, cfg.reloadRetryBackoffMs * 2 ** Math.min(attempt++, 4));
      }
    } catch (e) {
      await log("retry", { reason: safeReason(e) });
      nextStart = Date.now() + cfg.reloadRetryBackoffMs;
    }
    await sleep(remaining(cfg.healthPollMs));
  }
  throw Error("restore_timeout");
}
export function safeReason(error) {
  return /^[a-z][a-z_0-9]{1,48}$/.test(error?.message) ? error.message : "operation_failed";
}
