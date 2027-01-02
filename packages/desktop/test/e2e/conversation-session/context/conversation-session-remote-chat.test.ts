import { clearAppData } from "#e2e/helpers/desktop-app";
import { ensureToolCrossProductFullAccessMode } from "#e2e/helpers/conversation-session-tool-cross-product";
import { sel } from "#e2e/helpers/selectors";
import {
  TID_CHAT_CONTEXT_USAGE_REMOTE_CHAT,
  TID_CHAT_CONTEXT_USAGE_REMOTE_CHAT_TOKEN,
  TID_CHAT_CONTEXT_USAGE_TRIGGER,
} from "@zcode/shared/test-ids";
import {
  E2E_REPLY_TOKEN,
  prepareV4ConversationE2E,
  sendV4Prompt,
  startNewV4Draft,
  waitForV4ComposerText,
  waitForV4ConversationState,
} from "#e2e/helpers/v4-conversation";

// 「远程链接对话」E2E（docs/conversation-product-protocol.md 同名节 RC01）：开关默认关闭，
// 经 ChatContextUsage 面板开启后投影 enabled=true、token 展示；关闭后复位。HTTP 语义由
// remote-chat-http.node.test.ts 与 bootstrap 命令测试覆盖。
describe("会话区 Remote Chat E2E", () => {
  before(async () => {
    await prepareV4ConversationE2E();
    await ensureToolCrossProductFullAccessMode();
    await waitForV4ConversationState(
      (snapshot) => !snapshot.modelSwitchPending,
      "remote chat case 切换完全访问模式后没有结束 pending",
      30000,
    );
  });

  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("RC01: 开关默认关闭，开启后投影 enabled 且展示 token，关闭后复位", async function () {
    this.timeout(180000);
    await startNewV4Draft();
    // 先建一轮历史，让上下文用量面板与模型就绪（同 compact-pause 的种子轮次）。
    await sendV4Prompt(`remote chat switch warmup ${E2E_REPLY_TOKEN}`);
    await waitForV4ComposerText("", "remote chat warmup 发送后输入框没有清空", 90000);
    await waitForV4ConversationState(
      (snapshot) => snapshot.state === "idle" && snapshot.queueCount === 0,
      "remote chat warmup 轮次没有结束",
      90000,
    );

    const sw = await openContextPanelAndSwitch();
    await browser.waitUntil(async () => (await sw.getAttribute("aria-checked")) === "false", {
      timeout: 10000,
      timeoutMsg: "远程链接对话开关默认应为关闭",
    });
    await sw.click();
    await browser.waitUntil(async () => (await sw.getAttribute("aria-checked")) === "true", {
      timeout: 10000,
      timeoutMsg: "远程链接对话开关开启后投影事实应为 aria-checked=true",
    });
    const token = $(sel(TID_CHAT_CONTEXT_USAGE_REMOTE_CHAT_TOKEN));
    await token.waitForDisplayed({ timeout: 10000 });
    expect(await token.getText()).toMatch(/^[0-9a-f]{64}$/);
    await sw.click();
    await browser.waitUntil(async () => (await sw.getAttribute("aria-checked")) === "false", {
      timeout: 10000,
      timeoutMsg: "远程链接对话开关关闭后投影事实应为 aria-checked=false",
    });
  });
});

/** 打开上下文用量面板（hover 触发器）并等待远程链接对话开关可见。 */
async function openContextPanelAndSwitch() {
  await $(sel(TID_CHAT_CONTEXT_USAGE_TRIGGER)).moveTo();
  const sw = $(sel(TID_CHAT_CONTEXT_USAGE_REMOTE_CHAT));
  await sw.waitForDisplayed({ timeout: 10000 });
  return sw;
}
