#!/usr/bin/env node
import { fork, spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID, createHash } from "node:crypto";
import {
  appendFile,
  mkdir,
  open,
  readFile,
  rename,
  stat,
  writeFile,
  rm,
  readdir,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { alive, identity, inspect, releaseGpu, restore, safeReason } from "./model.mjs";

process.umask(0o077);
const script = fileURLToPath(import.meta.url);
const root = join(homedir(), ".config/zcode-gpu-handoff");
const dir = join(root, "state"),
  control = join(dir, "control.json");
const [mode, ...args] = process.argv.slice(2);
const sessionPattern = /^[a-zA-Z0-9_.:-]{1,200}$/;
const ticketPattern = /^[0-9a-f-]{36}$/;
const dry = process.env.ZCODE_GPU_HANDOFF_DRY_RUN === "1";
const emit = (data) => process.stdout.write(JSON.stringify(data) + "\n");
const check = (ok, reason) => {
  if (!ok) throw Error(reason);
};
const ticketPath = (id) => {
  check(ticketPattern.test(id), "invalid_ticket");
  return join(dir, "job-" + id + ".json");
};
const suppliedSession = process.env.ZCODE_SESSION_ID;
const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
const digest = (body) => createHash("sha256").update(body).digest("hex");
const defaults = {
  llamazeApiPort: 8910,
  llamazeApiPortRange: 10,
  healthUrl: "http://127.0.0.1:8080/health",
  healthPollMs: 2000,
  postBudgetMs: 225000,
  guardianCeilingMs: 420000,
  respawnFallback: true,
  reloadRetryBackoffMs: 5000,
  gpuFreeThresholdMiB: 1000,
  vramWaitMs: 20000,
  hostRamMinAvailableMiB: 10240,
  hostRamWaitMs: 60000,
  stopRequestMs: 40000,
  startRequestMs: 15000,
  statusRequestMs: 6000,
  autoDetect: [],
};
async function json(file, fallback) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (e) {
    if (e.code === "ENOENT" && fallback !== undefined) return fallback;
    throw Error("invalid_state");
  }
}
async function config() {
  const cfg = { ...defaults, ...(await json(join(root, "config.json"))) };
  for (const [key, value] of Object.entries(defaults))
    if (typeof value === "number")
      check(
        Number.isSafeInteger(cfg[key]) &&
          cfg[key] >= (key === "hostRamMinAvailableMiB" ? 0 : 1) &&
          cfg[key] <= 2147483647,
        "invalid_config",
      );
  check(
    cfg.llamazeApiPortRange <= 32 &&
      cfg.llamazeApiPort + cfg.llamazeApiPortRange <= 65536 &&
      Array.isArray(cfg.autoDetect) &&
      typeof cfg.respawnFallback === "boolean" &&
      cfg.version === 2,
    "invalid_config",
  );
  return cfg;
}
async function atomic(file, data) {
  const tmp = file + "." + randomUUID() + ".tmp";
  await writeFile(tmp, JSON.stringify(data) + "\n", { flag: "wx", mode: 0o600 });
  await rename(tmp, file);
}
async function log(event, info = {}) {
  try {
    const file = join(root, "log", "handoff.log");
    await mkdir(join(root, "log"), { recursive: true, mode: 0o700 });
    if ((await stat(file).catch(() => null))?.size > 5 * 1024 * 1024)
      await rename(file, file + ".1");
    await appendFile(
      file,
      JSON.stringify({ ts: new Date().toISOString(), event, ...info }) + "\n",
      { mode: 0o600 },
    );
  } catch {}
}
async function readControl() {
  const c = await json(control, { phase: "available", session: null, revision: "initial" });
  check(
    ["available", "idle", "releasing", "running", "restoring", "failed"].includes(c.phase) &&
      typeof c.revision === "string" &&
      (c.phase === "available"
        ? c.session === null
        : typeof c.session === "string" && sessionPattern.test(c.session)),
    "invalid_state",
  );
  return c;
}
// flock 随最后一个持有相同 open file description 的进程退出而释放。JSON 只负责投影，不再用读删写抢锁。
async function locked(fn) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const fd = await open(join(dir, "control.lock"), "a", 0o600);
  try {
    const proc = spawn("/usr/bin/flock", ["-n", "3"], {
      stdio: ["ignore", "ignore", "ignore", fd.fd],
    });
    check((await once(proc, "exit"))[0] === 0, "busy");
    return await fn(await readControl());
  } finally {
    await fd.close();
  }
}
function requireOwner(c, sid) {
  check(typeof sid === "string" && sessionPattern.test(sid) && c.session === sid, "not_authorized");
}
async function change(cfg, action, sid, revision) {
  check(!suppliedSession && !process.env.CLAUDE_CODE_SESSION_ID, "manual_only");
  if (action === "retry") {
    const c = await readControl();
    requireOwner(c, sid);
    check(c.revision === revision && c.job && c.phase !== "idle", "stale");
    const g = fork(script, ["recover", sid, revision], {
      detached: true,
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    const [message] = await Promise.race([once(g, "message"), once(g, "exit").then(() => [null])]);
    if (g.connected) g.disconnect();
    g.unref();
    check(message?.ready, "busy");
    return;
  }
  await locked(async (c) => {
    check(revision === c.revision, "stale");
    if (action === "enable") {
      check(
        cfg.enabled === true &&
          c.phase === "available" &&
          typeof sid === "string" &&
          sessionPattern.test(sid),
        "not_available",
      );
      await atomic(control, { phase: "idle", session: sid, revision: randomUUID() });
    } else {
      check(action === "disable" && c.phase === "idle", "busy");
      requireOwner(c, sid);
      await atomic(control, { phase: "available", session: null, revision: randomUUID() });
    }
  });
}
async function cleanTickets() {
  const now = Date.now();
  for (const name of await readdir(dir)) {
    if (!/^job-[a-f0-9-]{36}\.json$/.test(name)) continue;
    const file = join(dir, name);
    const job = await json(file, null).catch(() => null);
    if (
      job &&
      ((job.stage === "issued" && now - job.created > 900000) ||
        (job.stage === "done" && now - job.finished > 86400000))
    )
      await rm(file, { force: true });
  }
}
function commandBody(command, cfg) {
  if (/^\s*gpu-run(?:\s|$)/.test(command)) return command.replace(/^\s*gpu-run\s*/, "");
  for (const rule of cfg.autoDetect) {
    if (rule?.prefix && command.startsWith(rule.prefix)) return command;
    if (rule?.regex && new RegExp(rule.regex).test(command)) return command;
  }
  return null;
}
async function hook(cfg) {
  let data = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) data += chunk;
  const input = JSON.parse(data);
  const sid = input.session_id ?? input.sessionId,
    tool = input.tool_use_id ?? input.toolCallId;
  if (mode === "session-start" || mode === "prompt") {
    if (cfg.enabled === true && sid && (await readControl()).session === sid)
      emit({
        hookSpecificOutput: {
          hookEventName: mode === "prompt" ? "UserPromptSubmit" : "SessionStart",
          additionalContext:
            "此会话独占本机 GPU 交接权限。显存密集作业用 gpu-run <前台命令或管道>，系统会停本地模型并在作业结束后恢复，转后台时自动等待。不要自行启停模型，不要使用尾随 & 或脱离进程。",
        },
      });
    return;
  }
  if ((input.tool_name ?? input.toolName) !== "Bash") return;
  const ti = input.tool_input ?? input.toolInput;
  const raw = ti?.command;
  if (typeof raw !== "string") return;
  if (mode === "post") {
    if (dry) return;
    // 仅匹配包装器、会话与工具三者，避免同一会话内其他 Bash 提前恢复。
    const id = raw.match(/ run ([0-9a-f-]{36}) '/)?.[1];
    if (
      !id ||
      sid !== suppliedSession ||
      !raw.startsWith(quote(process.execPath) + " " + quote(script) + " run ")
    )
      return;
    const path = ticketPath(id);
    const background =
      (input.tool_response ?? input.toolResponse)?.status === "backgrounded" ||
      (input.tool_response ?? input.toolResponse)?.backgroundTaskId != null;
    const deadline = Date.now() + 30000;
    for (;;) {
      const j = await json(path, null);
      if (!j || j.session !== sid || j.tool !== tool) return;
      if (j.stage === "issued" && (!background || Date.now() >= deadline)) {
        // 与 admission 共用锁，迟到的后台包装器不能在已经放行推理后停模型。
        try {
          await locked(async () => {
            if ((await json(path, null))?.stage === "issued") await rm(path, { force: true });
          });
          return;
        } catch (e) {
          if (e.message !== "busy") throw e;
        }
      }
      if (j.stage === "done" || (j.stage === "active" && !(await alive(j.guardian)))) {
        const ok = j.stage === "done" && j.recovered && j.exit != null;
        const text = ok
          ? "GPU 交接结束，作业退出码 " + (j.exit ?? "未启动") + "，模型已就绪。"
          : "GPU 交接未正常完成，请检查交接面板及模型服务。";
        emit({
          hookSpecificOutput: {
            hookEventName: input.hook_event_name ?? input.hookEventName ?? "PostToolUse",
            additionalContext: text,
          },
        });
        return;
      }
      await sleep(Math.min(1000, cfg.healthPollMs));
    }
  }
  const body = commandBody(raw, cfg);
  if (body === null) return;
  check(body.trim(), "missing_command");
  check(cfg.enabled === true, "disabled");
  check(typeof tool === "string" && tool.length && sid === suppliedSession, "invalid_context");
  const c = await readControl();
  requireOwner(c, sid);
  check(c.phase === "idle", "busy");
  const id = randomUUID();
  if (!dry) {
    // 避免清扫与到期边界上的票据 admission 交叉；同时拒绝已经进入恢复的会话。
    await locked(async (current) => {
      check(current.revision === c.revision && current.phase === "idle", "busy");
      await cleanTickets();
    });
    await atomic(ticketPath(id), {
      id,
      session: sid,
      tool,
      revision: c.revision,
      hash: digest(body),
      created: Date.now(),
      stage: "issued",
    });
  }
  const command = [quote(process.execPath), quote(script), "run", id, quote(body)].join(" ");
  emit({ hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { ...ti, command } } });
}
function send(data) {
  if (process.connected) process.send(data, () => {});
}
async function monitor(id) {
  // 管道仅传进程身份与退出码。父进程异常消失时，仍等已登记的实际作业退出。
  return new Promise((resolve) => {
    const disconnected = () => finish(null);
    const message = (m) => {
      if (m.id === id) finish(m);
    };
    function finish(value) {
      process.off("disconnect", disconnected);
      process.off("message", message);
      resolve(value);
    }
    if (!process.connected) return resolve(null);
    process.once("disconnect", disconnected);
    process.on("message", message);
    process.send({ ready: true }, (error) => {
      if (error) finish(null);
    });
  });
}
async function guardian(cfg, id, bodyHash, retry) {
  check(process.send, "missing_channel");
  // ZCode 取消 Bash 时也会向跨进程组的后代发送 TERM。立即结束作业通道，
  // 由持锁的 guardian 等待作业死亡并继续恢复，不能把恢复责任交还已取消的 Post。
  const interrupted = () => {
    if (process.connected) process.disconnect();
  };
  process.on("SIGTERM", interrupted);
  process.on("SIGINT", interrupted);
  await locked(async (c) => {
    const path = ticketPath(retry ? c.job : id);
    let j = await json(path);
    const me = await identity(process.pid);
    if (retry) {
      check(!suppliedSession && !process.env.CLAUDE_CODE_SESSION_ID, "manual_only");
      requireOwner(c, id);
      check(
        c.revision === bodyHash &&
          c.job === j.id &&
          j.session === id &&
          !(await alive(c.guardian)) &&
          !(await alive(c.child)),
        "busy",
      );
    } else {
      requireOwner(c, suppliedSession);
      check(
        cfg.enabled === true &&
          c.phase === "idle" &&
          j.session === c.session &&
          id === j.id &&
          j.stage === "issued" &&
          j.hash === bodyHash &&
          j.revision === c.revision &&
          Date.now() - j.created <= 900000,
        "invalid_ticket",
      );
    }
    j = { ...j, stage: "active", guardian: me };
    await atomic(path, j);
    const startedAt = c.startedAt ?? Date.now();
    const active = { session: c.session, revision: c.revision, startedAt, job: j.id, guardian: me };
    const phase = async (phase, extra = {}) => {
      await atomic(control, { ...active, phase, ...extra });
      await log(phase, { id: j.id });
    };
    let target = retry ? c.target : null,
      exit = j.exit ?? null,
      reason = null,
      recovered = false;
    try {
      if (retry) {
        await phase("restoring", { target });
        send({ ready: true });
      } else {
        await phase("releasing");
        const verified = await inspect(cfg);
        check(process.connected, "cancelled");
        // 先落盘恢复责任。即使 /stop 丢失响应或 GPU 探测失败，也必须恢复。
        await phase("releasing", { target: verified });
        target = verified;
        await releaseGpu(cfg, target);
        const child = await monitor(id);
        check(child?.pid, "cancelled");
        const ref = await identity(child.pid);
        check(ref, "cancelled");
        await phase("running", { target, child: ref });
        const result = await monitor(id);
        if (result) exit = result.exit;
        else {
          while (await alive(ref)) await sleep(Math.min(1000, cfg.healthPollMs));
          reason = "wrapper_lost";
        }
      }
    } catch (e) {
      reason = safeReason(e);
    }
    try {
      if (target) {
        await phase("restoring", { target }).catch(() => {});
        await restore(cfg, target, log);
      }
      recovered = true;
    } catch (e) {
      reason = safeReason(e);
    }
    if (recovered)
      await atomic(control, { phase: "idle", session: c.session, revision: randomUUID() });
    else await phase("failed", { target, reason });
    await atomic(path, { ...j, stage: "done", recovered, exit, reason, finished: Date.now() });
    await log("handoff_finished", { id: j.id, recovered, exit, reason });
    send({ done: true, recovered, exit, reason });
  });
}
async function run(id, body) {
  check(suppliedSession && typeof body === "string" && ticketPattern.test(id), "invalid_ticket");
  const g = fork(script, ["guardian", id, digest(body)], {
    detached: true,
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  let child,
    exit = 125,
    finished = false;
  const cancel = () => {
    child?.kill("SIGTERM");
    if (g.connected) g.disconnect();
    g.unref();
    process.exitCode = 143;
  };
  process.on("SIGTERM", cancel);
  process.on("SIGINT", cancel);
  g.on("message", (msg) => {
    if (msg.done) {
      finished = true;
      if (msg.reason) process.stderr.write("GPU handoff: " + msg.reason + "\n");
      if (msg.exit != null) exit = msg.exit;
      return;
    }
    if (!msg.ready) return;
    if (child) {
      child.stdio[3].end("go\n");
      return;
    }
    // 子 shell 在 fd 3 等待 guardian 记录 PID；exit / exec / set -e 均不能跳过外层恢复。
    child = spawn("/bin/bash", ["-c", "read -r <&3 || exit 125\nexec 3<&-\n" + body], {
      stdio: ["inherit", "inherit", "inherit", "pipe"],
    });
    child.stdio[3].on("error", () => {});
    child.on("error", () => {
      if (g.connected) g.disconnect();
    });
    child.on("exit", (code, signal) => {
      exit = code ?? (signal === "SIGINT" ? 130 : signal === "SIGKILL" ? 137 : 143);
      if (g.connected) g.send({ id, exit }, () => {});
    });
    if (g.connected) g.send({ id, pid: child.pid }, () => {});
  });
  await once(g, "exit");
  if (!finished) {
    child?.kill("SIGTERM");
    throw Error("handoff_refused_or_interrupted");
  }
  process.exitCode = exit;
}
async function main() {
  let cfg;
  try {
    cfg = await config();
  } catch (e) {
    // 缺失配置时只阻止明确交接命令，不能让本机所有普通工具停摆。
    if (mode !== "pre") throw e;
    cfg = { enabled: false, autoDetect: [] };
  }
  if (["session-start", "prompt", "pre", "post"].includes(mode)) return hook(cfg);
  if (mode === "run") return run(...args);
  if (mode === "guardian" || mode === "recover")
    return guardian(cfg, args[0], args[1], mode === "recover");
  if (mode === "control") return change(cfg, ...args);
  const c = await readControl();
  if (mode === "status") {
    const info = {
      enabled: cfg.enabled,
      phase: c.phase,
      session: c.session,
      startedAt: c.startedAt,
      reason: c.reason,
      guardianAlive: await alive(c.guardian),
    };
    try {
      await inspect(cfg);
      info.model = "ready";
    } catch (e) {
      info.model = safeReason(e);
    }
    emit(info);
    return;
  }
  if (mode === "release" || mode === "resume" || mode === "enable")
    return change(
      cfg,
      mode === "release" ? "disable" : mode === "enable" ? "enable" : "retry",
      mode === "enable" ? args[0] : c.session,
      c.revision,
    );
  throw Error("unsupported_action");
}
try {
  await main();
} catch (e) {
  const reason = safeReason(e);
  if (mode === "guardian" || mode === "recover") await log("guardian_error", { reason });
  process.stderr.write(
    "GPU handoff: " +
      reason +
      (reason === "not_authorized" ? "，请在唯一授权会话的 Composer 中启用 GPU 交接。" : "") +
      "\n",
  );
  process.exitCode = mode === "pre" ? 2 : 1;
} finally {
  if (process.connected) process.disconnect();
}
