# Model Instructions（promptSuffix）

模型级行为偏好（如 muse-glimmer-1.5 的"完整详细 + 单测优先 + Playwright
交互验证"）做成**模型运行配置**，而不是用户消息的一部分：每请求一份 system
指令，user history 保持原文。设计见 2027-01-01 gpt-6.3-astra 评审（Phase 1）。

## 规则

- 唯一事实源：`providerModelRules[].config.properties.promptSuffix`。
  非空时生效；代码不硬编码 `providerId` / `modelId`，判定用解析后的
  `Model.properties`（与 `supportsMidConversationSystem` 同样推导）。
- 投放模式 `properties.promptInjectionMode`（缺省 `"system"`）：
  - `"system"`：进 system[2] 动态段末尾的 `# Model Instructions` 段
    （`buildModelInstructionsSection`，`context/builder.ts` 唯一写入），
    参与 prompt snapshot 字节契约；每请求一份，与轮数无关。
  - `"user-suffix"`：保留旧行为——每条 real_user 任务消息末尾追加
    `\n\n---\n` + 尾巴（`runtime/helpers/prompt-suffix.ts`，
    `turn.ts` `addEntries` 正常分支，幂等 endsWith 判定）。
- 尾巴文本纯英文（含优先级豁免句 "Subject to project instructions and
  the system prompt where they conflict."，本仓库 `AGENTS.md` 的"App 业务
  单测已退役"优先于尾巴的"单测优先"）。
- system 模式下 history 保持原文：持久化与 UI 气泡天然显示用户原文，
  不进 system[1] 静态段、不加缓存断点。
- 边界：custom system prompt 跳过动态段 → system 模式在 custom 下不发
  （改用 user-suffix 模式兼容）；workflow actor / 子代理不主动注入；
  guide/steer 插话不追加（system 模式下策略持续生效）；compact 与策略
  解耦（策略不在历史里，不随摘要丢失/重复）；模型切换绑定实际请求模型，
  切换后自动启停，旧会话增量迁移不回写历史。
- 长期演进（Phase 2+，未实施）：配置规范化为 `properties.modelInstructions`
  （新字段优先、显式空禁用不回退、两字段同存不拼接）；提示文本按完成质量
  优化，不机械追求最少 tokens。

## 接口

- `buildModelInstructionsSection(promptSuffix)`（`context/dynamic-sections.ts`）
  与 `applyModelPromptSuffix(input, model)`（`runtime/helpers/prompt-suffix.ts`）。
- 所有者：`packages/shared` 定义 → `packages/provider` 解析 →
  CLI/runtime 生效决策 → builder 唯一写入 system；UI 只读投影。
- UI：工具栏徽章表示当前有效策略（`resolvePromptSuffix`，有配置即显示）；
  气泡下尾巴块仅在 user-suffix 模式的实际追加消息出现
  （`resolveMessagePromptSuffix`）。

## 验收场景

1. system 模式 + muse：system[2] 末尾含 `# Model Instructions`，user
   history 无尾巴；切其他模型该段消失。
2. user-suffix 模式：每条 real_user 带一份尾巴，guide 插话不带；
   持久化与气泡为原文；重发不重复。
3. custom system prompt + system 模式：无 Model Instructions 段；
   改 user-suffix 后消息带尾巴。
4. 模型切换：切换后轮次按新模型判定，历史不变。
5. compact 后：system 模式策略仍在 system[2]，不重复出现在历史。
