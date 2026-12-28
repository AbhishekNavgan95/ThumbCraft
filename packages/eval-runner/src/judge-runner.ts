import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { EvalConfig } from "./env.js";
import { loadDataset } from "./dataset.js";
import { parseEvalCase } from "./schema.js";
import { readJsonFile } from "./store.js";
import {
  judgeCaseImage,
  mimeTypeForJudge,
  notRunJudgeResult,
  skippedJudgeResult,
  type OpenAiJudgeClient,
} from "./llm-judge.js";
import { computePromptFingerprint } from "./prompt-fingerprint.js";
import { applyOverallPass, inferStructuralPassed } from "./structural.js";
import {
  readCaseResults,
  readRunMetadata,
  saveRunSummary,
  writeCaseResult,
  writeJsonFile,
  readReviews,
  judgeResultPath,
  writeRunMetadata,
} from "./store.js";
import type {
  EvalCase,
  EvalCaseResult,
  EvalLogger,
  LlmJudgeFile,
  RunMetadata,
} from "./types.js";
import { JUDGE_RUBRIC_VERSION } from "./judge-rubric.js";

export interface RunJudgeOptions {
  config: EvalConfig;
  runId: string;
  caseIds?: string[];
  logger?: EvalLogger;
  client?: OpenAiJudgeClient;
  now?: () => number;
  fetchImpl?: typeof fetch;
}

export interface RunJudgeOutcome {
  runId: string;
  updated: number;
  metadata: RunMetadata;
  results: EvalCaseResult[];
}

const NOOP_LOGGER: EvalLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

function loadCaseDefFromRun(runDir: string, caseId: string): EvalCase | null {
  const snapshotPath = join(runDir, "inputs", "cases", `${caseId}.json`);
  if (!existsSync(snapshotPath)) return null;
  try {
    return parseEvalCase(readJsonFile(snapshotPath), snapshotPath);
  } catch {
    return null;
  }
}

function resolveLocalImagePath(
  runDir: string,
  result: EvalCaseResult,
): { path: string; buffer: Buffer } | null {
  const relative = result.image?.localPath;
  if (!relative) return null;
  const absolute = join(runDir, relative);
  if (!existsSync(absolute)) return null;
  return { path: absolute, buffer: readFileSync(absolute) };
}

function resolveReferenceBuffer(
  runDir: string,
  caseDef: EvalCase,
): { buffer: Buffer; mimeType: string; label: string } | null {
  const fixturesDir = join(runDir, "inputs", "fixtures", caseDef.id);
  if (!existsSync(fixturesDir)) return null;
  const names = readDirSafe(fixturesDir);
  if (names.length === 0) return null;
  const fileName = names[0]!;
  const buffer = readFileSync(join(fixturesDir, fileName));
  const lower = fileName.toLowerCase();
  const mimeType = lower.endsWith(".png")
    ? "image/png"
    : lower.endsWith(".jpg") || lower.endsWith(".jpeg")
      ? "image/jpeg"
      : lower.endsWith(".webp")
        ? "image/webp"
        : "image/png";
  return { buffer, mimeType, label: `reference_${basename(fileName)}` };
}

function readDirSafe(dir: string): string[] {
  try {
    return readdirSync(dir).filter((name) => !name.startsWith("."));
  } catch {
    return [];
  }
}

function writeJudgeArtifact(params: {
  resultsDir: string;
  runId: string;
  caseId: string;
  fingerprint: ReturnType<typeof computePromptFingerprint> | null;
  judge: NonNullable<EvalCaseResult["judge"]>;
}): void {
  const file: LlmJudgeFile = {
    schemaVersion: 1,
    runId: params.runId,
    caseId: params.caseId,
    fingerprint: params.fingerprint,
    judge: params.judge,
  };
  writeJsonFile(judgeResultPath(params.resultsDir, params.runId, params.caseId), file);
}

export async function runJudgeForStoredRun(
  options: RunJudgeOptions,
): Promise<RunJudgeOutcome> {
  const logger = options.logger ?? NOOP_LOGGER;
  const now = options.now ?? Date.now;
  const { config, runId } = options;
  const metadata = readRunMetadata(config.resultsDir, runId);
  const results = readCaseResults(config.resultsDir, metadata);
  const runDir = join(config.resultsDir, runId);
  const reviews = readReviews(config.resultsDir, runId);

  let fingerprint: ReturnType<typeof computePromptFingerprint> | null = null;
  try {
    fingerprint = computePromptFingerprint(config.repoRoot);
    metadata.promptFingerprint = fingerprint;
  } catch (error) {
    logger.warn("Could not compute prompt fingerprint", {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  const judgePipelineEnabled =
    config.judge.enabled && !config.structuralOnly && Boolean(config.judge.apiKey);
  metadata.llmJudge = judgePipelineEnabled
    ? {
        enabled: true,
        provider: config.judge.provider,
        model: config.judge.model,
        rubricVersion: JUDGE_RUBRIC_VERSION,
      }
    : metadata.llmJudge;

  const filter = options.caseIds ? new Set(options.caseIds) : null;
  let updated = 0;

  for (const result of results) {
    if (filter && !filter.has(result.caseId)) continue;

    const caseDef =
      loadCaseDefFromRun(runDir, result.caseId) ??
      loadDataset(config.datasetPath).cases.find((item) => item.id === result.caseId) ??
      null;

    const judgedAt = new Date(now()).toISOString();
    if (!judgePipelineEnabled) {
      result.judge = skippedJudgeResult(
        config.judge.model,
        config.judge.provider,
        judgedAt,
      );
      applyOverallPass(result, false);
      writeCaseResult(config.resultsDir, result);
      updated += 1;
      continue;
    }

    const structural = inferStructuralPassed(result);
    result.structuralPassed = structural;

    if (!structural) {
      result.judge = notRunJudgeResult(
        config.judge.model,
        config.judge.provider,
        judgedAt,
      );
      applyOverallPass(result, judgePipelineEnabled);
      writeCaseResult(config.resultsDir, result);
      writeJudgeArtifact({
        resultsDir: config.resultsDir,
        runId,
        caseId: result.caseId,
        fingerprint,
        judge: result.judge,
      });
      updated += 1;
      continue;
    }

    const imageFile = resolveLocalImagePath(runDir, result);
    if (!imageFile) {
      result.judge = {
        status: "error",
        passed: false,
        model: config.judge.model,
        provider: config.judge.provider,
        judgedAt,
        durationMs: 0,
        failureReasons: ["llm_judge: generated image file missing on disk"],
        output: null,
        error: "generated image file missing on disk",
        rules: null,
      };
      applyOverallPass(result, judgePipelineEnabled);
      writeCaseResult(config.resultsDir, result);
      writeJudgeArtifact({
        resultsDir: config.resultsDir,
        runId,
        caseId: result.caseId,
        fingerprint,
        judge: result.judge,
      });
      updated += 1;
      continue;
    }

    if (!caseDef) {
      result.judge = {
        status: "error",
        passed: false,
        model: config.judge.model,
        provider: config.judge.provider,
        judgedAt,
        durationMs: 0,
        failureReasons: ["llm_judge: case definition not found for rubric"],
        output: null,
        error: "case definition not found",
        rules: null,
      };
      applyOverallPass(result, judgePipelineEnabled);
      writeCaseResult(config.resultsDir, result);
      updated += 1;
      continue;
    }

    const ref = resolveReferenceBuffer(runDir, caseDef);
  const judgeResult = await judgeCaseImage({
      repoRoot: config.repoRoot,
      caseDef,
      judgeConfig: config.judge,
      globalJudgeEnabled: true,
      generatedImage: imageFile.buffer,
      generatedMimeType: mimeTypeForJudge(
        imageFile.buffer,
        result.image?.format ?? null,
        result.image?.contentType ?? null,
      ),
      ...(ref
        ? {
            referenceImage: {
              label: ref.label,
              buffer: ref.buffer,
              mimeType: ref.mimeType,
            },
          }
        : {}),
      client: options.client,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      now,
    });

    result.judge = judgeResult;
    applyOverallPass(result, judgePipelineEnabled);
    writeCaseResult(config.resultsDir, result);
    writeJudgeArtifact({
      resultsDir: config.resultsDir,
      runId,
      caseId: result.caseId,
      fingerprint,
      judge: judgeResult,
    });
    logger.info(
      `[${result.caseId}] judge ${judgeResult.status} (${judgeResult.durationMs}ms)`,
    );
    updated += 1;
  }

  writeRunMetadata(config.resultsDir, metadata);
  saveRunSummary({
    resultsDir: config.resultsDir,
    metadata,
    results,
    reviews,
    generatedAt: new Date(now()).toISOString(),
  });

  return { runId, updated, metadata, results };
}

export function isJudgeActive(config: EvalConfig): boolean {
  return (
    config.judge.enabled &&
    !config.structuralOnly &&
    config.judge.apiKey !== null &&
    config.judge.apiKey.length > 0
  );
}