/* eslint-disable max-lines -- Usage、Entitlement 与 Reset 的跨进程协议需要共享同一组 Account Access 字段和运行时 schema，暂时集中维护。 */
import { z } from "zod";

// 额度类型拆在 usage-quota.ts，见该文件头部说明；这里 re-export 保持既有 import 路径不变。
export * from "./usage-quota.js";
import type { UsageMcpQuotaSnapshot, UsageQuotaSnapshot } from "./usage-quota.js";
import type { ZCodeAccountAccess, ZCodeProviderAccountAccess } from "./zcode-protocol/index.js";

export const ESTIMATED_TOKEN_CHAR_DIVISOR = 3;

export type UsageStatsRange = "all" | "7d" | "30d";
export type CodingPlanUsageRange = "today" | "7d" | "30d" | "custom";
export type CodingPlanUsageGranularity = "hour" | "day";
export type CodingPlanUsageDetailMetric = "credits" | "usage";
export type CodingPlanUsageDetailSubject = "model" | "tool";

export interface UsageStatsRequest {
  range: UsageStatsRange;
  /** 使用统计数据源。App Usage 显式使用本地 session 聚合,Coding Plan 显式使用 monitor 接口。 */
  dataSource?: "local" | "monitor";
  /** 设置页可传入用户当前选中的 Z.AI / BigModel 来源，避免两边都配置时只隐式读取第一家。 */
  preferredProviderId?: string;
  /** Registry 静态访问类别，或调用边界已解析的动态账号访问上下文。 */
  accountAccess?: ZCodeProviderAccountAccess | ZCodeAccountAccess;
  /** 指定来源的场景必须命中 preferredProviderId,否则不允许回退到其它 provider 或本地聚合。 */
  requirePreferredProvider?: boolean;
  /** 是否允许 host 环境变量覆盖 provider key。默认允许,显式 provider 场景可关闭。 */
  allowEnvApiKey?: boolean;
  /**
   * 统计按调用端时区归桶。
   * UI 默认传入浏览器当前时区；缺省时 host 侧回退到系统时区。
   */
  timeZone?: string;
}

export interface CodingPlanUsageRequest {
  range: CodingPlanUsageRange;
  /** 自定义日期范围。仅 range=custom 时生效，按调用端自然日解释，最大 30 天。 */
  customStartDate?: string | null;
  customEndDate?: string | null;
  preferredProviderId: string;
  /** Registry 静态访问类别，或本次 Team 查询绑定的动态账号访问上下文。 */
  accountAccess: ZCodeProviderAccountAccess | ZCodeAccountAccess;
  timeZone?: string;
}

/** Highspeed 只读取普通 Pro/Max decode TPS，不触发完整 Coding Plan 用量聚合。 */
export interface CodingPlanRegularTpsRequest {
  preferredProviderId: string;
  /**
   * Registry 静态访问类别，或调用边界已解析的动态账号访问上下文。
   *
   * Bug 原因：此前该请求只带 organizationId/projectId，请求期鉴权靠 host 自行按 provider
   * 猜测账号。Provider 重构后 Coding Plan 授权统一由 accountAccess 解析（Team scope 也内含
   * 其中），缺失时 resolveAuthorization 必定返回 null，节省时间会静默不展示。
   */
  accountAccess: ZCodeProviderAccountAccess | ZCodeAccountAccess;
  timeZone?: string;
}

export interface UsageEntitlementRequest {
  /** 购买或领取完成后，使对应 Start Plan balance 短期缓存失效。 */
  invalidateBalanceCache?: boolean;
  /** 兼容旧调用方的提示；Coding Plan 权益必须查询订阅并返回摘要，不再允许仅用额度推断权益。 */
  includeSubscription?: boolean;
  /** 聊天输入区可传入当前选中的内置供应商,确保 BigModel/Z.AI 用量跟随模型选择。 */
  preferredProviderId?: string;
  /** 指定 Account Provider 的静态访问类别，或调用边界已解析的动态账号访问上下文。 */
  accountAccess?: ZCodeProviderAccountAccess | ZCodeAccountAccess;
  /** 当前模型已明确选中该内置供应商时，即使供应商列表里被隐藏也允许读取其 key。 */
  allowDisabledPreferredProvider?: boolean;
  /** 指定来源的场景必须命中 preferredProviderId,否则不允许回退到其它 provider。 */
  requirePreferredProvider?: boolean;
  /** 是否允许 host 环境变量覆盖 provider key。默认允许,显式 provider 场景可关闭。 */
  allowEnvApiKey?: boolean;
}

export interface CodingPlanCreditsRequest {
  preferredProviderId: string;
  accountAccess: ZCodeProviderAccountAccess | ZCodeAccountAccess;
}

export interface CodingPlanCreditsSnapshot {
  generatedAt: number;
  /** null 表示读取失败；无可用包由 packageCount=0 表示。 */
  balance: {
    remainingPercent: number | null;
    packageCount: number;
    nearestExpireTime: string | null;
  } | null;
  /** 未知资格时不能启用购买。购买与记录由官网内嵌页承载。 */
  purchase: {
    purchasable: boolean;
    maxPurchaseNum: number;
    subscriptionVersion: string | null;
    hasProducts: boolean;
  } | null;
}

export interface UsageEntitlementSnapshot {
  generatedAt: number;
  /** 当前额度响应的服务端时间（毫秒）；与本地快照生成时间 generatedAt 分离。 */
  serverTime?: number;
  authenticated: boolean;
  unavailableReason?: "not_authenticated" | "not_configured" | "no_plan" | "unavailable";
  /** 无可用 Start Plan 时，保留明确过期原因用于展示。 */
  startPlanExpired?: boolean;
  /** 团队订阅明确失效的原因，仅与 no_plan 一起返回。 */
  teamPlanUnavailableReason?: "expired" | "unassigned";
  /** 当前 entitlement 查询对应的个人 / 团队上下文，用于设置页连接方式主判定。 */
  context?: UsageEntitlementContext | null;
  /** 当前用于查询 quota 的模型供应商信息。 */
  provider: UsageEntitlementProviderInfo | null;
  remaining: UsageEntitlementRemaining | null;
  subscription: UsageEntitlementSubscription | null;
  quota: UsageQuotaSnapshot | null;
  /**
   * ZCode 官方 Server MCP 的调用额度（`/api/v1/mcp/usage`）。
   * 与 quota 同一份快照下发，是为了继承 entitlement 已有的缓存 / in-flight 合并 / TTL 策略；
   * 拉取失败、未开通 Coding Plan、或该额度不属于本次查询的连接时一律为 null（可选数据面）。
   */
  mcpQuota?: UsageMcpQuotaSnapshot | null;
}

export interface UsageEntitlementContext {
  scope: "personal" | "team";
  organizationId?: string | null;
  projectId?: string | null;
  displayName?: string | null;
  productId?: string | null;
}

export type PlanIdentityStatus = "coding_plan" | "start_plan" | "no_plan" | "unknown";

export interface PlanIdentitySnapshot {
  generatedAt: number;
  planStatus: PlanIdentityStatus;
  planProductId: string;
}

export interface UsageEntitlementRemaining {
  count: number;
  isShow: boolean;
  percentage?: number;
  nextResetTime?: number | null;
}

export interface UsageEntitlementProviderInfo {
  id: string;
  name: string;
}

export interface UsageEntitlementSubscription {
  identityType: "email" | "phoneNumber" | "unknown";
  identityMasked: string | null;
  details: UsageEntitlementSubscriptionDetail[];
}

export interface UsageEntitlementSubscriptionDetail {
  productId: string;
  productName: string;
  purchaseTime: string | null;
  beginTime: string | null;
  billingCycle?: string | null;
  renewTime?: string | null;
  expireTime: string | null;
  /** Start Plan balance 套餐下的权益生效时间；其他订阅类型可不提供。 */
  entitlements?: Array<{
    entitlementId: string;
    /** 服务端 entitlement show_name，用于待生效提示。 */
    showName?: string | null;
    effectiveTime: string | null;
  }>;
}

export interface UsageStatsSnapshot {
  range: UsageStatsRange;
  generatedAt: number;
  timeZone: string;
  estimatedTokenCharDivisor: number;
  summary: UsageStatsSummary;
  /** 按日期连续补齐后的日序列，空白日期会补 0，供趋势图直接使用。 */
  daily: UsageStatsDaySummary[];
  heatmap: UsageStatsHeatmap;
  models: UsageStatsModelUsage[];
  /**
   * 数据来源标识：用于 UI 识别供应商 monitor 接口或本地 session 聚合数据。
   * App Usage 显式读取本地 session 聚合；Coding Plan 显式读取当前 provider monitor。
   */
  source?: "bigmodel-monitor" | "local";
  /** 远端用量来源供应商，用于 UI 展示 BigModel / Z.AI 等来源。 */
  sourceProvider?: UsageEntitlementProviderInfo | null;
  /** 工具调用维度（仅 BigModel tool-usage 接口可用，本地聚合不填）。 */
  tools?: UsageStatsToolUsage[];
}

// ── App Usage（agent 数据库真实统计）────────────────────────────────
export const APP_USAGE_RANGES = ["all", "7d", "30d"] as const;
export type AppUsageRange = (typeof APP_USAGE_RANGES)[number];

export const appUsageFavoriteModelSchema = z.object({
  modelId: z.string().nullable(),
  totalTokens: z.number(),
  share: z.number(),
});

export const appUsageSummarySchema = z.object({
  totalTokens: z.number(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  reasoningTokens: z.number(),
  cacheCreationTokens: z.number(),
  cacheReadTokens: z.number(),
  cacheHitRate: z.number(),
  totalSessions: z.number(),
  totalTurns: z.number(),
  toolCallCount: z.number(),
  toolErrorRate: z.number(),
  modelErrorRate: z.number(),
  avgTimeToFirstTokenMs: z.number().nullable(),
  avgTurnDurationMs: z.number().nullable(),
  activeDays: z.number(),
  currentStreakDays: z.number(),
  longestSessionMs: z.number(),
  longestStreakDays: z.number(),
  peakDayTokens: z.number(),
  favoriteModel: appUsageFavoriteModelSchema.nullable(),
});

export const appUsageHeatmapCellSchema = z.object({
  date: z.string(),
  level: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  totalTokens: z.number(),
  turnCount: z.number(),
  toolCallCount: z.number(),
});

export const appUsageHeatmapWeekSchema = z.object({
  weekIndex: z.number(),
  days: z.array(appUsageHeatmapCellSchema.nullable()),
});

export const appUsageHeatmapSchema = z.object({
  startDate: z.string().nullable(),
  endDate: z.string().nullable(),
  maxTokens: z.number(),
  weeks: z.array(appUsageHeatmapWeekSchema),
});

export const appUsageDailyModelItemSchema = z.object({
  modelId: z.string().nullable(),
  totalTokens: z.number(),
});

export const appUsageDailyModelUsageSchema = z.object({
  date: z.string(),
  models: z.array(appUsageDailyModelItemSchema),
});

export const appUsageModelUsageSchema = z.object({
  modelId: z.string().nullable(),
  totalTokens: z.number(),
  // inputTokens 是总输入；cacheRead/cacheCreation 是其 breakdown（成本估算按缓存命中拆分用）。
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheReadTokens: z.number(),
  cacheCreationTokens: z.number(),
  requestCount: z.number(),
  share: z.number(),
});

export const appUsageToolUsageSchema = z.object({
  toolName: z.string(),
  callCount: z.number(),
  errorCount: z.number(),
  errorRate: z.number(),
  avgDurationMs: z.number().nullable(),
});

export const appUsageSnapshotSchema = z.object({
  range: z.enum(APP_USAGE_RANGES),
  generatedAt: z.number(),
  timeZone: z.string(),
  source: z.literal("agent-db"),
  summary: appUsageSummarySchema,
  heatmap: appUsageHeatmapSchema,
  dailyModelUsage: z.array(appUsageDailyModelUsageSchema),
  models: z.array(appUsageModelUsageSchema),
  tools: z.array(appUsageToolUsageSchema),
});

export type AppUsageSummary = z.infer<typeof appUsageSummarySchema>;
export type AppUsageHeatmapCell = z.infer<typeof appUsageHeatmapCellSchema>;
export type AppUsageHeatmapWeek = z.infer<typeof appUsageHeatmapWeekSchema>;
export type AppUsageHeatmap = z.infer<typeof appUsageHeatmapSchema>;
export type AppUsageDailyModelItem = z.infer<typeof appUsageDailyModelItemSchema>;
export type AppUsageDailyModelUsage = z.infer<typeof appUsageDailyModelUsageSchema>;
export type AppUsageModelUsage = z.infer<typeof appUsageModelUsageSchema>;
export type AppUsageToolUsage = z.infer<typeof appUsageToolUsageSchema>;
export type AppUsageFavoriteModel = z.infer<typeof appUsageFavoriteModelSchema>;
export type AppUsageSnapshot = z.infer<typeof appUsageSnapshotSchema>;

export interface AppUsageRequest {
  range: AppUsageRange;
  timeZone?: string;
}

export interface CodingPlanUsageSnapshot {
  range: CodingPlanUsageRange;
  rangeStartDate: string;
  rangeEndDate: string;
  generatedAt: number;
  sourceProvider: UsageEntitlementProviderInfo;
  quota: UsageQuotaSnapshot | null;
  activity: CodingPlanActivitySnapshot;
  detail: CodingPlanUsageDetailSnapshot;
  modelUsage: CodingPlanModelUsageSnapshot;
  toolUsage: CodingPlanToolUsageSnapshot;
  health: CodingPlanHealthSnapshot;
}

export interface CodingPlanActivitySnapshot {
  summary: CodingPlanActivitySummary;
  heatmap: AppUsageHeatmap;
}

export interface CodingPlanActivitySummary {
  totalTokens: number;
  peakDailyTokens: number;
  peakDailyTokensDate: string | null;
  totalUsageDurationMs: number;
  currentStreakDays: number;
  longestStreakDays: number;
  favoriteModelName: string | null;
}

export interface CodingPlanUsageDetailSnapshot {
  model: CodingPlanUsageDetailSummary;
  tool: CodingPlanUsageDetailSummary;
}

export interface CodingPlanUsageDetailSummary {
  cacheHitRate: number | null;
  cacheHitRateTrend: number | null;
  totalCredits: number;
  totalCreditsTrend: number | null;
  averageDailyCredits: number;
  averageDailyCreditsTrend: number | null;
}

export interface CodingPlanModelUsageSnapshot {
  xTime: string[];
  granularity: CodingPlanUsageGranularity;
  totalModelCallCount: number;
  totalTokensUsage: number;
  modelDataList: CodingPlanModelData[];
  modelSummaryList: CodingPlanModelSummary[];
}

export interface CodingPlanModelData {
  modelName: string;
  sortOrder: number;
  tokensUsage: number[];
  creditsUsage?: number[];
  cachedInputTokensUsage?: number[];
  uncachedInputTokensUsage?: number[];
  outputTokensUsage?: number[];
  cachedInputCreditsUsage?: number[];
  uncachedInputCreditsUsage?: number[];
  outputCreditsUsage?: number[];
  totalTokens: number;
  totalCredits?: number;
}

export interface CodingPlanModelSummary {
  modelName: string;
  totalTokens: number;
  totalCredits?: number;
  sortOrder: number;
}

export interface CodingPlanToolUsageSnapshot {
  xTime: string[];
  granularity: CodingPlanUsageGranularity;
  toolDataList: CodingPlanToolData[];
  toolSummaryList: CodingPlanToolSummary[];
}

export interface CodingPlanToolData {
  toolCode: string;
  toolName: string;
  sortOrder: number;
  usageCount: number[];
  creditsUsage?: number[];
  totalUsageCount: number;
  totalCredits?: number;
}

export interface CodingPlanToolSummary {
  toolCode: string;
  toolName: string;
  totalUsageCount: number;
  totalCredits?: number;
  sortOrder: number;
}

export interface CodingPlanHealthSnapshot {
  xTime: string[];
  proMaxDecodeSpeed: number[];
  liteDecodeSpeed: number[];
}

export interface UsageStatsToolUsage {
  /** 工具内部代号：search-prime / web-reader / zread / search-mcp 等。 */
  toolCode: string;
  /** 用于展示的人类可读名称。 */
  displayName: string;
  totalCalls: number;
  /** 与 daily 同长度的按天调用次数，便于绘制趋势。 */
  dailyCalls: number[];
}

export interface UsageStatsSummary {
  totalSessions: number;
  totalMessages: number;
  totalCharacters: number;
  totalEstimatedTokens: number;
  activeDays: number;
  mostActiveDay: UsageStatsDaySummary | null;
  favoriteModel: UsageStatsFavoriteModel | null;
  longestSessionMs: number;
  longestStreakDays: number;
  currentStreakDays: number;
  firstActivityDate: string | null;
  lastActivityDate: string | null;
  peakHour: UsageStatsPeakHour | null;
}

export interface UsageStatsPeakHour {
  hour: number;
  totalEstimatedTokens: number;
  messageCount: number;
}

export interface UsageStatsFavoriteModel {
  modelId: string | null;
  totalCharacters: number;
  totalEstimatedTokens: number;
  share: number;
}

export interface UsageStatsDaySummary {
  date: string;
  label: string;
  totalCharacters: number;
  totalEstimatedTokens: number;
  sessionCount: number;
  messageCount: number;
  activityScore: number;
}

export interface UsageStatsHeatmap {
  startDate: string | null;
  endDate: string | null;
  maxActivityScore: number;
  weeks: UsageStatsHeatmapWeek[];
  monthLabels: UsageStatsHeatmapMonthLabel[];
}

export interface UsageStatsHeatmapWeek {
  weekIndex: number;
  days: Array<UsageStatsHeatmapCell | null>;
}

export interface UsageStatsHeatmapMonthLabel {
  weekIndex: number;
  date: string;
}

export interface UsageStatsHeatmapCell {
  date: string;
  level: 0 | 1 | 2 | 3 | 4;
  totalCharacters: number;
  totalEstimatedTokens: number;
  sessionCount: number;
  messageCount: number;
  activityScore: number;
}

export interface UsageStatsModelUsage {
  modelId: string | null;
  totalCharacters: number;
  totalEstimatedTokens: number;
  inputCharacters: number;
  inputEstimatedTokens: number;
  outputCharacters: number;
  outputEstimatedTokens: number;
  sessionCount: number;
  messageCount: number;
  share: number;
}

// ── 成本估算价格配置（模型用量折合价格）──────────────────────────────
// v1 所有模型统一套用一套全局价，不做按模型覆盖。
// spec：docs/ui/settings-usage-stats.md「成本估算（token 折合价格）」。

/** 价格模式：offPeak=空闲价（DeepSeek 参考默认）；unified=统一价（不做空闲优惠，取高峰档）。 */
export const TOKEN_PRICE_MODES = ["offPeak", "unified"] as const;
export type TokenPriceMode = (typeof TOKEN_PRICE_MODES)[number];

/** 显示币种。价格以 USD 为基准存储；CNY 按 exchangeRate 换算展示。 */
export const TOKEN_PRICING_CURRENCIES = ["USD", "CNY"] as const;
export type TokenPricingCurrency = (typeof TOKEN_PRICING_CURRENCIES)[number];

/**
 * 每百万 tokens 单价（USD 基准）。
 * input=读取（缓存未命中输入；缓存写入按输入价并入），output=生成，cacheRead=缓存读取（命中）。
 */
export const tokenPriceTierSchema = z.object({
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  cacheRead: z.number().nonnegative(),
});
export type TokenPriceTier = z.infer<typeof tokenPriceTierSchema>;

/**
 * DeepSeek Flash 参考默认价（USD / 百万 tokens，来源 api-docs.deepseek.com，2026-12 核实）。
 * 空闲价 = 高峰价 × 0.5；统一价取高峰档。用户可在设置里改。
 */
export const DEFAULT_TOKEN_PRICING_OFF_PEAK: TokenPriceTier = {
  input: 0.15,
  output: 0.6,
  cacheRead: 0.003,
};
export const DEFAULT_TOKEN_PRICING_UNIFIED: TokenPriceTier = {
  input: 0.3,
  output: 1.2,
  cacheRead: 0.006,
};

/** USD→CNY 默认汇率（当前市场汇率近似，用户可改，存本机）。 */
export const DEFAULT_TOKEN_PRICING_EXCHANGE_RATE = 7.2;

export const tokenPricingSchema = z.object({
  priceMode: z.enum(TOKEN_PRICE_MODES).default("offPeak"),
  currency: z.enum(TOKEN_PRICING_CURRENCIES).default("USD"),
  exchangeRate: z.number().positive().default(DEFAULT_TOKEN_PRICING_EXCHANGE_RATE),
  offPeak: tokenPriceTierSchema.default(DEFAULT_TOKEN_PRICING_OFF_PEAK),
  unified: tokenPriceTierSchema.default(DEFAULT_TOKEN_PRICING_UNIFIED),
});
export type TokenPricing = z.infer<typeof tokenPricingSchema>;

/** 缺省价格（DeepSeek Flash 参考）；settingService defaultSettings 与「恢复默认」共用。 */
export const DEFAULT_TOKEN_PRICING: TokenPricing = {
  priceMode: "offPeak",
  currency: "USD",
  exchangeRate: DEFAULT_TOKEN_PRICING_EXCHANGE_RATE,
  offPeak: { ...DEFAULT_TOKEN_PRICING_OFF_PEAK },
  unified: { ...DEFAULT_TOKEN_PRICING_UNIFIED },
};

/** 按 priceMode 取当前生效的单价档位（成本估算用）。 */
export function resolveTokenPriceTier(pricing: TokenPricing): TokenPriceTier {
  return pricing.priceMode === "offPeak" ? pricing.offPeak : pricing.unified;
}

/** 每模型成本估算的 token 计数输入；AppUsageModelUsage 结构化兼容（只需这三项）。 */
export interface TokenUsageCounts {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
}

/** 单模型成本估算结果（USD 基准，未换算显示币种）。 */
export interface ModelCostEstimate {
  /** 读取（非缓存命中输入，含缓存写入按输入价并入）成本，USD。 */
  input: number;
  /** 生成（输出，已含 reasoning）成本，USD。 */
  output: number;
  /** 缓存读取（命中）成本，USD。 */
  cacheRead: number;
  /** 总成本，USD。 */
  total: number;
  /** 明细 token 数（展示用）：非命中输入 / 输出 / 缓存命中。 */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
}

/**
 * 按价格配置估算单个模型的 token 成本（USD / 百万 tokens 单价）。
 *
 * 口径（与 usage-stats-builder 一致）：
 * - inputTokens 是总输入，cacheRead/cacheCreation 是其 breakdown；非命中输入 = inputTokens - cacheReadTokens，
 *   按读取价计（DeepSeek 无独立缓存写入价，cacheCreation 并入读取价）。
 * - outputTokens 已含 reasoning（outputTokenDetails breakdown），不再单独加 reasoningTokens。
 * - 价格单位为「美元 / 百万 tokens」，故除以 1e6。
 */
export function estimateModelCost(
  usage: TokenUsageCounts,
  pricing: TokenPricing,
): ModelCostEstimate {
  const tier = resolveTokenPriceTier(pricing);
  const cacheReadTokens = Math.max(0, usage.cacheReadTokens);
  const inputTokens = Math.max(0, usage.inputTokens - cacheReadTokens);
  const outputTokens = Math.max(0, usage.outputTokens);
  const input = (inputTokens * tier.input) / 1_000_000;
  const output = (outputTokens * tier.output) / 1_000_000;
  const cacheRead = (cacheReadTokens * tier.cacheRead) / 1_000_000;
  return {
    input,
    output,
    cacheRead,
    total: input + output + cacheRead,
    inputTokens,
    outputTokens,
    cacheReadTokens,
  };
}

/** 一组 token 用量的聚合成本估算（饼图「其他模型」合并分区、成本摘要卡总量共用）。 */
export function estimateUsageCost(
  usages: readonly TokenUsageCounts[],
  pricing: TokenPricing,
): ModelCostEstimate {
  const zero: ModelCostEstimate = {
    input: 0,
    output: 0,
    cacheRead: 0,
    total: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
  };
  // 显式泛型：ModelCostEstimate 结构上可赋给 TokenUsageCounts（超集），
  // 不标注时 TS 会选中非泛型 reduce 重载，把 acc 推成 TokenUsageCounts 而丢成本字段。
  return usages.reduce<ModelCostEstimate>((acc, usage) => {
    const estimate = estimateModelCost(usage, pricing);
    return {
      input: acc.input + estimate.input,
      output: acc.output + estimate.output,
      cacheRead: acc.cacheRead + estimate.cacheRead,
      total: acc.total + estimate.total,
      inputTokens: acc.inputTokens + estimate.inputTokens,
      outputTokens: acc.outputTokens + estimate.outputTokens,
      cacheReadTokens: acc.cacheReadTokens + estimate.cacheReadTokens,
    };
  }, zero);
}
