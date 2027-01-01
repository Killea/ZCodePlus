// GPU01/02 浏览器验收。页面夹具挂载真实面板，带 A/B 切换与阶段控制，使用隔离 Host。
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { build } from "esbuild";
import { createServer } from "vite";
import tailwind from "@tailwindcss/vite";
import { resolve } from "node:path";
const vite = await createServer({
  configFile: false,
  plugins: [tailwind()],
  server: { middlewareMode: true, hmr: false },
  optimizeDeps: { noDiscovery: true },
});
const css = await vite.transformRequest("/packages/ui/src/styles.css?direct");
const bundle = await build({
  entryPoints: ["scripts/gpu-handoff/panel.fixture.tsx"],
  alias: { "@": resolve("packages/ui/src") },
  platform: "browser",
  bundle: true,
  write: false,
  jsx: "automatic",
  define: { "import.meta.env": "{}", "process.env.NODE_ENV": '"production"' },
});
await vite.close();
const browser = await chromium.launch({
  executablePath: process.env.CHROME_BIN || "/usr/bin/google-chrome",
});
try {
  const page = await browser.newPage();
  page.on("pageerror", (e) => console.error(e.message));
  await page.setContent('<html class="theme-zai-light"><body><div id="root"></div></body></html>');
  await page.addStyleTag({ content: css.code });
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const panel = page.getByTestId("gpu-handoff");
  const phase = async (name) =>
    panel.locator('xpath=self::*[@data-phase="' + name + '"]').waitFor({ timeout: 5000 });
  await phase("available");
  await panel.getByRole("button").click();
  await phase("idle");
  await page.locator("#switch").click();
  await phase("other");
  // 夹具没有目录 owner，面板把持有者视为已删除：显示提示并提供解除（GPU01b）。
  await panel.getByTestId("gpu-handoff-owner-gone").waitFor({ timeout: 5000 });
  assert.equal(await panel.getByRole("button").count(), 1);
  await panel.getByTestId("gpu-handoff-release-orphan").click();
  await phase("available");
  {
    const writes = await page.evaluate(() => window.__gpuWrites);
    const last = writes[writes.length - 1];
    assert.equal(last.action, "release-orphan");
    assert.equal(last.sessionId, "B");
    assert.equal(last.ownerSessionId, "A");
  }
  // B 现在可以启用，证明解除生效。
  await panel.getByRole("button").click();
  await phase("idle");
  await page.locator("#switch").click();
  await phase("other");
  await page.locator("#switch").click();
  await phase("idle");
  // 手机只读形态：idle 面板仍显示但没有操作按钮。
  await page.locator("#mobile").click();
  assert.equal(await panel.getByRole("button").count(), 0);
  await page.locator("#mobile").click();
  await phase("idle");
  for (const [width, theme] of [
    [820, "light"],
    [340, "dark"],
  ]) {
    await page.setViewportSize({ width, height: 500 });
    await page.evaluate(
      (t) =>
        (document.documentElement.className = "theme-zai-" + t + (t === "dark" ? " dark" : "")),
      theme,
    );
    for (const name of ["releasing", "running", "restoring", "failed"]) {
      await page.selectOption("#stage", name);
      await phase(name);
      assert.equal(await panel.getByRole("button").count(), name === "failed" ? 1 : 0);
      assert.ok(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth));
      if (name === "running" && process.env.GPU_SCREENSHOT_DIR)
        await panel.screenshot({ path: process.env.GPU_SCREENSHOT_DIR + "/" + theme + ".png" });
    }
  }
  await page.locator("#mobile").click();
  assert.equal(await panel.getByRole("button").count(), 0);
  await page.locator("#mobile").click();
  await page.selectOption("#stage", "idle");
  await phase("idle");
  await panel.getByRole("button").click();
  await phase("available");
  await page.locator("#switch").click();
  await panel.getByRole("button").click();
  await phase("idle");
  // GPU03：持有者 A 交接进行中时，会话 B 显示与持有者一致的橙色等待状态
  // （docs/chat/gpu-handoff.md「卸载期间其他会话保活」）。
  await page.selectOption("#stage", "running");
  await page.locator("#switch").click();
  await phase("other");
  await panel.getByText("GPU 交接进行中").waitFor({ timeout: 5000 });
  await panel.getByText("模型恢复后自动继续，无需操作。").waitFor({ timeout: 5000 });
  assert.ok(
    await panel.evaluate((el) => el.className.includes("bg-warning-surface")),
    "bystander waiting panel should use the warning tone",
  );
  assert.ok(
    (await panel.locator(".tabular-nums").count()) > 0,
    "bystander waiting panel should show the elapsed timer",
  );
  console.log("GPU01/02/03 browser passed");
} finally {
  await browser.close();
}
