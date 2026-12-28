import type { ResolvedJudgeRules } from "./judge-rubric.js";
import type { LlmJudgeModelOutput } from "./types.js";
import {
  REVIEW_DIMENSION_KEYS,
  type ReviewDimensionKey,
  type ReviewScore,
} from "./types.js";

export interface ThresholdEvaluation {
  passed: boolean;
  failureReasons: string[];
}

function numericScore(score: ReviewScore): number | null {
  if (score === "na") return null;
  return score;
}

export function evaluateJudgeThresholds(
  output: LlmJudgeModelOutput,
  rules: ResolvedJudgeRules,
): ThresholdEvaluation {
  const failureReasons: string[] = [];

  if (output.verdict === "fail") {
    failureReasons.push("llm_judge: model verdict fail");
  }

  const overall = numericScore(output.dimensions.overallSuitability.score);
  if (overall !== null && overall < rules.minOverall) {
    failureReasons.push(
      `llm_judge: overallSuitability ${overall} below minimum ${rules.minOverall}`,
    );
  }

  for (const key of REVIEW_DIMENSION_KEYS) {
    const min = rules.minScores[key];
    if (min === undefined) continue;
    const score = numericScore(output.dimensions[key].score);
    if (score !== null && score < min) {
      failureReasons.push(
        `llm_judge: ${key} score ${score} below minimum ${min}`,
      );
    }
  }

  for (const key of rules.requiredPassDimensions) {
    const score = numericScore(output.dimensions[key].score);
    if (score === null) {
      failureReasons.push(
        `llm_judge: required dimension ${key} is na but must be scored`,
      );
      continue;
    }
    if (score < 3) {
      failureReasons.push(
        `llm_judge: required dimension ${key} score ${score} below pass bar 3`,
      );
    }
  }

  return {
    passed: failureReasons.length === 0,
    failureReasons,
  };
}

export function dimensionKeysBelowMin(
  output: LlmJudgeModelOutput,
  rules: ResolvedJudgeRules,
): ReviewDimensionKey[] {
  const keys: ReviewDimensionKey[] = [];
  for (const key of REVIEW_DIMENSION_KEYS) {
    const min = rules.minScores[key];
    if (min === undefined) continue;
    const score = numericScore(output.dimensions[key].score);
    if (score !== null && score < min) keys.push(key);
  }
  return keys;
}