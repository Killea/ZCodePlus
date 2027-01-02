import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { matchEngine } from "./model.mjs";
const entry = fileURLToPath(new URL("gpu-handoff.mjs", import.meta.url));
// 引擎签名：三引擎正例，端口/id/密钥/路径形态任一不符即落回 GUI。
test("matchEngine recognizes ninfer-serve, basalt and llama-server signatures", () => {
  assert.equal(
    matchEngine(
      "/home/hank/Documents/ninfer/build/apps/ninfer-serve",
      [
        "/home/hank/Documents/ninfer/build/apps/ninfer-serve",
        "/home/hank/Documents/ninfer/data/qwen4_35b_a3b_heretic_v2_a16.ninfer",
        "--host",
        "0.0.0.0",
        "--port",
        "8080",
        "--model-id",
        "qwen4-35b-a3b",
      ],
      8080,
      "qwen4-35b-a3b",
    ),
    "ninfer-serve",
  );
  assert.equal(
    matchEngine(
      "/home/hank/Documents/basalt/basalt-v0.12.0-linux-x64/.venv/bin/python",
      [
        "/home/hank/Documents/basalt/basalt-v0.12.0-linux-x64/.venv/bin/python",
        "-m",
        "serve.server",
        "--engine-bin",
        "/home/hank/Documents/basalt/basalt-v0.12.0-linux-x64/bin/basalt",
        "--model",
        "/home/hank/Documents/basalt/models/Muse-Glimmer-1.5-30B-Unbound-NVFP4.basalt",
        "--host",
        "127.0.0.1",
        "--port",
        "8080",
        "--alias",
        "muse-glimmer-1.5",
        "--kv",
        "int8",
      ],
      8080,
      "muse-glimmer-1.5",
    ),
    "basalt",
  );
  // venv 软链：/proc/exe 解析为真实解释器，与 argv[0] 不同，仍按 argv[0] 命中。
  assert.equal(
    matchEngine(
      "/home/hank/.local/share/uv/python/cpython-3.12.13-linux-x86_64-gnu/bin/python3.12",
      [
        "/home/hank/Documents/basalt/basalt-v0.12.0-linux-x64/.venv/bin/python",
        "-m",
        "serve.server",
        "--port",
        "8080",
        "--alias",
        "muse-glimmer-1.5",
      ],
      8080,
      "muse-glimmer-1.5",
    ),
    "basalt",
  );
  assert.equal(
    matchEngine(
      "/home/hank/llama.cpp-muse15/build-muse15-cuda13/bin/llama-server",
      [
        "/home/hank/llama.cpp-muse15/build-muse15-cuda13/bin/llama-server",
        "-m",
        "/home/hank/data/model/Huihui-Qwen3.8-27B-abliterated-Q6_K_L.gguf",
        "--port",
        "8080",
        "--alias",
        "qwen3.8-27b",
      ],
      8080,
      "qwen3.8-27b",
    ),
    "llama-server",
  );
});
test("matchEngine rejects port/id/secret/path mismatches and unknown engines", () => {
  const ninfer = "/opt/ninfer-serve";
  const base = [ninfer, "/m.ninfer", "--port", "8080", "--model-id", "m1"];
  assert.equal(matchEngine(ninfer, base, 8081, "m1"), null);
  assert.equal(matchEngine(ninfer, base, 8080, "other"), null);
  assert.equal(matchEngine(ninfer, [...base, "--api-key", "secret"], 8080, "m1"), null);
  assert.equal(matchEngine(ninfer, [...base, "--api-key=secret"], 8080, "m1"), null);
  assert.equal(matchEngine("ninfer-serve", ["ninfer-serve", ...base.slice(1)], 8080, "m1"), null);
  assert.equal(matchEngine(ninfer, ["/opt/other", ...base.slice(1)], 8080, "m1"), null);
  assert.equal(matchEngine(ninfer, ["ninfer-serve", ...base.slice(1)], 8080, "m1"), null);
  assert.equal(matchEngine(ninfer, [ninfer, "/m.ninfer", "--port=8080", "--model-id", "m1"], 8080, "m1"), null);
  assert.equal(matchEngine(ninfer, [ninfer, "/m.ninfer", "--port", "8080"], 8080, "m1"), null);
  // python 但不是 serve.server；未知 exe；basalt 缺 --alias。
  assert.equal(
    matchEngine("/usr/bin/python3", ["/usr/bin/python3", "-m", "http.server", "--port", "8080"], 8080, "x"),
    null,
  );
  assert.equal(matchEngine("/usr/bin/node", ["/usr/bin/node", "server.js", "--port", "8080"], 8080, "x"), null);
  assert.equal(
    matchEngine(
      "/venv/bin/python3.11",
      ["/venv/bin/python3.11", "-m", "serve.server", "--port", "8080"],
      8080,
      "x",
    ),
    null,
  );
});
const run = (env, file, args, input = "") => {
  const child = spawn(file, args, { env, cwd: env.HOME, stdio: "pipe" });
  let out = "",
    err = "";
  child.stdout.on("data", (b) => (out += b));
  child.stderr.on("data", (b) => (err += b));
  child.stdin.end(input);
  const done = new Promise((resolve) => child.on("close", (code) => resolve({ code, out, err })));
  return { child, done };
};
async function setup(t) {
  const home = await mkdtemp(join(tmpdir(), "handoff-"));
  const base = join(home, ".config/zcode-gpu-handoff"),
    state = join(base, "state/control.json");
  await mkdir(base, { recursive: true });
  const env = { HOME: home, PATH: home + ":/usr/bin:/bin" };
  const sim = { running: true, actions: [] };
  const server = createServer((req, res) => {
    const url = req.url;
    if (req.method === "POST") {
      sim.actions.push(url);
      sim.running = url === "/start" && !sim.failStart;
    }
    const data = {
      "/": { service: "llama-server-gui" },
      "/status": sim.bad
        ? { error: "bad" }
        : {
            running: sim.running,
            pid: sim.running ? process.pid : null,
            model: "fixture",
            port: server.address().port,
          },
      "/start": { started: sim.running },
      "/stop": { stopped: true },
      "/health": { status: sim.running ? "ok" : "unavailable" },
      "/v1/models": { data: [{ id: sim.model ?? "fixture" }] },
    };
    res.writeHead(
      (sim.bad && url === "/status") || (!sim.running && url === "/health") ? 503 : 200,
    );
    res.end(JSON.stringify(data[url]));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await rm(home, { recursive: true, force: true });
  });
  const port = server.address().port;
  await writeFile(
    join(base, "config.json"),
    JSON.stringify({
      enabled: true,
      version: 2,
      llamazeApiPort: port,
      llamazeApiPortRange: 1,
      healthUrl: "http://127.0.0.1:" + port + "/health",
      healthPollMs: 30,
      vramWaitMs: 140,
      postBudgetMs: 300,
      guardianCeilingMs: 700,
      reloadRetryBackoffMs: 40,
      hostRamMinAvailableMiB: 0,
      respawnFallback: false,
    }),
  );
  const gpu = (body) =>
    writeFile(join(home, "nvidia-smi"), "#!/bin/sh\n" + body + "\n", { mode: 0o700 });
  await gpu("echo 32");
  const cli = (...args) => run(env, process.execPath, [entry, ...args]).done;
  const hook = (mode, sid, command, tool = "tool1", extra = {}) =>
    run(
      { ...env, ZCODE_SESSION_ID: sid },
      process.execPath,
      [entry, mode],
      JSON.stringify({
        session_id: sid,
        tool_use_id: tool,
        tool_name: "Bash",
        tool_input: { command },
        ...extra,
      }),
    ).done;
  const read = async () => JSON.parse(await readFile(state, "utf8"));
  const pre = async (body, sid = "A") => {
    const r = await hook("pre", sid, "gpu-run " + body);
    assert.equal(r.code, 0, r.err);
    return JSON.parse(r.out).hookSpecificOutput.updatedInput.command;
  };
  const job = (cmd, sid = "A") =>
    run({ ...env, ZCODE_SESSION_ID: sid }, "/bin/bash", ["-c", "exec " + cmd]);
  const phase = async (want) => {
    for (let n = 0; n < 150; n++) {
      if ((await read()).phase === want) return;
      await delay(40);
    }
    assert.fail("timeout waiting for " + want + " " + JSON.stringify(await read()));
  };
  return { cli, read, hook, pre, job, sim, phase, gpu, state, env };
}
test("only one persistent owner, compare and swap, no model work before permission", async (t) => {
  const { cli, hook, pre, read, job, sim } = await setup(t);
  assert.equal((await hook("pre", "A", "gpu-run false")).code, 2);
  const race = await Promise.all(["A", "B"].map((s) => cli("control", "enable", s, "initial")));
  assert.equal(race.filter((r) => r.code === 0).length, 1);
  const { session, revision } = await read();
  const other = session === "A" ? "B" : "A";
  assert.equal((await hook("pre", other, "gpu-run false")).code, 2);
  assert.equal((await hook("pre", other, "gpu-runner")).out, "");
  const cmd = await pre("exit 42", session);
  assert.deepEqual(sim.actions, []);
  assert.notEqual((await cli("control", "disable", other, revision)).code, 0);
  assert.equal((await cli("control", "disable", session, revision)).code, 0);
  assert.notEqual((await job(cmd, session).done).code, 0);
  assert.deepEqual(sim.actions, []);
});
// 桌面 release-orphan 以持有者名义调 control disable（docs/chat/gpu-handoff.md「定位持有者」）。
// 助手代码未改：持有者 ID 与版本必须同时正确，忙时仍拒绝，证明 owner 校验没有被绕过。
test("owner-named disable from another session still honors owner, revision and busy", async (t) => {
  const { cli, pre, job, read, phase, sim } = await setup(t);
  assert.equal((await cli("control", "enable", "A", "initial")).code, 0);
  const { revision } = await read();
  assert.notEqual((await cli("control", "disable", "B", revision)).code, 0);
  assert.notEqual((await cli("control", "disable", "A", "initial")).code, 0);
  assert.equal((await read()).session, "A");
  const cmd = await pre("sleep 1; exit 0");
  const j = job(cmd);
  await phase("running");
  assert.notEqual((await cli("control", "disable", "A", revision)).code, 0);
  assert.equal((await j.done).code, 0);
  await phase("idle");
  // 作业结束后助手轮换版本，须用最新版本解除，与桌面轮询拿到最新快照后再解除一致。
  const current = (await read()).revision;
  assert.notEqual(current, revision);
  assert.notEqual((await cli("control", "disable", "A", revision)).code, 0);
  assert.equal((await cli("control", "disable", "A", current)).code, 0);
  // 解除后助手轮换版本，旧版本随之失效。
  const after = await read();
  assert.equal(after.phase, "available");
  assert.equal(after.session, null);
  assert.notEqual(after.revision, current);
  assert.deepEqual(sim.actions, ["/stop", "/start"]);
});
test("background barrier, unrelated post, command exits, ticket replay", async (t) => {
  const { cli, pre, hook, job, read, phase, sim } = await setup(t);
  await cli("control", "enable", "A", "initial");
  const cmd = await pre("sleep 1; exit 42");
  const bg = { tool_response: { status: "backgrounded" } };
  const j = job(cmd);
  let settled = false;
  const post = hook("post", "A", cmd, "tool1", bg).then((r) => {
    settled = true;
    return r;
  });
  await phase("running");
  assert.equal((await hook("post", "A", "pwd", "other")).out, "");
  assert.equal((await hook("post", "B", cmd, "tool1", bg)).out, "");
  assert.notEqual((await cli("release")).code, 0);
  assert.equal(settled, false);
  assert.deepEqual(sim.actions, ["/stop"]);
  assert.equal((await j.done).code, 42);
  assert.match((await post).out, /42/);
  assert.notEqual((await job(cmd).done).code, 0);
  assert.equal((await read()).session, "A");
  assert.deepEqual(sim.actions, ["/stop", "/start"]);
  for (const [body, code] of [
    ["set -e; false", 1],
    ["exec /bin/true", 0],
    ["printf '%s' ok | grep ok", 0],
  ]) {
    assert.equal((await job(await pre(body)).done).code, code);
    assert.equal((await read()).phase, "idle");
  }
});
test("unknown status and failed or busy GPU block work, restore after stop", async (t) => {
  const { cli, gpu, job, pre, sim, read } = await setup(t);
  await cli("control", "enable", "A", "initial");
  sim.bad = true;
  assert.notEqual((await job(await pre("echo forbidden")).done).code, 0);
  assert.deepEqual(sim.actions, []);
  sim.bad = false;
  for (const body of ["exit 1", "echo 8000"]) {
    await gpu(body);
    const r = await job(await pre("echo forbidden")).done;
    assert.notEqual(r.code, 0);
    assert.equal(r.out, "");
    assert.equal(sim.running, true);
    assert.equal((await read()).phase, "idle");
  }
  assert.deepEqual(sim.actions, ["/stop", "/start", "/stop", "/start"]);
});
test("detached recovery after wrapper loss waits for surviving child", async (t) => {
  const { cli, pre, job, phase, sim } = await setup(t);
  await cli("control", "enable", "A", "initial");
  const j = job(await pre("sleep 1"));
  await phase("running");
  await delay(100);
  j.child.kill("SIGKILL");
  await delay(150);
  assert.equal(sim.running, false);
  await phase("idle");
  assert.equal(sim.running, true);
});
test("failed restoration keeps ownership and only owner may retry", async (t) => {
  const { cli, pre, job, phase, sim, read } = await setup(t);
  await cli("control", "enable", "A", "initial");
  sim.failStart = true;
  await job(await pre("true")).done;
  await phase("failed");
  const { revision } = await read();
  assert.notEqual((await cli("control", "retry", "B", revision)).code, 0);
  assert.notEqual((await cli("release")).code, 0);
  sim.failStart = false;
  assert.equal((await cli("control", "retry", "A", revision)).code, 0);
  await phase("idle");
  assert.equal(sim.running, true);
});

test(
  "ZCode HookRunner + NodeExecutionAdapter: timeout to background holds Post until restoration",
  { skip: !process.env.GPU_CLI_TEST },
  async (t) => {
    const { createConfiguredHookRunner } =
      await import("../../apps/zcode-cli/packages/core/dist/index.js");
    const { createNodeExecutionAdapter } =
      await import("../../apps/zcode-cli/packages/adapters/dist/index.js");
    const { cli, env, sim, read } = await setup(t);
    await cli("control", "enable", "A", "initial");
    const executionPort = createNodeExecutionAdapter({
      processEnv: { ...env, SHELL: "/bin/bash" },
      outputRootDir: join(env.HOME, "output"),
    });
    const event = (mode, timeoutMs) => [
      {
        matcher: "Bash",
        hooks: [
          {
            type: "process",
            enabled: true,
            command: process.execPath,
            args: [entry, mode],
            timeoutMs,
          },
        ],
      },
    ];
    const runner = createConfiguredHookRunner({
      executionPort,
      getWorkingDirectory: () => env.HOME,
      config: {
        enabled: true,
        timeoutMs: 60000,
        maxOutputBytes: 65536,
        events: { PreToolUse: event("pre", 90000), PostToolUse: event("post", 2073600000) },
      },
    });
    const base = {
      sessionId: "A",
      toolCallId: "t",
      toolName: "Bash",
      cwd: env.HOME,
      traceId: "trace",
      mode: "yolo",
      turnId: "turn",
      timestamp: new Date().toISOString(),
    };
    const pre = await runner.run(
      { ...base, hookEventName: "PreToolUse", toolInput: { command: "gpu-run sleep 1; exit 42" } },
      { matchValue: "Bash" },
    );
    assert.ok(pre.updatedInput, JSON.stringify(pre));
    const outcome = await executionPort.runBashWithBackgroundLifecycle(
      {
        command: { mode: "shell", command: pre.updatedInput.command, shellProfile: "posix-bash" },
        trace: { sessionId: "A", traceId: "trace" },
        cwd: env.HOME,
        env: { set: { ZCODE_SESSION_ID: "A" } },
        timeoutMs: 60,
      },
      { mode: "auto_on_timeout" },
    );
    assert.equal(outcome.kind, "backgrounded");
    const post = await runner.run(
      {
        ...base,
        hookEventName: "PostToolUse",
        toolInput: pre.updatedInput,
        toolResponse: { status: "backgrounded", backgroundTaskId: outcome.task.taskId },
      },
      { matchValue: "Bash" },
    );
    assert.match(post.additionalContexts.join(" "), /42/);
    assert.equal((await read()).phase, "idle");
    assert.deepEqual(sim.actions, ["/stop", "/start"]);
    await executionPort.close?.();
  },
);

test(
  "ZCode cancels Bash process tree while GPU job runs; guardian still restores",
  { skip: !process.env.GPU_CLI_TEST },
  async (t) => {
    const { createNodeExecutionAdapter } =
      await import("../../apps/zcode-cli/packages/adapters/dist/index.js");
    const { cli, env, sim, pre, phase } = await setup(t);
    await cli("control", "enable", "A", "initial");
    const executionPort = createNodeExecutionAdapter({
      processEnv: { ...env, SHELL: "/bin/bash" },
      outputRootDir: join(env.HOME, "output"),
    });
    const controller = new AbortController();
    const command = await pre("sleep 30");
    const result = executionPort.run(
      {
        command: { mode: "shell", command, shellProfile: "posix-bash" },
        trace: { sessionId: "A", traceId: "trace" },
        cwd: env.HOME,
        env: { set: { ZCODE_SESSION_ID: "A" } },
        timeoutMs: 12000,
      },
      { signal: controller.signal },
    );
    await phase("running");
    controller.abort();
    await result;
    await phase("idle");
    assert.deepEqual(sim.actions, ["/stop", "/start"]);
    await executionPort.close?.();
  },
);

test("session forgery, command mutation, manual resume and old pause paths are rejected", async (t) => {
  const { cli, hook, pre, job, sim, env, state } = await setup(t);
  await cli("enable", "A");
  assert.equal((await hook("pre", "B", "gpu-run true", "tool", { session_id: "A" })).code, 2);
  const command = await pre("echo permitted");
  assert.notEqual((await job(command, "B").done).code, 0);
  assert.notEqual((await job(command.replace("permitted", "changed")).done).code, 0);
  assert.notEqual(
    (await run({ ...env, ZCODE_SESSION_ID: "B" }, process.execPath, [entry, "release"]).done).code,
    0,
  );
  assert.notEqual((await cli("pause")).code, 0);
  assert.notEqual((await cli("resume")).code, 0);
  await writeFile(state, "{");
  assert.equal((await hook("pre", "A", "gpu-run true")).code, 2);
  assert.deepEqual(sim.actions, []);
});
test("model mismatch keeps failed state until identity is confirmed", async (t) => {
  const { cli, pre, job, sim, phase } = await setup(t);
  await cli("enable", "A");
  const j = job(await pre("sleep 0.3"));
  await phase("running");
  sim.model = "different";
  await j.done;
  await phase("failed");
  sim.model = "fixture";
  assert.equal((await cli("resume")).code, 0);
  await phase("idle");
  assert.deepEqual(sim.actions, ["/stop", "/start"]);
});
