// desktop `/mcp reload` 本地命令（composer 截获，与 TUI command-center 同语义）。
// 证据层 L3：首轮形成会话 → composer 输入 `/mcp reload` → submit 本地截获 →
// zcodeTaskService.reloadMcpServers（mcp/reload 协议方法）→ 成功后清空草稿，
// 文本不进入模型。机制单测见 bootstrap session-facade / adapters mcp-config-source。
import { clearAppData } from "#e2e/helpers/desktop-app";
import {
  assertVisibleV4UserMessagesNotContaining,
  clickV4Send,
  prepareV4ConversationE2E,
  sendV4Prompt,
  setV4ComposerText,
  waitForV4ComposerText,
  waitForV4Pane,
  waitForV4TimelineContaining,
} from "#e2e/helpers/v4-conversation";

describe("v4 本地命令：/mcp reload（composer 截获）", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("首轮完成 → /mcp reload → 草稿清空且文本不进入模型", async () => {
    await prepareV4ConversationE2E();

    // 首轮：形成可绑定的会话（本地命令需要活跃会话）。
    await sendV4Prompt("E2E_V4_MCP_RELOAD_SEED 只回复 V4_MCP_RELOAD_SEED_OK");
    await waitForV4TimelineContaining("V4_MCP_RELOAD_SEED_OK", 45000);
    await waitForV4Pane(
      (s) => !s.canStop && s.sessionId !== "draft" && s.sessionId !== null,
      "首轮没有回到空闲态",
      45000,
    );

    // composer 输入 /mcp reload 并发送（本地截获，不走 sendText）。
    await setV4ComposerText("/mcp reload");
    await clickV4Send();

    // 截获成功后草稿清空；失败时文本保留（toast 提示），用例据此区分。
    await waitForV4ComposerText("", "本地命令没有清空草稿", 15000);
    await assertVisibleV4UserMessagesNotContaining("/mcp reload");
  });
});
