import { describe, expect, it } from "vitest";
import {
  DEFAULT_TOKEN_PRICING,
  estimateModelCost,
  estimateUsageCost,
  resolveTokenPriceTier,
  type TokenPricing,
} from "@zcode/shared";

function pricing(overrides: Partial<TokenPricing> = {}): TokenPricing {
  return { ...DEFAULT_TOKEN_PRICING, ...overrides };
}

describe("DEFAULT_TOKEN_PRICING", () => {
  it("锁定 DeepSeek Flash 参考默认价（USD / 百万 tokens）", () => {
    expect(DEFAULT_TOKEN_PRICING.priceMode).toBe("offPeak");
    expect(DEFAULT_TOKEN_PRICING.currency).toBe("USD");
    expect(DEFAULT_TOKEN_PRICING.exchangeRate).toBe(7.2);
    // 空闲价 = 高峰价 × 0.5
    expect(DEFAULT_TOKEN_PRICING.offPeak).toEqual({ input: 0.15, output: 0.6, cacheRead: 0.003 });
    expect(DEFAULT_TOKEN_PRICING.unified).toEqual({ input: 0.3, output: 1.2, cacheRead: 0.006 });
  });
});

describe("estimateModelCost", () => {
  const usage = { inputTokens: 1_000_000, outputTokens: 500_000, cacheReadTokens: 200_000 };

  it("空闲价模式：非命中输入按读取价、命中按缓存价、输出按生成价，USD 求和", () => {
    const estimate = estimateModelCost(usage, pricing({ priceMode: "offPeak" }));
    // 非命中输入 = 总输入 - 缓存命中 = 800_000；× 0.15 / 1e6
    expect(estimate.inputTokens).toBe(800_000);
    expect(estimate.input).toBeCloseTo(0.12, 10);
    // 输出 500_000 × 0.6 / 1e6
    expect(estimate.outputTokens).toBe(500_000);
    expect(estimate.output).toBeCloseTo(0.3, 10);
    // 缓存命中 200_000 × 0.003 / 1e6
    expect(estimate.cacheReadTokens).toBe(200_000);
    expect(estimate.cacheRead).toBeCloseTo(0.0006, 10);
    expect(estimate.total).toBeCloseTo(0.4206, 10);
  });

  it("统一价模式：改用高峰档费率", () => {
    const estimate = estimateModelCost(usage, pricing({ priceMode: "unified" }));
    expect(estimate.input).toBeCloseTo((800_000 * 0.3) / 1e6, 10);
    expect(estimate.output).toBeCloseTo((500_000 * 1.2) / 1e6, 10);
    expect(estimate.cacheRead).toBeCloseTo((200_000 * 0.006) / 1e6, 10);
    expect(estimate.total).toBeCloseTo(0.24 + 0.6 + 0.0012, 10);
  });

  it("缓存命中超过总输入时，非命中输入钳到 0 不为负", () => {
    const estimate = estimateModelCost(
      { inputTokens: 100, outputTokens: 50, cacheReadTokens: 200 },
      pricing(),
    );
    expect(estimate.inputTokens).toBe(0);
    expect(estimate.input).toBe(0);
    expect(estimate.cacheReadTokens).toBe(200);
    expect(estimate.total).toBeGreaterThanOrEqual(0);
  });

  it("零用量成本为 0", () => {
    const estimate = estimateModelCost(
      { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 },
      pricing(),
    );
    expect(estimate.total).toBe(0);
    expect(estimate.input).toBe(0);
    expect(estimate.output).toBe(0);
    expect(estimate.cacheRead).toBe(0);
  });

  it("用户自定义价格生效（覆盖默认档位）", () => {
    const custom = pricing({ offPeak: { input: 1, output: 2, cacheRead: 0.5 } });
    const estimate = estimateModelCost(
      { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 0 },
      custom,
    );
    expect(estimate.input).toBeCloseTo(1, 10);
    expect(estimate.output).toBeCloseTo(2, 10);
  });
});

describe("resolveTokenPriceTier", () => {
  it("offPeak 取空闲价、unified 取统一价", () => {
    expect(resolveTokenPriceTier(pricing({ priceMode: "offPeak" })).input).toBe(0.15);
    expect(resolveTokenPriceTier(pricing({ priceMode: "unified" })).input).toBe(0.3);
  });
});

describe("estimateUsageCost", () => {
  it("聚合多个模型：各类成本与 token 明细分别求和", () => {
    const total = estimateUsageCost(
      [
        { inputTokens: 1_000_000, outputTokens: 500_000, cacheReadTokens: 200_000 },
        { inputTokens: 500_000, outputTokens: 100_000, cacheReadTokens: 100_000 },
      ],
      pricing({ priceMode: "offPeak" }),
    );
    expect(total.inputTokens).toBe(1_200_000);
    expect(total.outputTokens).toBe(600_000);
    expect(total.cacheReadTokens).toBe(300_000);
    // 模型1 非命中 0.12 + 模型2 非命中 0.06
    expect(total.input).toBeCloseTo(0.18, 10);
    // 模型1 输出 0.30 + 模型2 输出 0.06
    expect(total.output).toBeCloseTo(0.36, 10);
    expect(total.cacheRead).toBeCloseTo(0.0009, 10);
    expect(total.total).toBeCloseTo(0.18 + 0.36 + 0.0009, 10);
  });

  it("空列表返回零成本", () => {
    const total = estimateUsageCost([], pricing());
    expect(total.total).toBe(0);
    expect(total.inputTokens).toBe(0);
  });
});
