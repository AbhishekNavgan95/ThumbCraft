import { z } from "zod";
import {
  buildJudgeUserPrompt,
  judgeResponseJsonSchema,
  loadJudgeRubricPreamble,
  resolveJudgeRules,
} from "./judge-rubric.js";
import { evaluateJudgeThresholds } from "./judge-thresholds.js";
import type { EvalJudgeConfig } from "./env.js";
import { mimeForFormat } from "./image.js";
import type { ImageFormat } from "./types.js";
import type {
  CaseLlmJudgeResult,
  EvalCase,
  LlmJudgeModelOutput,
  ReviewDimensionKey,
} from "./types.js";
import { REVIEW_DIMENSION_KEYS, type ReviewScore } from "./types.js";

export class LlmJudgeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LlmJudgeError";
  }
}

const dimensionOutputSchema = z.object({
  score: z.union([
    z.literal("na"),
    z.number().int().min(1).max(5),
  ]),
  notes: z.string().optional(),
});

const judgeOutputSchema = z.object({
  verdict: z.enum(["pass", "fail"]),
  summary: z.string(),
  issues: z.array(z.string()),
  dimensions: z.object(
    Object.fromEntries(
      REVIEW_DIMENSION_KEYS.map((key) => [key, dimensionOutputSchema]),
    ) as Record<ReviewDimensionKey, typeof dimensionOutputSchema>,
  ),
});

function normalizeScore(raw: unknown): ReviewScore {
  if (raw === "na" || raw === "N/A") return "na";
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1 && raw <= 5) {
    return raw as ReviewScore;
  }
  if (typeof raw === "string" && /^[1-5]$/.test(raw.trim())) {
    return Number(raw) as ReviewScore;
  }
  throw new LlmJudgeError(`Invalid dimension score: ${String(raw)}`);
}

export function parseJudgeModelOutput(raw: unknown): LlmJudgeModelOutput {
  const parsed = judgeOutputSchema.safeParse(raw);
  if (!parsed.success) {
    throw new LlmJudgeError(
      `Judge response JSON did not match schema: ${parsed.error.message}`,
    );
  }
  const dimensions = {} as LlmJudgeModelOutput["dimensions"];
  for (const key of REVIEW_DIMENSION_KEYS) {
    const entry = parsed.data.dimensions[key];
    dimensions[key] = {
      score: normalizeScore(entry.score),
      ...(entry.notes ? { notes: entry.notes } : {}),
    };
  }
  return {
    verdict: parsed.data.verdict,
    summary: parsed.data.summary,
    issues: parsed.data.issues,
    dimensions,
  };
}

function guessMime(buffer: Buffer, format: ImageFormat | null): string {
  if (format) return mimeForFormat(format);
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return "image/png";
  }
  return "image/png";
}

export interface JudgeImageInput {
  label: string;
  buffer: Buffer;
  mimeType: string;
}

export interface OpenAiJudgeClient {
  judgeImages(params: {
    systemPrompt: string;
    userPrompt: string;
    images: JudgeImageInput[];
    jsonSchema: Record<string, unknown>;
  }): Promise<unknown>;
}

export function createOpenAiJudgeClient(
  config: EvalJudgeConfig,
  fetchImpl: typeof fetch = fetch,
): OpenAiJudgeClient {
  return {
    async judgeImages(params) {
      const content: Array<
        | { type: "text"; text: string }
        | { type: "image_url"; image_url: { url: string; detail: "low" | "high" | "auto" } }
      > = [{ type: "text", text: params.userPrompt }];
      for (const image of params.images) {
        const base64 = image.buffer.toString("base64");
        const url = `data:${image.mimeType};base64,${base64}`;
        content.push({
          type: "image_url",
          image_url: { url, detail: "low" },
        });
        content.push({
          type: "text",
          text: `(Image: ${image.label})`,
        });
      }

      const body = {
        model: config.model,
        temperature: 0.1,
        response_format: {
          type: "json_schema",
          json_schema: {
            name: "thumbnail_eval_judge",
            strict: true,
            schema: params.jsonSchema,
          },
        },
        messages: [
          { role: "system", content: params.systemPrompt },
          { role: "user", content },
        ],
      };

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), config.timeoutMs);
      try {
        const response = await fetchImpl(`${config.baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${config.apiKey}`,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        const text = await response.text();
        if (!response.ok) {
          throw new LlmJudgeError(
            `OpenAI judge request failed (${response.status}): ${text.slice(0, 500)}`,
          );
        }
        let payload: unknown;
        try {
          payload = JSON.parse(text);
        } catch {
          throw new LlmJudgeError("OpenAI judge response was not valid JSON");
        }
        const message = (payload as { choices?: Array<{ message?: { content?: string } }> })
          .choices?.[0]?.message?.content;
        if (!message || typeof message !== "string") {
          throw new LlmJudgeError("OpenAI judge response missing message content");
        }
        try {
          return JSON.parse(message);
        } catch {
          throw new LlmJudgeError("OpenAI judge message content was not valid JSON");
        }
      } catch (error) {
        if (error instanceof LlmJudgeError) throw error;
        if (error instanceof Error && error.name === "AbortError") {
          throw new LlmJudgeError(`OpenAI judge timed out after ${config.timeoutMs}ms`);
        }
        throw new LlmJudgeError(
          error instanceof Error ? error.message : String(error),
        );
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export function skippedJudgeResult(model: string, provider: string, nowIso: string): CaseLlmJudgeResult {
  return {
    status: "skipped",
    passed: true,
    model,
    provider,
    judgedAt: nowIso,
    durationMs: 0,
    failureReasons: [],
    output: null,
    error: null,
    rules: null,
  };
}

export function notRunJudgeResult(model: string, provider: string, nowIso: string): CaseLlmJudgeResult {
  return {
    status: "not_run",
    passed: true,
    model,
    provider,
    judgedAt: nowIso,
    durationMs: 0,
    failureReasons: [],
    output: null,
    error: null,
    rules: null,
  };
}

export async function judgeCaseImage(params: {
  repoRoot: string;
  caseDef: EvalCase;
  judgeConfig: EvalJudgeConfig;
  globalJudgeEnabled: boolean;
  generatedImage: Buffer;
  generatedMimeType: string;
  referenceImage?: JudgeImageInput | null;
  client?: OpenAiJudgeClient;
  fetchImpl?: typeof fetch;
  now?: () => number;
}): Promise<CaseLlmJudgeResult> {
  const now = params.now ?? Date.now;
  const started = now();
  const judgedAt = new Date(started).toISOString();
  const { judgeConfig } = params;
  const rules = resolveJudgeRules(params.caseDef, params.globalJudgeEnabled);

  if (!rules.enabled) {
    return skippedJudgeResult(judgeConfig.model, judgeConfig.provider, judgedAt);
  }

  const client =
    params.client ??
    createOpenAiJudgeClient(judgeConfig, params.fetchImpl ?? fetch);

  try {
    const preamble = loadJudgeRubricPreamble(params.repoRoot);
    const userPrompt = buildJudgeUserPrompt(params.caseDef, rules);
    const images: JudgeImageInput[] = [
      {
        label: "generated_thumbnail",
        buffer: params.generatedImage,
        mimeType: params.generatedMimeType,
      },
    ];
    if (params.referenceImage) {
      images.push(params.referenceImage);
    }

    const raw = await client.judgeImages({
      systemPrompt: preamble,
      userPrompt,
      images,
      jsonSchema: judgeResponseJsonSchema(),
    });
    const output = parseJudgeModelOutput(raw);
    const threshold = evaluateJudgeThresholds(output, rules);
    const durationMs = Math.max(0, now() - started);

    return {
      status: threshold.passed ? "passed" : "failed",
      passed: threshold.passed,
      model: judgeConfig.model,
      provider: judgeConfig.provider,
      judgedAt,
      durationMs,
      failureReasons: threshold.failureReasons,
      output,
      error: null,
      rules: {
        minOverall: rules.minOverall,
        minScores: { ...rules.minScores },
        requiredPassDimensions: [...rules.requiredPassDimensions],
      },
    };
  } catch (error) {
    const durationMs = Math.max(0, now() - started);
    const message = error instanceof Error ? error.message : String(error);
    return {
      status: "error",
      passed: false,
      model: judgeConfig.model,
      provider: judgeConfig.provider,
      judgedAt,
      durationMs,
      failureReasons: [`llm_judge: ${message}`],
      output: null,
      error: message,
      rules: {
        minOverall: rules.minOverall,
        minScores: { ...rules.minScores },
        requiredPassDimensions: [...rules.requiredPassDimensions],
      },
    };
  }
}

export function mimeTypeForJudge(
  buffer: Buffer,
  format: ImageFormat | null,
  contentType: string | null,
): string {
  if (contentType && contentType.startsWith("image/")) return contentType.split(";")[0]!.trim();
  return guessMime(buffer, format);
}