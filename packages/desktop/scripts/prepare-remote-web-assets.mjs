/**
 * LAN 远控手机页面资源：确保 packages/web/dist 存在。
 * dist 缺失时执行一次 web 构建；已存在时直接复用（dev 迭代由开发者自行重建 web）。
 * electron-builder 的 extraResources 直接从 packages/web/dist 拷贝（排除 .map）。
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { runCommand } from "../../scripts/spawn-command.mjs";

const workspaceRoot = resolve(import.meta.dirname, "../..");
const webDist = resolve(workspaceRoot, "packages/web/dist");

if (existsSync(resolve(webDist, "index.html")) && !process.argv.includes("--force")) {
  console.log("[prepare:remote-web-assets] packages/web/dist already exists, reuse");
} else {
  console.log("[prepare:remote-web-assets] building @zcode/web ...");
  runCommand("pnpm", ["--dir", resolve(workspaceRoot, "packages/web"), "build"], {
    cwd: workspaceRoot,
    env: process.env,
  });
}
if (!existsSync(resolve(webDist, "index.html"))) {
  throw new Error("LAN remote web assets missing: packages/web/dist/index.html");
}
