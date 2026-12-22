# Settings Usage Stats

设置页新增 `Usage` 分区，用来展示本地 session 快照聚合出来的粗略使用统计。

## 数据来源

- App Usage 经 host 侧 `usage-stats` RPC（`usage/stats`）读取 CLI agent 数据库真实统计（`model_usage` / `turn_usage` / `tool_usage` 表，按时间范围聚合），不再扫描 session 快照按字符估算
- UI 不直接读磁盘，只通过 `useUsageStats()` 调服务
- 历史旧数据没有 usage 字段时，读取侧会回退到 `message.content + thought` 的字符数，以及 `task.meta.model`

## 估算口径

- 估算 token 统一按 `字符数 ÷ 3`，除数放在 `ESTIMATED_TOKEN_CHAR_DIVISOR`
- 新写入的消息会额外持久化：
  - `message.model`
  - `message.characterCount`
- 之所以保存原始字符数而不是直接保存 token，是为了后续调整除数时可以重算历史数据

## 当前展示

- 区域圆角：使用概览指标卡、每日 Token 趋势、模型用量分布、Coding Plan 额度卡和共享空状态统一使用 `rounded-xl`，保持主要统计模块的视觉层级一致
- Token 活动：独立提供每日、每周、累计三种范围；每日按天显示，每周按周总量显示，累计按截至当周的累计 Token 显示。范围切换使用 Hooks 范围切换同款 pill tabs，尺寸和字号对齐 task tabs（外层 `h-7`，trigger `h-6`、`text-ui-sm`）；网格固定展示最近 52 个自然周，第一行固定为周日，52 列使用 `minmax(0, 1fr)` 等分容器且不横向滚动，横纵格子间距使用 `gap-0.5`；底部月份文案锚定在每月 1 日所在的周列，最多只显示最后 12 个有效月份文案，多出的起始月份段保留网格占位但文字留空，因此当前年度周期显示为去年 9 月到今年 8 月，后续按年份自然递进；每周和累计 hover 任意格时高亮整列，tooltip 锚定整列；tooltip 使用两行结构，第一行展示日期/周范围，第二行展示 Token 数和消息轮数，容器使用 `rounded-xl`
- 每日 Token 趋势图：默认展示近 7 日，可切换近 30 日；连续补齐空白日期后展示估算 token 折线；X 轴日期刻度在所有平台和宽度下都由 recharts 按实际绘图宽度跳过会重叠的刻度，始终保留首尾日期，不按天数固定步长，也不按平台或断点切换规则；Y 轴上限按实际展示的模型折线单点峰值计算，不使用同日所有模型总量，也不计入未展示模型，避免非堆叠折线被总量范围压缩；Tooltip 顶部总量和每个 Model 的值都使用英文紧凑 Token 单位（2026-12-08 起所有 locale 统一 K/M/B 并带 `tokens`，中文界面不再渲染为万/亿），避免模型明细显示无量纲的长裸数字；Tooltip 数字使用等宽字体保证对齐，`tokens` / `tokens/s` 单位使用 UI Sans 和弱化文字色，不能继承 `font-mono`；下方时间范围 tabs 使用 pill 样式，尺寸对齐 task tabs（外层 `h-7`，trigger `h-6`、`text-ui-sm`）
- Coding Plan 系统健康度：固定展示近 7 日的 Max&Pro / Lite 高峰期平均 Decode 速度，不提供时间范围筛选，也不请求或下发 30 日健康度数据；标题右侧以只读文案标明“近 7 日”。
- Coding Plan 用量趋势：近 7 日 / 近 30 日以及模型 / 工具维度统一使用并排柱状图；新旧数据都展示具体 Model / Tool 勾选列表，最多同时选择 3 项且至少保留 1 项。Models 的 Token 用量在顶部 Total、Model 勾选项、Tooltip Total 和 Tooltip 明细中都必须带 `tokens` 单位；积分模式在上述四处带本地化的“积分 / credits”单位；数字保持等宽字体，单位使用 UI Sans。Tools 调用次数不添加 Token 或积分单位。旧版仅包含 Token / 调用次数的数据同样使用柱状图，不再回退折线图；积分 / 用量指标切换仅在存在积分数据时展示。折线图仅用于下方固定近 7 日的系统健康度。
- 模型用量图：按模型聚合 token（agent-db 真实统计），以饼图展示占比；超过 6 个分区时合并为“其他模型”，配色复用趋势图的 `--color-usage-chart-*` token；中心总量、右侧模型明细和 Tooltip 中的 token 数值与每日趋势图使用同一英文 compact 口径（所有 locale 统一 K/M/B，中文界面不使用万/亿），`tokens` 文案不变；手机端维持 224px 图形高度并纵向排列，桌面端图形区与明细区各占一半，图形高度提升到 256px、最大宽度 288px，并相对右侧明细整体垂直居中，使环形图更充分利用可用空间且不会随宽屏无限放大；每模型行追加 $ 折算金额并可展开 读取/生成/缓存 明细，甜甜圈中心可在 tokens / $ 间切换，详见「成本估算」节
- 摘要指标：估算 token、会话数、活跃天数、最常用模型、最长会话、连续活跃天数

## 成本估算（token 折合价格）

把每模型 token 用量按可配置单价折算成金额，直观看出用量值多少钱。v1 所有模型统一套用一套全局价格，不做按模型覆盖。

### 数据来源与口径

- 复用 App Usage 的 agent-db 每模型用量（`model_usage` 表，经 `usage/stats` RPC），是真实统计而非字符估算
- 每模型需细分 input / output / cacheRead / cacheCreation：当前 `appUsageModelUsageSchema` 只有 input/output，需补 `cacheReadTokens` / `cacheCreationTokens`（`usage.ts` 聚合 SQL 加 select + `packages/shared/src/usage-stats.ts` 的 schema 加字段）
- `reasoningTokens` 并入 output 计费；`cacheCreationTokens` 缺省按 input 单价计

### 价格配置（存本机）

挂 `~/.zcode/v2/setting.json`（`settingService` + `validationAppSettings.ts`；object 与 patch 双 schema 都要声明新字段，否则显式 false 会被剥离）：

- `priceMode`：`offPeak`（默认）/ `unified`，全局 switch 切换
- `currency`：`USD`（默认）/ `CNY`
- `exchangeRate`：USD→CNY，默认当前汇率（约 7.2），用户可改，存本机
- 全局默认单价（DeepSeek Flash 参考，USD / 百万 tokens）：
  - 空闲价 `offPeak`：读取 0.15 / 生成 0.60 / 缓存读取 0.003
  - 统一价 `unified`：读取 0.30 / 生成 1.20 / 缓存读取 0.006（= 高峰档）

### 计算

费率集 = `priceMode === "offPeak" ? offPeak : unified`

成本(USD) = (非命中输入×读取 + 缓存命中×缓存读取 + 输出×生成) / 1e6

- 非命中输入 = `max(0, inputTokens − cacheReadTokens)`；`cacheCreationTokens` 含在总输入内、按读取价计（DeepSeek 无写入加价）
- `outputTokens` 已含 reasoning（`outputTokenDetails` 是 breakdown），不重复加 `reasoningTokens`

显示 = `currency === "CNY" ? 成本(USD) × exchangeRate : 成本(USD)`

纯函数放 `packages/shared/src/usage-stats.ts`（`estimateModelCost` / `estimateUsageCost` / `resolveTokenPriceTier`），单测 `packages/shared/test/tokenPricingCost.test.ts`（登记进 `scripts/engineering-test-files.json`）。

### UI

- 顶部「成本估算」摘要卡：总成本 + 读取/生成/缓存读取三类拆分 + 「自定义价格」入口
- 模型用量图每行追加 $ 折算金额，行可展开看 读取/生成/缓存 tokens × 单价 = 小计
- 甜甜圈中心可在 tokens / $ 间切换（扇区配色不变）
- 「自定义价格」对话框：价格模式 switch（附空闲价/统一价说明）、币种 switch、当前模式单价编辑（读取/生成/缓存读取，仅显示生效档）、汇率输入（仅 CNY）、恢复默认、全局适用说明；保存时非法/空输入回退当前值
- 新增 i18n key `settings.usage.cost.*`（title / total / customize / category.input 读取 / category.output 生成 / category.cacheRead 缓存读取 / priceMode / currency / exchangeRate / restoreDefault / pricingNote* 等），zh-CN 与 en-US 同步
- 金额用等宽 + tabular-nums，紧凑单位（$1.23 / $12.3K）
- 显示下限：`0 < |金额| < 0.00005`（4 位小数会舍入为零）显示为 `<$0.0001`（CNY 为 `<¥0.0001`），避免缓存读取这类极小值被抹成 `$0` 看似免费；换算后溢出为 `Infinity`（如极大输入 × 汇率）显示 `--`

### 验收

- 范围（7d/30d/all）切换成本重算
- priceMode 切换金额即时变化；币种切 CNY = USD × 汇率，改汇率同步
- 「其他模型」合并分区成本 = 各模型之和
- 回归现有 E2E：`usage-stats-app-usage.test.ts` / `usage-stats-builder.test.ts` / `usage-query.test.ts`
- 新增 E2E：US-AU-06 成本估算（`usage-stats-app-usage.test.ts`；目录登记 `docs/usage-stats-e2e-case-catalog.md`）
