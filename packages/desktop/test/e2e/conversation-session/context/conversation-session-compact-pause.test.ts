import { clearAppData } from "#e2e/helpers/desktop-app";
import { countUpstreamRequestsContainingAll } from "#e2e/helpers/conversation-session-network";
import { waitForCompactMarkerStatuses } from "#e2e/helpers/conversation-session-compact";
import { ensureToolCrossProductFullAccessMode } from "#e2e/helpers/conversation-session-tool-cross-product";
import { sel } from "#e2e/helpers/selectors";
import {
  TID_CHAT_CONTEXT_USAGE_COMPACT_PAUSE,
  TID_CHAT_CONTEXT_USAGE_TRIGGER,
  TID_COMPACT_PAUSE_BANNER,
  TID_COMPACT_PAUSE_RESUME,
} from "@zcode/shared/test-ids";
import {
  E2E_REPLY_TOKEN,
  getV4Messages,
  prepareV4ConversationE2E,
  sendV4Prompt,
  startNewV4Draft,
  waitForV4ComposerText,
  waitForV4ConversationState,
  waitForV4Pane,
  waitForV4UserMessageContaining,
} from "#e2e/helpers/v4-conversation";

// 「下次压缩上下文时暂停任务」E2E（docs/conversation-product-protocol.md 同名节 CP01/CP03/CP04）。
// 复用 auto-compact 夹具的小窗口（wdio.conf autoCompactSpec → 240/80，阈值钳到 0），以足量可总结
// 历史触发主动压缩。park 断言以 UI 事实为准：waiting banner、stop 不可用、开关已消费；恢复后断言
// 一次 auto compact completed 且原模型请求继续、user 消息不增加。
const COMPACT_REQUEST_SENTINEL = "CRITICAL: Respond with TEXT ONLY";
const COMPACT_PAUSE_MARKER_PREFIX = "E2E_COMPACT_PAUSE";

describe("会话区 Compact Pause E2E", () => {
  let runId = 0;

  before(async () => {
    await prepareV4ConversationE2E();
    await ensureToolCrossProductFullAccessMode();
    await waitForV4ConversationState(
      (snapshot) => !snapshot.modelSwitchPending,
      "compact pause case 切换完全访问模式后没有结束 pending",
      30000,
    );
    runId = Date.now();
  });

  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("CP01: pre-request arm 后触发主动压缩进入 park，恢复后 compact completed 且原请求继续", async function () {
    this.timeout(180000);
    await startNewV4Draft();
    await seedCompactPauseHistory(runId, "CP01");

    // arm：经 ChatContextUsage 面板打开一次性开关。
    await setCompactPauseSwitch(true);

    const compactRequestsBefore = await countUpstreamRequestsContainingAll([
      COMPACT_REQUEST_SENTINEL,
      COMPACT_PAUSE_MARKER_PREFIX,
    ]);
    const assistantMessagesBefore = (await getV4Messages("assistant")).length;
    const triggerMarker = `${COMPACT_PAUSE_MARKER_PREFIX}_TRIGGER_A_${runId}`;
    const triggerPrompt = `${triggerMarker}: Reply with exactly "${E2E_REPLY_TOKEN}" and no other text.`;
    await sendV4Prompt(triggerPrompt);
    await waitForV4ComposerText("", "compact pause 触发轮发送后输入框没有清空");
    await waitForV4UserMessageContaining(triggerPrompt);
    const userMessagesAfterTrigger = (await getV4Messages("user")).length;

    // park：waiting banner 可见、stop 不可用、开关已消费。
    await $(sel(TID_COMPACT_PAUSE_BANNER)).waitForDisplayed({
      timeout: 30000,
      timeoutMsg: "arm 后触发主动压缩没有进入 park（waiting banner 不可见）",
    });
    await waitForV4Pane(
      (snapshot) => snapshot.canStop === false,
      "park 后 stop 应不可用（canStop=false）",
      15000,
    );
    await assertCompactPauseSwitch(false);

    // park 在 compactActiveConversation 之前：触发轮主模型请求与 compact 请求都尚未发出。
    expect(await countUpstreamRequestsContainingAll([triggerMarker])).toBe(0);
    expect(
      await countUpstreamRequestsContainingAll([
        COMPACT_REQUEST_SENTINEL,
        COMPACT_PAUSE_MARKER_PREFIX,
      ]),
    ).toBe(compactRequestsBefore);

    // 恢复：composer 上方 waiting 状态条的恢复入口走旁路控制，复用现有延续路径。
    await $(sel(TID_COMPACT_PAUSE_RESUME)).click();

    // 恢复后一次 auto compact completed，且原触发请求继续、user 消息不增加。
    await waitForCompactMarkerStatuses(["completed"], "auto", undefined, 60000);
    await browser.waitUntil(
      async () =>
        (await countUpstreamRequestsContainingAll([
          COMPACT_REQUEST_SENTINEL,
          COMPACT_PAUSE_MARKER_PREFIX,
        ])) === compactRequestsBefore + 1,
      { timeout: 30000, timeoutMsg: "恢复后没有按单次请求完成 auto compact" },
    );
    await waitForAssistantMessageCount(assistantMessagesBefore + 1);
    expect((await getV4Messages("user")).length).toBe(userMessagesAfterTrigger);
    await waitForV4ConversationState(
      (snapshot) => snapshot.state === "idle" && snapshot.queueCount === 0,
      "compact pause 恢复后没有回到 idle",
      90000,
    );
    // 恢复后 waiting banner 消失（parked 事实解除）。
    await browser.waitUntil(
      async () => !(await $(sel(TID_COMPACT_PAUSE_BANNER)).isExisting()),
      { timeout: 15000, timeoutMsg: "恢复后 waiting banner 没有消失" },
    );
  });

  it("CP03: one-shot 触发即消费；显式再 arm 后下一次合格主动压缩再次 park", async function () {
    this.timeout(180000);
    await startNewV4Draft();
    await seedCompactPauseHistory(runId, "CP03");
    await setCompactPauseSwitch(true);

    const triggerA = `${COMPACT_PAUSE_MARKER_PREFIX}_TRIGGER_B_${runId}`;
    await sendV4Prompt(`${triggerA}: Reply with exactly "${E2E_REPLY_TOKEN}" and no other text.`);
    await waitForV4ComposerText("", "compact pause one-shot 首轮发送后输入框没有清空");
    await $(sel(TID_COMPACT_PAUSE_BANNER)).waitForDisplayed({ timeout: 30000 });
    await $(sel(TID_COMPACT_PAUSE_RESUME)).click();
    await waitForCompactMarkerStatuses(["completed"], "auto", undefined, 60000);
    await waitForV4ConversationState(
      (snapshot) => snapshot.state === "idle" && snapshot.queueCount === 0,
      "compact pause one-shot 首轮恢复后没有回到 idle",
      90000,
    );

    // 一次性已消费：开关自动解除。
    await assertCompactPauseSwitch(false);

    // 显式再 arm。
    await setCompactPauseSwitch(true);
    const triggerB = `${COMPACT_PAUSE_MARKER_PREFIX}_TRIGGER_C_${runId}`;
    await sendV4Prompt(`${triggerB}: Reply with exactly "${E2E_REPLY_TOKEN}" and no other text.`);
    await waitForV4ComposerText("", "compact pause one-shot 再 arm 轮发送后输入框没有清空");
    // 再 arm 后下一次合格主动压缩再次 park。
    await $(sel(TID_COMPACT_PAUSE_BANNER)).waitForDisplayed({
      timeout: 30000,
      timeoutMsg: "显式再 arm 后合格主动压缩没有再次 park",
    });
    await $(sel(TID_COMPACT_PAUSE_RESUME)).click();
    await waitForCompactMarkerStatuses(["completed"], "auto", undefined, 60000);
    await waitForV4ConversationState(
      (snapshot) => snapshot.state === "idle" && snapshot.queueCount === 0,
      "compact pause one-shot 再 arm 轮恢复后没有回到 idle",
      90000,
    );
  });

  it("CP04: 手动 /compact 不消费 armed（只拦主动 token 策略路径）", async function () {
    this.timeout(180000);
    await startNewV4Draft();
    await seedCompactPauseHistory(runId, "CP04");
    await setCompactPauseSwitch(true);

    await sendV4Prompt("/compact");
    await waitForV4ComposerText("", "compact pause 手动 /compact 发送后输入框没有清空");
    // 手动 compact 走命令路径，不经 autoCompactIfNeeded park 闸；completed 或 skipped 都算 settled。
    await waitForCompactMarkerStatuses(["completed", "skipped"], "manual", undefined, 60000);
    await waitForV4ConversationState(
      (snapshot) => snapshot.state === "idle" && snapshot.queueCount === 0,
      "compact pause 手动 /compact 后没有回到 idle",
      60000,
    );
    // armed 保留：开关仍为 on。
    await assertCompactPauseSwitch(true);
  });
});

async function seedCompactPauseHistory(runId: number, scope: string) {
  // 修复原因：auto compact 的 selection 对 Auto trigger 保留最后一组，摘要组数 = 组数 - 1；
  // 触发轮之前只有 1 轮问答时 entriesForSummary 只剩 1 组（无 assistant），compact planner
  // 直接 skipped（「Context is up to date; no compression needed」），恢复后等不到 completed
  // marker。与 compact-auto G01 同构：触发轮之前需要两轮完整问答，让触发轮成为第 3 轮
  // （3 组 → 保留 1 → 摘要 2 组可压缩）。第 2 轮 warmup 的 pre_request 会先产生一个
  // skipped marker（未 arm，不 park），不影响后续断言。
  for (const round of [1, 2]) {
    const marker = `${COMPACT_PAUSE_MARKER_PREFIX}_CONTEXT_SEED_${scope}_R${round}_${runId}`;
    const prompt = `${marker}: Reply with exactly "${E2E_REPLY_TOKEN}" and no other text.`;
    await sendV4Prompt(prompt);
    await waitForV4ComposerText("", `${scope} compact pause warmup R${round} 后输入框没有清空`);
    await waitForV4ConversationState(
      (snapshot) => snapshot.state === "idle" && snapshot.queueCount === 0,
      `${scope} compact pause warmup R${round} 没有完成`,
      90000,
    );
  }
}

/** 打开上下文用量面板（hover 触发器）并等待一次性开关可见。 */
async function openContextPanelAndSwitch() {
  await $(sel(TID_CHAT_CONTEXT_USAGE_TRIGGER)).moveTo();
  const sw = $(sel(TID_CHAT_CONTEXT_USAGE_COMPACT_PAUSE));
  await sw.waitForDisplayed({ timeout: 10000 });
  return sw;
}

async function setCompactPauseSwitch(enabled: boolean) {
  const sw = await openContextPanelAndSwitch();
  if ((await sw.getAttribute("aria-checked")) !== String(enabled)) {
    await sw.click();
  }
  await browser.waitUntil(
    async () => (await sw.getAttribute("aria-checked")) === String(enabled),
    { timeout: 10000, timeoutMsg: `一次性开关没有到达 aria-checked=${enabled}` },
  );
}

async function assertCompactPauseSwitch(enabled: boolean) {
  const sw = await openContextPanelAndSwitch();
  await browser.waitUntil(
    async () => (await sw.getAttribute("aria-checked")) === String(enabled),
    { timeout: 10000, timeoutMsg: `一次性开关投影事实应为 aria-checked=${enabled}` },
  );
}

async function waitForAssistantMessageCount(expectedCount: number) {
  await browser.waitUntil(
    async () => (await getV4Messages("assistant")).length >= expectedCount,
    {
      timeout: 90000,
      timeoutMsg: `恢复后没有继续产生 assistant 回复（期望 ≥${expectedCount}）`,
    },
  );
}
