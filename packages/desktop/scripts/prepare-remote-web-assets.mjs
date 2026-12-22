/**
 * LAN 远控手机页面资源：确保 packages/web/dist 与 web/src 同步新鲜。
 * dist 缺失或落后于 src 时执行一次 web 构建；新鲜时直接复用。
 * electron-builder 的 extraResources 直接从 packages/web/dist 拷贝（排除 .map）。
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { runCommand } from "../../../scripts/spawn-command.mjs";

const workspaceRoot = resolve(import.meta.dirname, "../../..");
const webDist = resolve(workspaceRoot, "packages/web/dist");
const webSrc = resolve(workspaceRoot, "packages/web/src");

function newestMtime(dir) {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) newest = Math.max(newest, newestMtime(full));
    else newest = Math.max(newest, statSync(full).mtimeMs);
  }
  return newest;
}

const indexHtml = resolve(webDist, "index.html");
const distMtime = existsSync(indexHtml) ? statSync(indexHtml).mtimeMs : 0;
const srcMtime = newestMtime(webSrc);
const fresh = distMtime > 0 && distMtime >= srcMtime && !process.argv.includes("--force");

if (fresh) {
  console.log("[prepare:remote-web-assets] packages/web/dist is fresh, reuse");
} else {
  console.log("[prepare:remote-web-assets] building @zcode/web ...");
  runCommand("pnpm", ["--dir", resolve(workspaceRoot, "packages/web"), "build"], {
    cwd: workspaceRoot,
    env: process.env,
  });
}
if (!existsSync(indexHtml)) {
  throw new Error("LAN remote web assets missing: packages/web/dist/index.html");
}
