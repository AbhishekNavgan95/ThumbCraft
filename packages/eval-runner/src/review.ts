import { z } from "zod";
import {
  loadStoredRun,
  reviewsPath,
  saveRunSummary,
  writeJsonFile,
} from "./store.js";
import {
  REVIEW_DIMENSION_KEYS,
  type ManualReview,
  type ReviewDimension,
  type ReviewDimensionKey,
  type ReviewFile,
  type ReviewInput,
  type ReviewScore,
  type ReviewVerdict,
  type RunSummary,
} from "./types.js";

export class ReviewError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReviewError";
  }
}

export const REVIEW_DIMENSION_LABELS: Record<ReviewDimensionKey, string> = {
  promptAdherence: "Prompt adherence",
  composition: "Composition",
  visualQuality: "Visual quality",
  textAccuracy: "Text accuracy",
  faceEmphasis: "Face emphasis",
  overallSuitability: "Overall suitability",
};

const dimensionKeyLookup = new Map<string, ReviewDimensionKey>(
  REVIEW_DIMENSION_KEYS.map((key) => [key.toLowerCase(), key]),
);

export function normalizeDimensionKey(raw: string): ReviewDimensionKey {
  const compact = raw.trim().toLowerCase().replace(/[\s_-]+/g, "");
  const found = dimensionKeyLookup.get(compact);
  if (!found) {
    throw new ReviewError(
      `Unknown review dimension "${raw}". Valid dimensions: ${REVIEW_DIMENSION_KEYS.join(", ")}`,
    );
  }
  return found;
}

export function parseReviewScore(raw: string | number): ReviewScore {
  if (typeof raw === "number") {
    if (Number.isInteger(raw) && raw >= 1 && raw <= 5) {
      return raw as ReviewScore;
    }
    throw new ReviewError(`Score must be 1-5 or "na", received ${raw}`);
  }
  const value = raw.trim().toLowerCase();
  if (value === "" || value === "na" || value === "n/a" || value === "-") {
    return "na";
  }
  if (/^[1-5]$/.test(value)) {
    return Number(value) as ReviewScore;
  }
  throw new ReviewError(`Score must be 1-5 or "na", received "${raw}"`);
}

export function parseVerdict(raw: string): ReviewVerdict {
  const value = raw.trim().toLowerCase();
  if (value === "pass" || value === "passed" || value === "p" || value === "yes") {
    return "pass";
  }
  if (value === "fail" || value === "failed" || value === "f" || value === "no") {
    return "fail";
  }
  throw new ReviewError(`Verdict must be "pass" or "fail", received "${raw}"`);
}

function parseAssignment(raw: string): { key: string; value: string } {
  const index = raw.indexOf("=");
  if (index <= 0 || index === raw.length - 1) {
    throw new ReviewError(
      `Expected <dimension>=<value>, received "${raw}"`,
    );
  }
  return {
    key: raw.slice(0, index).trim(),
    value: raw.slice(index + 1).trim(),
  };
}

/**
 * Parses repeated `--score dim=value` and comma-separated `--scores a=1,b=2`
 * specs. Later assignments override earlier ones.
 */
export function parseScoreAssignments(
  specs: string[],
): Partial<Record<ReviewDimensionKey, ReviewScore>> {
  const result: Partial<Record<ReviewDimensionKey, ReviewScore>> = {};
  for (const spec of specs) {
    const parts = spec.includes(",") ? spec.split(",") : [spec];
    for (const part of parts) {
      if (part.trim() === "") continue;
      const { key, value } = parseAssignment(part);
      const dimension = normalizeDimensionKey(key);
      result[dimension] = parseReviewScore(value);
    }
  }
  return result;
}

export function parseDimensionNotes(
  specs: string[],
): Partial<Record<ReviewDimensionKey, string>> {
  const result: Partial<Record<ReviewDimensionKey, string>> = {};
  for (const spec of specs) {
    if (spec.trim() === "") continue;
    const { key, value } = parseAssignment(spec);
    const dimension = normalizeDimensionKey(key);
    if (value.length > 2000) {
      throw new ReviewError(
        `Dimension note for ${dimension} exceeds 2000 characters`,
      );
    }
    result[dimension] = value;
  }
  return result;
}

const reviewScoreSchema = z.union([
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
  z.literal(5),
  z.literal("na"),
]);

const reviewDimensionSchema = z.object({
  score: reviewScoreSchema,
  notes: z.string().max(2000).optional(),
});

const dimensionsSchema = z.object({
  promptAdherence: reviewDimensionSchema,
  composition: reviewDimensionSchema,
  visualQuality: reviewDimensionSchema,
  textAccuracy: reviewDimensionSchema,
  faceEmphasis: reviewDimensionSchema,
  overallSuitability: reviewDimensionSchema,
});

const manualReviewSchema = z.object({
  reviewer: z.string().trim().min(1, "Reviewer is required").max(100),
  verdict: z.enum(["pass", "fail"]),
  dimensions: dimensionsSchema,
  notes: z.string().max(4000).optional(),
});

function normalizeDimensionValue(
  raw: ReviewScore | ReviewDimension | undefined,
  dimension: ReviewDimensionKey,
): ReviewDimension {
  if (raw === undefined) return { score: "na" };
  if (typeof raw === "object" && raw !== null) {
    const score = parseReviewScore(raw.score);
    if (raw.notes !== undefined && typeof raw.notes !== "string") {
      throw new ReviewError(`Notes for ${dimension} must be a string`);
    }
    const notes = raw.notes?.trim();
    if (notes && notes.length > 2000) {
      throw new ReviewError(`Notes for ${dimension} exceed 2000 characters`);
    }
    return notes ? { score, notes } : { score };
  }
  return { score: parseReviewScore(raw) };
}

export function buildManualReview(
  caseId: string,
  input: ReviewInput,
  now: Date = new Date(),
): ManualReview {
  const dimensions = {} as Record<ReviewDimensionKey, ReviewDimension>;
  for (const dimension of REVIEW_DIMENSION_KEYS) {
    dimensions[dimension] = normalizeDimensionValue(
      input.dimensions?.[dimension],
      dimension,
    );
  }
  const parsed = manualReviewSchema.safeParse({
    reviewer: input.reviewer,
    verdict: input.verdict,
    dimensions,
    notes: input.notes ?? "",
  });
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new ReviewError(`Invalid manual review: ${detail}`);
  }
  return {
    caseId,
    reviewer: parsed.data.reviewer,
    reviewedAt: now.toISOString(),
    verdict: parsed.data.verdict,
    dimensions: parsed.data.dimensions,
    notes: parsed.data.notes?.trim() ?? "",
  };
}

export interface RecordManualReviewParams {
  resultsDir: string;
  runId: string;
  caseId: string;
  input: ReviewInput;
  now?: Date;
}

export interface RecordManualReviewResult {
  runId: string;
  review: ManualReview;
  summary: RunSummary;
  reviewsFile: ReviewFile;
  reviewsPath: string;
  summaryJsonPath: string;
  summaryMarkdownPath: string;
}

export function recordManualReview(
  params: RecordManualReviewParams,
): RecordManualReviewResult {
  const { resultsDir, runId, caseId, input } = params;
  const now = params.now ?? new Date();
  const stored = loadStoredRun(resultsDir, runId);
  const result = stored.results.find((item) => item.caseId === caseId);
  if (!result) {
    const available = stored.results.map((item) => item.caseId).join(", ");
    throw new ReviewError(
      `Case "${caseId}" was not executed in run "${stored.runId}". Executed cases: ${available || "(none)"}`,
    );
  }

  const review = buildManualReview(caseId, input, now);
  const existing: ReviewFile = stored.reviews ?? {
    schemaVersion: 1,
    runId: stored.runId,
    updatedAt: now.toISOString(),
    reviews: {},
  };
  const reviewsFile: ReviewFile = {
    schemaVersion: 1,
    runId: stored.runId,
    updatedAt: now.toISOString(),
    reviews: {
      ...existing.reviews,
      [caseId]: review,
    },
  };

  const path = reviewsPath(resultsDir, stored.runId);
  writeJsonFile(path, reviewsFile);
  const summary = saveRunSummary({
    resultsDir,
    metadata: stored.metadata,
    results: stored.results,
    reviews: reviewsFile,
    generatedAt: now.toISOString(),
  });

  return {
    runId: stored.runId,
    review,
    summary,
    reviewsFile,
    reviewsPath: path,
    summaryJsonPath: `${stored.runDir}/summary.json`,
    summaryMarkdownPath: `${stored.runDir}/summary.md`,
  };
}

export interface ReviewPrompter {
  ask(question: string): Promise<string>;
}

/**
 * Interactive fallback for terminals. Only invoked by the CLI when required
 * flags are missing and stdin/stdout are a TTY.
 */
export async function collectInteractiveReviewInput(
  _caseId: string,
  prompter: ReviewPrompter,
): Promise<ReviewInput> {
  const reviewer = await prompter.ask("Reviewer name: ");
  if (!reviewer.trim()) {
    throw new ReviewError("Reviewer name is required");
  }

  let verdict: ReviewVerdict | null = null;
  while (verdict === null) {
    const raw = await prompter.ask("Verdict (pass/fail): ");
    try {
      verdict = parseVerdict(raw);
    } catch (error) {
      if (!(error instanceof ReviewError)) throw error;
      // Re-prompt on invalid input.
    }
  }

  const dimensions = {} as Record<ReviewDimensionKey, ReviewScore>;
  for (const dimension of REVIEW_DIMENSION_KEYS) {
    let score: ReviewScore | null = null;
    while (score === null) {
      const raw = await prompter.ask(
        `${REVIEW_DIMENSION_LABELS[dimension]} (1-5 or na) [na]: `,
      );
      try {
        score = parseReviewScore(raw);
      } catch (error) {
        if (!(error instanceof ReviewError)) throw error;
      }
    }
    dimensions[dimension] = score;
  }

  const notes = await prompter.ask("Overall notes (optional): ");

  return {
    reviewer: reviewer.trim(),
    verdict,
    dimensions,
    notes: notes.trim(),
  };
}
