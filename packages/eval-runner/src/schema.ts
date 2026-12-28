import { z } from "zod";
import {
  IMAGE_FORMATS,
  REVIEW_DIMENSION_KEYS,
  type DatasetManifest,
  type EvalCase,
} from "./types.js";

export class EvalDatasetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EvalDatasetError";
  }
}

const slugSchema = z
  .string()
  .min(1)
  .max(80)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "must be lowercase kebab-case");

const aspectRatioSchema = z
  .string()
  .regex(/^[1-9]\d*:[1-9]\d*$/, "must look like 16:9 or 1:1");

const nonBlankString = (max?: number) => {
  const schema = max !== undefined ? z.string().max(max) : z.string();
  return schema.refine((value) => value.trim().length > 0, {
    message: "must not be blank",
  });
};

export const datasetManifestSchema = z.object({
  schemaVersion: z.literal(1),
  name: nonBlankString(80),
  title: nonBlankString(200).optional(),
  description: nonBlankString(2000).optional(),
  casesDir: nonBlankString(200),
});

const reviewDimensionKeySchema = z.enum(
  REVIEW_DIMENSION_KEYS as unknown as [string, ...string[]],
);

export const llmJudgeRulesSchema = z.object({
  enabled: z.boolean().optional(),
  minOverall: z.number().int().min(1).max(5).optional(),
  minScores: z
    .record(reviewDimensionKeySchema, z.number().int().min(1).max(5))
    .optional(),
  requiredPassDimensions: z.array(reviewDimensionKeySchema).optional(),
  extraCriteria: z.array(nonBlankString(500)).optional(),
});

export const validationRulesSchema = z.object({
  expectedJobStatus: nonBlankString(40).default("captured"),
  expectedMessageStatus: nonBlankString(40).default("completed"),
  requireImageUrl: z.boolean().default(true),
  minBytes: z.number().int().min(0).default(1),
  requireDecodableImage: z.boolean().default(true),
  allowedFormats: z.array(z.enum(IMAGE_FORMATS)).min(1).optional(),
  minWidth: z.number().int().positive().optional(),
  minHeight: z.number().int().positive().optional(),
  aspectRatioTolerance: z.number().min(0).max(10).default(0.08),
  maxLatencyMs: z.number().int().positive().optional(),
});

export const caseSchema = z.object({
  id: slugSchema,
  title: nonBlankString(200).optional(),
  category: slugSchema,
  prompt: nonBlankString(4000),
  enhancedPrompt: nonBlankString(4000).optional(),
  usedEnhancedPrompt: z.boolean().optional(),
  preferences: z
    .record(z.union([z.string().min(1), z.boolean()]))
    .default({}),
  model: z.object({
    providerModelId: nonBlankString(120),
  }),
  aspectRatio: aspectRatioSchema,
  resolution: nonBlankString(40),
  referenceImage: nonBlankString(500).optional(),
  continueFrom: nonBlankString(80).optional(),
  validation: validationRulesSchema.default({}),
  manualReview: z
    .object({
      notes: z.array(nonBlankString(1000)).default([]),
    })
    .optional(),
  llmJudge: llmJudgeRulesSchema.optional(),
});

export function formatZodIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
      return `${path}: ${issue.message}`;
    })
    .join("; ");
}

export function parseDatasetManifest(
  raw: unknown,
  source = "dataset manifest",
): DatasetManifest {
  const parsed = datasetManifestSchema.safeParse(raw);
  if (!parsed.success) {
    throw new EvalDatasetError(
      `Invalid ${source}: ${formatZodIssues(parsed.error)}`,
    );
  }
  return parsed.data;
}

export function parseEvalCase(raw: unknown, source: string): EvalCase {
  const parsed = caseSchema.safeParse(raw);
  if (!parsed.success) {
    throw new EvalDatasetError(
      `Invalid eval case ${source}: ${formatZodIssues(parsed.error)}`,
    );
  }
  if (parsed.data.continueFrom === parsed.data.id) {
    throw new EvalDatasetError(
      `Invalid eval case ${source}: continueFrom cannot reference itself`,
    );
  }
  return parsed.data as EvalCase;
}
