// compact 中断后的「重试」入口（marker status=cancelled → 重新派发 /compact，model-only 对模型透明）。
// 证据层 L3：首轮固定回复形成历史 → /compact 受控流在 message_start 后挂起 → waitForControlledReplay
// 确认请求已到达 fixture → clickV4Stop 中断（cancelled marker，文案「上下文压缩已中断」）→ marker 下方
// 出现「重试」按钮 → 点击后新 compact running → success；全程 user 消息不增加。
// 证明中断语义 + 重试入口复用 composer /compact 命令路径
// （docs/conversation-product-protocol.md「Compact 中断后的重试入口」）。
import { TID_V4_COMPOSER_INPUT } from "@zcode/shared/test-ids";
import { clearAppData, setInputValueByTestIdDom } from "#e2e/helpers/desktop-app";
import { waitForControlledReplay } from "#e2e/helpers/controlled-replay";
import {
  clickV4CompactRetry,
  clickV4Send,
  clickV4Stop,
  getV4CompactRetryButtonCount,
  getV4Messages,
  prepareV4ConversationE2E,
  sendV4Prompt,
  waitForV4CompactMarker,
  waitForV4Pane,
  waitForV4TimelineContaining,
} from "#e2e/helpers/v4-conversation";

const COMPACT_INTERRUPT_FIXTURE = "v4-compact-retry-interrupt";

describe("v4 compact 中断后重试入口 E2E", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("stop 中断 compact → cancelled marker 下出现「重试」按钮 → 点击重试重新 compact 成功", async function () {
    this.timeout(180000);
    await prepareV4ConversationE2E();

    // 首轮：形成一段可被压缩的历史
    await sendV4Prompt("E2E_V4_COMPACT_RETRY_SEED 请回复种子");
    await waitForV4TimelineContaining("V4_COMPACT_RETRY_SEED_OK", 45000);
    await waitForV4Pane(
      (s) => !s.canStop && s.sessionId !== "draft" && s.sessionId !== null,
      "首轮没有回到空闲态",
      45000,
    );

    // 派发 /compact：受控流在 message_start 后挂起，compact 保持 running。
    await setInputValueByTestIdDom(TID_V4_COMPOSER_INPUT, "/compact", {
      timeout: 15000,
      timeoutMsg: "composer 输入框没有出现",
    });
    await clickV4Send();
    await waitForV4CompactMarker({ origin: "manual", status: "running" }, 30000);
    // 等受控流真正挂起（请求已到达 fixture）再 stop，避免 stop 抢在请求发出前。
    await waitForControlledReplay(COMPACT_INTERRUPT_FIXTURE);

    // stop 中断压缩 → cancelled（UI 文案「上下文压缩已中断」）。
    await clickV4Stop();
    await waitForV4CompactMarker({ origin: "manual", status: "cancelled" }, 30000);

    // 重试按钮出现在 cancelled marker 下方；user 消息基线（重试全程不新增）。
    expect(await getV4CompactRetryButtonCount()).toBe(1);
    const userMessagesBefore = (await getV4Messages("user")).length;

    // 点击重试：重新派发 /compact（新 operationId → 新 marker row），最终 success。
    await clickV4CompactRetry();
    await waitForV4CompactMarker({ origin: "manual", status: "running" }, 30000);
    await waitForV4CompactMarker({ origin: "manual", status: "success" }, 90000);

    expect(await getV4Messages("user")).toHaveLength(userMessagesBefore);
  });
});
