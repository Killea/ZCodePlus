import { describe, expect, it } from "vitest";
import type { Model } from "@zcode/contracts";
import { applyModelPromptSuffix } from "../src/runtime/helpers/prompt-suffix.js";

const SUFFIX =
  "When implementing the code, please ensure it is complete and detailed. For testing, prioritize unit tests as much as possible. If testing with Playwright is feasible, be sure to conduct thorough testing, including simulating user interactions. Subject to project instructions and the system prompt where they conflict.";

function modelWithSuffix(promptSuffix?: string): Model {
  return {
    providerId: "new-provider",
    modelId: "muse-glimmer-1.5",
    properties: promptSuffix ? { promptSuffix } : ({} as Model["properties"]),
    optionSpecs: {},
    options: {},
    bind: () => modelWithSuffix(promptSuffix),
    generateText: async () => ({ finishReason: "stop", text: "" }),
    streamText: async function* () {},
  } as unknown as Model;
}

describe("applyModelPromptSuffix", () => {
  it("appends the suffix after a separator for a configured model", () => {
    expect(applyModelPromptSuffix("Fix the login bug", modelWithSuffix(SUFFIX))).toBe(
      `Fix the login bug\n\n---\n${SUFFIX}`,
    );
  });

  it("leaves input untouched when the model has no suffix or is absent", () => {
    expect(applyModelPromptSuffix("hello", modelWithSuffix())).toBe("hello");
    expect(applyModelPromptSuffix("hello", undefined)).toBe("hello");
  });

  it("does not append to blank or attachment-only input", () => {
    expect(applyModelPromptSuffix("", modelWithSuffix(SUFFIX))).toBe("");
    expect(applyModelPromptSuffix("   ", modelWithSuffix(SUFFIX))).toBe("   ");
  });

  it("does not duplicate an already-appended suffix on resend", () => {
    const once = applyModelPromptSuffix("hello", modelWithSuffix(SUFFIX));
    expect(applyModelPromptSuffix(once, modelWithSuffix(SUFFIX))).toBe(once);
  });

  it("treats a blank suffix as unset", () => {
    expect(applyModelPromptSuffix("hello", modelWithSuffix("  "))).toBe("hello");
  });
});
