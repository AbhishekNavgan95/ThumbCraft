import { describe, expect, it } from "vitest";
import { evaluateJudgeThresholds } from "./judge-thresholds.js";
import { parseJudgeModelOutput, type OpenAiJudgeClient } from "./llm-judge.js";
import { resolveJudgeRules } from "./judge-rubric.js";
import { makeCase } from "./test/helpers.js";
import type { LlmJudgeModelOutput } from "./types.js";

function sampleOutput(overrides: Partial<LlmJudgeModelOutput> = {}): LlmJudgeModelOutput {
  return {
    verdict: "pass",
    summary: "Good thumbnail",
    issues: [],
    dimensions: {
      promptAdherence: { score: 4 },
      composition: { score: 4 },
      visualQuality: { score: 4 },
      textAccuracy: { score: 4 },
      faceEmphasis: { score: "na" },
      overallSuitability: { score: 4 },
    },
    ...overrides,
  };
}

describe("parseJudgeModelOutput", () => {
  it("parses valid judge JSON", () => {
    const parsed = parseJudgeModelOutput({
      verdict: "pass",
      summary: "ok",
      issues: ["minor nit"],
      dimensions: {
        promptAdherence: { score: 5, notes: "clear" },
        composition: { score: 4 },
        visualQuality: { score: 4 },
        textAccuracy: { score: "na" },
        faceEmphasis: { score: "na" },
        overallSuitability: { score: 4 },
      },
    });
    expect(parsed.verdict).toBe("pass");
    expect(parsed.dimensions.promptAdherence.notes).toBe("clear");
  });
});

describe("evaluateJudgeThresholds", () => {
  it("fails when overall is below minOverall", () => {
    const rules = resolveJudgeRules(makeCase("c1"), true);
    const result = evaluateJudgeThresholds(
      sampleOutput({
        dimensions: {
          ...sampleOutput().dimensions,
          overallSuitability: { score: 2 },
        },
      }),
      rules,
    );
    expect(result.passed).toBe(false);
    expect(result.failureReasons.some((r) => r.includes("overallSuitability"))).toBe(
      true,
    );
  });
});

describe("resolveJudgeRules", () => {
  it("adds default textAccuracy threshold when includeText is Yes", () => {
    const rules = resolveJudgeRules(
      makeCase("text-case", {
        preferences: { includeText: "Yes" },
      }),
      true,
    );
    expect(rules.minScores.textAccuracy).toBe(3);
  });
});

export function createMockJudgeClient(
  output: unknown,
): OpenAiJudgeClient {
  return {
    async judgeImages() {
      return output;
    },
  };
}