import {
  TID_SETTINGS_SECTION_NAV,
  TID_SETTINGS_USAGE_TAB,
  TID_TASK_SETTINGS_BUTTON,
  testId,
} from "@zcode/shared/test-ids";
import {
  clearAppData,
  clickTestIdByDom,
  getE2EAppDataPaths,
  waitForDefaultWorkspaceReady,
} from "#e2e/helpers/desktop-app";
import { clearAppUsageE2EFixture } from "#e2e/helpers/usage-stats-app-usage-fixture";

describe("Usage Stats App Usage E2E", () => {
  after(async () => {
    await clearAppData();
  });

  it("US-AU-02/03/04/05: 聚合、range、Token Activity 与模型图表", async function () {
    this.timeout(120_000);
    await openAppUsage();

    await assertBodyIncludes(["e2e-model-alpha", "e2e-model-beta"]);
    await assertBodyIncludesAny(["Token Activity", "Token 活动"]);
    await assertBodyIncludesAny(["Daily Token Trend", "每日 Token 趋势图"]);
    await assertBodyIncludesAny(["Model Usage", "模型用量"]);
    // 使用统计的 token 数值在所有 locale 下统一英文 compact 单位。
    await assertBodyIncludesAny(["9.5K"]);

    await clickButtonByText(["Last 7 days", "近 7 日"]);
    await assertPressedButton(["Last 7 days", "近 7 日"]);
    await assertBodyIncludes(["e2e-model-alpha", "e2e-model-beta"]);
    // 7d 使用精确时间戳边界，恰好第 7 天的 fixture 会落在窗口外。
    await assertBodyIncludesAny(["2.4K"]);

    await clickButtonByText(["Weekly", "每周"]);
    await assertPressedButton(["Weekly", "每周"]);
    await clickButtonByText(["Cumulative", "累计"]);
    await assertPressedButton(["Cumulative", "累计"]);

    await clickButtonByText(["Last 30 days", "近 30 日"]);
    await assertPressedButton(["Last 30 days", "近 30 日"]);
    await assertBodyIncludes(["e2e-model-gamma"]);
    await assertBodyIncludesAny(["4.5K"]);
  });

  // 复用上一条用例结束时的 App Usage 面板（不再重新导航，避免设置页开关切换）。
  it("US-AU-06: 成本估算卡与自定义价格对话框", async function () {
    this.timeout(120_000);

    // 摘要卡默认带 DeepSeek Flash 参考价说明，金额为 $ 记法。
    await assertBodyIncludesAny(["Cost estimate", "成本估算"]);
    await assertBodyIncludesAny(["DeepSeek Flash"]);
    await browser.waitUntil(
      async () => /\$\d/.test(await $("body").getText()),
      { timeout: 20_000, timeoutMsg: "成本估算卡没有显示美元金额" },
    );

    // 价格模式切到统一价并保存：说明从参考价切到自定义估算。
    await openTokenPricingDialog();
    await clickDialogTestId("token-pricing-mode");
    await clickDialogTestId("token-pricing-save");
    await waitTokenPricingDialogClosed();
    await assertBodyIncludesAny(["Custom pricing estimate", "自定义价格估算"]);

    // 币种切 CNY：金额切到 ¥ 记法。
    await openTokenPricingDialog();
    await clickDialogTestId("token-pricing-currency");
    await clickDialogTestId("token-pricing-save");
    await waitTokenPricingDialogClosed();
    await browser.waitUntil(
      async () => (await $("body").getText()).includes("¥"),
      { timeout: 20_000, timeoutMsg: "切换 CNY 后没有出现 ¥ 金额" },
    );

    // 恢复默认：说明回到 DeepSeek Flash 参考价。
    await openTokenPricingDialog();
    await clickDialogTestId("token-pricing-restore-default");
    await clickDialogTestId("token-pricing-save");
    await waitTokenPricingDialogClosed();
    await browser.waitUntil(
      async () => (await $("body").getText()).includes("DeepSeek Flash"),
      { timeout: 20_000, timeoutMsg: "恢复默认后说明没有回到参考价" },
    );
  });

  it("US-AU-01: usage facts 清空后显示确定空态", async function () {
    this.timeout(60_000);
    clearAppUsageE2EFixture(getE2EAppDataPaths().homeDir);
    await clickButtonByText(["Refresh", "刷新"]);
    await browser.waitUntil(
      async () => {
        const body = await $("body").getText();
        return /No usage data yet|还没有可展示的数据/.test(body);
      },
      { timeout: 20_000, timeoutMsg: "清空 usage facts 后没有显示 App Usage 空态" },
    );
    await assertBodyExcludes(["e2e-model-alpha", "e2e-model-gamma"]);
  });
});

async function openAppUsage(): Promise<void> {
  await waitForDefaultWorkspaceReady(60_000);
  await clickTestIdByDom(TID_TASK_SETTINGS_BUTTON, {
    timeout: 20_000,
    timeoutMsg: "App Usage E2E 无法打开设置页",
  });
  await clickTestIdByDom(testId(TID_SETTINGS_SECTION_NAV, "usage"), {
    timeout: 20_000,
    timeoutMsg: "设置页 Usage 分区没有出现",
  });
  await clickTestIdByDom(testId(TID_SETTINGS_USAGE_TAB, "app"), {
    timeout: 20_000,
    timeoutMsg: "App Usage tab 没有出现",
  });
  await browser.waitUntil(
    async () => /Token activity|Token 活动/i.test(await $("body").getText()),
    { timeout: 30_000, timeoutMsg: "App Usage 数据没有完成加载" },
  );
}

async function clickButtonByText(labels: string[]): Promise<void> {
  for (const button of await $$("button")) {
    if (labels.includes((await button.getText()).trim())) {
      await button.click();
      return;
    }
  }
  throw new Error(`找不到按钮: ${labels.join("/")}`);
}

async function openTokenPricingDialog(): Promise<void> {
  await clickButtonByText(["Customize pricing", "自定义价格"]);
  await browser.waitUntil(() => $('[data-testid="token-pricing-dialog"]').isExisting(), {
    timeout: 10_000,
    timeoutMsg: "自定义价格对话框没有出现",
  });
}

async function clickDialogTestId(testId: string): Promise<void> {
  const selector = `[data-testid="${testId}"]`;
  await browser.waitUntil(() => $(selector).isExisting(), {
    timeout: 10_000,
    timeoutMsg: `对话框元素没有出现: ${testId}`,
  });
  await $(selector).click();
}

async function waitTokenPricingDialogClosed(): Promise<void> {
  await browser.waitUntil(
    async () => !(await $('[data-testid="token-pricing-dialog"]').isExisting()),
    { timeout: 20_000, timeoutMsg: "保存后对话框没有关闭" },
  );
}

async function assertPressedButton(labels: string[]): Promise<void> {
  await browser.waitUntil(
    async () =>
      browser.execute((candidateLabels) => {
        const target = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
          (button) => candidateLabels.includes(button.textContent?.trim() ?? ""),
        );
        return target?.getAttribute("data-state") === "active";
      }, labels),
    { timeout: 10_000, timeoutMsg: `${labels.join("/")} 没有进入 active 状态` },
  );
}

async function assertBodyIncludes(values: string[]): Promise<void> {
  await browser.waitUntil(
    async () => {
      const body = await $("body").getText();
      const normalizedBody = body.toLocaleLowerCase();
      return values.every((value) => normalizedBody.includes(value.toLocaleLowerCase()));
    },
    { timeout: 20_000, timeoutMsg: `页面缺少文本: ${values.join(", ")}` },
  );
}

async function assertBodyIncludesAny(values: string[]): Promise<void> {
  await browser.waitUntil(
    async () => {
      const body = await $("body").getText();
      const normalizedBody = body.toLocaleLowerCase();
      return values.some((value) => normalizedBody.includes(value.toLocaleLowerCase()));
    },
    { timeout: 20_000, timeoutMsg: `页面未出现任一文本: ${values.join(", ")}` },
  );
}

async function assertBodyExcludes(values: string[]): Promise<void> {
  await browser.waitUntil(
    async () => {
      const body = await $("body").getText();
      return values.every((value) => !body.includes(value));
    },
    { timeout: 20_000, timeoutMsg: `页面仍包含文本: ${values.join(", ")}` },
  );
}
