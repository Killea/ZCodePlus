#!/usr/bin/env node
// 安装到当前 Linux 用户，保留无关 hooks 与配置。禁止从 Agent 的 Bash 自行授予权限。
import { homedir } from "node:os";
import { join } from "node:path";
import {
  readFile,
  mkdir,
  mkdtemp,
  chmod,
  writeFile,
  rename,
  access,
  open,
  copyFile,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
if (
  process.platform !== "linux" ||
  process.env.ZCODE_SESSION_ID ||
  process.env.CLAUDE_CODE_SESSION_ID
)
  throw Error("Run from a local Linux terminal");
process.umask(0o077);
const home = homedir();
const configDir = join(home, ".config/zcode-gpu-handoff");
const state = join(configDir, "state");
const dir = join(home, ".local/share/zcode-gpu-handoff");
const bin = join(home, ".local/bin");
const cli = join(home, ".zcode/cli/config.json");
const cfg = join(configDir, "config.json");
const entry = join(dir, "gpu-handoff.mjs");
const wrapper = join(bin, "gpu-handoff");
const node = process.execPath;
const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
const exists = async (path) =>
  access(path).then(
    () => true,
    (e) => {
      if (e.code !== "ENOENT") throw e;
      return false;
    },
  );
async function atomic(path, content, mode = 0o600) {
  const tmp = path + "." + randomUUID();
  await writeFile(tmp, content, { flag: "wx", mode });
  await rename(tmp, path);
}
for (const path of [configDir, state, join(configDir, "log"), dir, bin, join(home, ".zcode/cli")])
  await mkdir(path, { recursive: true, mode: 0o700 });
const fd = await open(join(state, "control.lock"), "a", 0o600);
try {
  const child = spawn("/usr/bin/flock", ["-n", "3"], {
    stdio: ["ignore", "ignore", "ignore", fd.fd],
  });
  if ((await once(child, "exit"))[0] !== 0 || (await exists(join(state, "handoff.json"))))
    throw Error("Handoff active or previous owner unresolved");
  if (
    (await exists(join(state, "control.json"))) &&
    !["available", "idle"].includes(
      JSON.parse(await readFile(join(state, "control.json"), "utf8")).phase,
    )
  )
    throw Error("Resolve pending recovery first");
  const read = async (path) =>
    (await exists(path)) ? JSON.parse(await readFile(path, "utf8")) : {};
  const settings = await read(cli);
  const config = await read(cfg);
  const original = JSON.stringify(settings);
  const backup = await mkdtemp(join(home, ".local/share/gpu-handoff-backup."));
  for (const [path, name] of [
    [cli, "cli-config.json"],
    [cfg, "config.json"],
    [wrapper, "gpu-handoff"],
    [entry, "gpu-handoff.mjs"],
    [join(dir, "model.mjs"), "model.mjs"],
    [join(configDir, "SPEC.md"), "SPEC.md"],
  ]) {
    if (await exists(path)) {
      await copyFile(path, join(backup, name));
      await chmod(join(backup, name), 0o600);
    }
  }
  console.log("Private backup", backup);
  const hooks = (settings.hooks ??= { enabled: true, events: {} });
  if (hooks.enabled !== true) throw Error("Global Hooks disabled");
  const events = (hooks.events ??= {});
  for (const [event, mode, timeoutMs] of [
    ["SessionStart", "session-start", 10000],
    ["UserPromptSubmit", "prompt", 10000],
    ["PreToolUse", "pre", 90000],
    ["PostToolUse", "post", 2073600000],
    ["PostToolUseFailure", "post", 2073600000],
  ]) {
    const groups = (events[event] ??= []);
    const current = groups
      .flatMap((g) => g.hooks)
      .find((h) => h.type === "process" && h.args?.[0] === entry && h.args?.[1] === mode);
    if (current) Object.assign(current, { command: node, timeoutMs });
    else
      groups.push({
        ...(mode === "pre" || mode === "post" ? { matcher: "Bash" } : {}),
        hooks: [{ type: "process", command: node, args: [entry, mode], enabled: true, timeoutMs }],
      });
  }
  config.version = 2;
  config.enabled ??= true;
  for (const obsolete of [
    "lockWaitMs",
    "lockPollMs",
    "ownerFreshnessMs",
    "guardian",
    "reloadLivenessPollMs",
    "reloadStuckGraceMs",
  ])
    delete config[obsolete];
  for (const path of [configDir, state, dir, join(configDir, "log")]) await chmod(path, 0o700);
  const log = join(configDir, "log/handoff.log");
  if (await exists(log)) await chmod(log, 0o600);
  for (const name of ["model.mjs", "gpu-handoff.mjs"])
    await atomic(join(dir, name), await readFile(new URL(name, import.meta.url)), 0o700);
  await atomic(wrapper, "#!/bin/sh\nexec " + quote(node) + " " + quote(entry) + ' "$@"\n', 0o700);
  await atomic(
    join(configDir, "SPEC.md"),
    await readFile(new URL("../../docs/chat/gpu-handoff.md", import.meta.url)),
  );
  await atomic(cfg, JSON.stringify(config, null, 2) + "\n");
  if (original !== JSON.stringify(await read(cli)))
    throw Error("CLI config changed during installation");
  await atomic(cli, JSON.stringify(settings, null, 2) + "\n");
  const legacy = join(state, "respawn.json");
  if (await exists(legacy)) {
    await chmod(legacy, 0o600);
    await rename(legacy, join(backup, "legacy-respawn.json"));
  }
  console.log("Installed. No session was granted automatically.");
} finally {
  await fd.close();
}
