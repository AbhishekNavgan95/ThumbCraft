import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CaseLlmJudgeRules, EvalCase } from "./types.js";
import { REVIEW_DIMENSION_KEYS, type ReviewDimensionKey } from "./types.js";

export const JUDGE_RUBRIC_VERSION = 1;

const PREAMBLE_REL = join("evals", "judge-rubric-preamble.md");

export function loadJudgeRubricPreamble(repoRoot: string): string {
  const path = join(repoRoot, PREAMBLE_REL);
  if (!existsSync(path)) {
    return "You are an expert thumbnail image evaluator. Score the image on prompt adherence, composition, visual quality, text accuracy, face emphasis, and overall suitability (1-5). Respond with JSON only.";
  }
  return readFileSync(path, "utf8").trim();
}

export interface ResolvedJudgeRules {
  enabled: boolean;
  minOverall: number;
  minScores: Partial<Record<ReviewDimensionKey, number>>;
  requiredPassDimensions: ReviewDimensionKey[];
  extraCriteria: string[];
}

function preferenceValue(
  preferences: Record<string, string | boolean>,
  key: string,
): string | null {
  const raw = preferences[key];
  if (raw === undefined) return null;
  if (typeof raw === "boolean") return raw ? "Yes" : "No";
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function resolveJudgeRules(
  caseDef: EvalCase,
  globalEnabled: boolean,
): ResolvedJudgeRules {
  const caseRules: CaseLlmJudgeRules | undefined = caseDef.llmJudge;
  const enabled =
    caseRules?.enabled === false
      ? false
      : caseRules?.enabled === true
        ? true
        : globalEnabled;

  const minScores: Partial<Record<ReviewDimensionKey, number>> = {
    ...(caseRules?.minScores ?? {}),
  };
  const includeText = preferenceValue(caseDef.preferences, "includeText");
  if (includeText === "Yes" && minScores.textAccuracy === undefined) {
    minScores.textAccuracy = 3;
  }
  const faceEmphasis = preferenceValue(caseDef.preferences, "faceEmphasis");
  if (
    faceEmphasis !== null &&
    faceEmphasis !== "None" &&
    minScores.faceEmphasis === undefined
  ) {
    minScores.faceEmphasis = 3;
  }

  return {
    enabled,
    minOverall: caseRules?.minOverall ?? 3,
    minScores,
    requiredPassDimensions: [...(caseRules?.requiredPassDimensions ?? [])],
    extraCriteria: [...(caseRules?.extraCriteria ?? [])],
  };
}

export function buildJudgeUserPrompt(caseDef: EvalCase, rules: ResolvedJudgeRules): string {
  const lines: string[] = [];
  lines.push(`Case ID: ${caseDef.id}`);
  if (caseDef.title) lines.push(`Title: ${caseDef.title}`);
  lines.push(`Category: ${caseDef.category}`);
  lines.push(`Aspect ratio: ${caseDef.aspectRatio}`);
  lines.push(`Resolution: ${caseDef.resolution}`);
  lines.push("");
  lines.push("## User prompt (main objective)");
  lines.push(caseDef.prompt);
  if (caseDef.enhancedPrompt && caseDef.usedEnhancedPrompt !== false) {
    lines.push("");
    lines.push("## Enhanced prompt used for generation");
    lines.push(caseDef.enhancedPrompt);
  }
  lines.push("");
  lines.push("## Style / preference modifiers (supporting only)");
  const prefEntries = Object.entries(caseDef.preferences).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  if (prefEntries.length === 0) {
    lines.push("(none)");
  } else {
    for (const [key, value] of prefEntries) {
      lines.push(`- ${key}: ${String(value)}`);
    }
  }
  if (caseDef.manualReview?.notes?.length) {
    lines.push("");
    lines.push("## Reviewer notes (rubric hints)");
    for (const note of caseDef.manualReview.notes) {
      lines.push(`- ${note}`);
    }
  }
  if (rules.extraCriteria.length > 0) {
    lines.push("");
    lines.push("## Additional criteria");
    for (const criterion of rules.extraCriteria) {
      lines.push(`- ${criterion}`);
    }
  }
  if (caseDef.referenceImage) {
    lines.push("");
    lines.push(
      "A **reference image** is attached (if present in the message). The generated thumbnail should respect edit/continuity intent when the case involves references.",
    );
  }
  lines.push("");
  lines.push(
    "The **generated thumbnail** is the primary image to score. Score all applicable dimensions and return JSON.",
  );
  return lines.join("\n");
}

export function judgeResponseJsonSchema(): Record<string, unknown> {
  return {
    type: "object",
    additionalProperties: false,
    required: ["verdict", "dimensions", "summary", "issues"],
    properties: {
      verdict: { type: "string", enum: ["pass", "fail"] },
      summary: { type: "string" },
      issues: {
        type: "array",
        items: { type: "string" },
      },
      dimensions: {
        type: "object",
        additionalProperties: false,
        required: [...REVIEW_DIMENSION_KEYS],
        properties: Object.fromEntries(
          REVIEW_DIMENSION_KEYS.map((key) => [
            key,
            {
              type: "object",
              additionalProperties: false,
              required: ["score"],
              properties: {
                score: {
                  anyOf: [
                    { type: "integer", minimum: 1, maximum: 5 },
                    { type: "string", enum: ["na"] },
                  ],
                },
                notes: { type: "string" },
              },
            },
          ]),
        ),
      },
    },
  };
}