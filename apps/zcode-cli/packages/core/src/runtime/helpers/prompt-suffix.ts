import type { Model } from "@zcode/contracts";

/**
 * 逐模型 prompt 尾巴：模型配置了 `properties.promptSuffix` 时，每条新的
 * real_user 任务消息在模型可见历史中追加此文本。只改模型可见的 input，
 * 不进持久化展示（displayInput 保持原文），见
 * apps/zcode-cli/docs/design/v2/loop/prompt-suffix.md。
 */
export function applyModelPromptSuffix(input: string, model: Model | undefined): string {
  const suffix = model?.properties.promptSuffix?.trim();
  if (!suffix || input.trim() === "" || input.endsWith(suffix)) return input;
  return `${input}\n\n---\n${suffix}`;
}
