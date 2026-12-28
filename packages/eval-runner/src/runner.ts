import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { AccountPool, type AccountAllocator } from "./account-pool.js";
import {
  ApiError,
  HttpEvalClient,
  type EvalApiClient,
} from "./api-client.js";
import {
  createExecutionPlan,
  loadDataset,
  resolveReferenceFixturePath,
  type ExecutionPlan,
} from "./dataset.js";
import type { EvalConfig } from "./env.js";
import {
  decodeImage,
  extensionForFormat,
  formatFromFilename,
  formatFromMime,
  mimeForFormat,
} from "./image.js";
import { isJudgeActive } from "./judge-runner.js";
import {
  judgeCaseImage,
  mimeTypeForJudge,
  notRunJudgeResult,
  skippedJudgeResult,
} from "./llm-judge.js";
import { computePromptFingerprint, type PromptFingerprint } from "./prompt-fingerprint.js";
import { applyOverallPass } from "./structural.js";
import { JUDGE_RUBRIC_VERSION } from "./judge-rubric.js";
import { validationFailureReasons, validateCaseOutput } from "./validators.js";
import {
  judgeResultPath,
  saveRunSummary,
  snapshotRunInputs,
  writeCaseResult,
  writeRunMetadata,
  ensureRunDirectory,
  validateRunId,
  generateRunId,
  writeJsonFile,
} from "./store.js";
import type {
  CaseErrorInfo,
  CaseStage,
  DecodedImage,
  EvalCase,
  EvalCaseResult,
  EvalLogger,
  GenerateApiResponse,
  GenerateRequestPayload,
  ImageDownload,
  JobPollResponse,
  LoadedDataset,
  ModelSummary,
  RunMetadata,
  RunSummary,
  ValidationCheck,
} from "./types.js";
import { TOOL_NAME, TOOL_VERSION } from "./version.js";

export const TERMINAL_JOB_STATUSES = new Set(["captured", "failed", "released"]);

const NOOP_LOGGER: EvalLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

export interface RunEvalOptions {
  config: EvalConfig;
  api?: EvalApiClient;
  caseIds?: string[];
  runId?: string;
  modelIdOverride?: string | null;
  logger?: EvalLogger;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  fetchImpl?: typeof fetch;
  createId?: () => string;
  promptFingerprint?: PromptFingerprint | null;
}

export interface RunEvalOutcome {
  runId: string;
  runDir: string;
  metadata: RunMetadata;
  summary: RunSummary;
  results: EvalCaseResult[];
}

interface ModelResolution {
  model: ModelSummary | null;
  error: string | null;
}

interface ExecuteCaseContext {
  config: EvalConfig;
  runId: string;
  runDir: string;
  dataset: LoadedDataset;
  caseDef: EvalCase;
  plan: ExecutionPlan;
  descendants: string[];
  resolvedModel: ModelResolution;
  pool: AccountAllocator;
  api: EvalApiClient;
  coinCost: number;
  resultsByCaseId: Map<string, EvalCaseResult>;
  pollIntervalMs: number;
  pollTimeoutMs: number;
  maxConsecutivePollErrors: number;
  promptFingerprint: PromptFingerprint | null;
  fetchImpl?: typeof fetch;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  createId: () => string;
  logger: EvalLogger;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isoAt(now: () => number): string {
  return new Date(now()).toISOString();
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function normalizeApiError(error: unknown): { message: string; code?: string; statusCode?: number } {
  if (error instanceof ApiError) {
    return {
      message: error.message,
      ...(error.code ? { code: error.code } : {}),
      ...(error.status !== null ? { statusCode: error.status } : {}),
    };
  }
  return { message: errorMessage(error) };
}

function allDescendants(plan: ExecutionPlan): Map<string, string[]> {
  const memo = new Map<string, string[]>();
  const visit = (id: string): string[] => {
    const existing = memo.get(id);
    if (existing) return existing;
    const collected: string[] = [];
    const seen = new Set<string>();
    const walk = (nodeId: string): void => {
      for (const child of plan.childrenByCase.get(nodeId) ?? []) {
        if (seen.has(child)) continue;
        seen.add(child);
        collected.push(child);
        walk(child);
      }
    };
    walk(id);
    memo.set(id, collected);
    return collected;
  };
  for (const item of plan.ordered) visit(item.id);
  return memo;
}

function createMetadata(params: {
  runId: string;
  createdAt: string;
  dataset: LoadedDataset;
  plan: ExecutionPlan;
  config: EvalConfig;
  modelIdOverride: string | null;
  now: () => number;
}): RunMetadata {
  const { runId, createdAt, dataset, plan, config, modelIdOverride } = params;
  return {
    schemaVersion: 1,
    kind: "thumbcraft-eval-run",
    runId,
    createdAt,
    finishedAt: null,
    durationMs: null,
    status: "running",
    error: null,
    tool: { name: TOOL_NAME, version: TOOL_VERSION },
    environment: { node: process.version, platform: process.platform },
    dataset: {
      schemaVersion: dataset.manifest.schemaVersion,
      name: dataset.manifest.name,
      title: dataset.manifest.title ?? null,
      caseCount: dataset.cases.length,
      selectedCaseIds: plan.ordered
        .filter((item) => plan.targetedIds.has(item.id))
        .map((item) => item.id),
      executedCaseIds: [],
    },
    api: {
      baseUrl: config.apiBaseUrl,
      authMode: config.auth.mode,
    },
    options: {
      modelIdOverride,
      pollIntervalMs: config.pollIntervalMs,
      pollTimeoutMs: config.pollTimeoutMs,
      maxConsecutivePollErrors: config.maxConsecutivePollErrors,
      structuralOnly: config.structuralOnly,
    },
    promptFingerprint: null,
    llmJudge: isJudgeActive(config)
      ? {
          enabled: true,
          provider: config.judge.provider,
          model: config.judge.model,
          rubricVersion: JUDGE_RUBRIC_VERSION,
        }
      : null,
    accounts: [],
  };
}

function createBaseResult(params: {
  runId: string;
  caseDef: EvalCase;
  plan: ExecutionPlan;
  now: () => number;
}): EvalCaseResult {
  const { runId, caseDef, plan, now } = params;
  const startedAt = new Date(now()).toISOString();
  return {
    schemaVersion: 1,
    runId,
    caseId: caseDef.id,
    title: caseDef.title ?? null,
    category: caseDef.category,
    targeted: plan.targetedIds.has(caseDef.id),
    dependency: {
      continueFrom: caseDef.continueFrom ?? null,
      ancestors: [...(plan.ancestorsByCase.get(caseDef.id) ?? [])],
    },
    passed: false,
    structuralPassed: false,
    judge: null,
    failureReasons: [],
    validation: [],
    error: null,
    startedAt,
    finishedAt: startedAt,
    durationMs: 0,
    latencyMs: null,
    timings: {
      generateRequestMs: null,
      pollDurationMs: null,
      imageDownloadMs: null,
      pollCount: 0,
    },
    accountId: null,
    model: null,
    session: {
      id: null,
      sourceCaseId: caseDef.continueFrom ?? null,
      isFollowUp: Boolean(caseDef.continueFrom),
    },
    reference: null,
    request: null,
    response: null,
    job: null,
    message: null,
    image: null,
  };
}

function finishResult(result: EvalCaseResult, now: () => number): EvalCaseResult {
  const finished = now();
  const startedMs = Date.parse(result.startedAt);
  result.finishedAt = new Date(finished).toISOString();
  result.durationMs = Number.isFinite(startedMs)
    ? Math.max(0, finished - startedMs)
    : 0;
  return result;
}

function failBeforeExecution(
  result: EvalCaseResult,
  stage: CaseStage,
  message: string,
  now: () => number,
  extra?: { code?: string; statusCode?: number },
): EvalCaseResult {
  result.passed = false;
  result.error = {
    stage,
    message,
    ...(extra?.code ? { code: extra.code } : {}),
    ...(extra?.statusCode !== undefined ? { statusCode: extra.statusCode } : {}),
  } satisfies CaseErrorInfo;
  result.failureReasons = [`${stage}: ${message}`];
  return finishResult(result, now);
}

function normalizePollJob(response: JobPollResponse): NonNullable<EvalCaseResult["job"]> {
  return {
    status: response.job.status,
    error: response.job.error ?? null,
    completedAt: response.job.completedAt ?? null,
  };
}

function normalizePollMessage(
  response: JobPollResponse,
): NonNullable<EvalCaseResult["message"]> | null {
  const message = response.message;
  if (!message) return null;
  return {
    status: message.status ?? "",
    imageUrl: message.imageUrl ?? null,
    mimeType: message.mimeType ?? null,
    width: typeof message.width === "number" ? message.width : null,
    height: typeof message.height === "number" ? message.height : null,
    error: message.error ?? null,
    completedAt: message.completedAt ?? null,
  };
}

function applyValidation(params: {
  result: EvalCaseResult;
  caseDef: EvalCase;
  imageUrl: string | null;
  download: ImageDownload | null;
  decoded: DecodedImage | null;
  latencyMs: number | null;
}): void {
  const { result, caseDef, imageUrl, download, decoded, latencyMs } = params;
  const checks: ValidationCheck[] = validateCaseOutput({
    caseDef,
    job: result.job,
    message: result.message,
    imageUrl,
    download,
    decoded,
    latencyMs,
  });
  result.validation = checks;
  result.latencyMs = latencyMs;
  const validationReasons = validationFailureReasons(checks);
  const errorReasons = result.error
    ? [`${result.error.stage}: ${result.error.message}`]
    : [];
  result.failureReasons = [...errorReasons, ...validationReasons];
  result.structuralPassed =
    result.error === null && checks.length > 0 && checks.every((check) => check.pass);
  result.passed = result.structuralPassed;
}

async function runInlineCaseJudge(params: {
  config: EvalConfig;
  runId: string;
  runDir: string;
  caseDef: EvalCase;
  result: EvalCaseResult;
  referenceFixturePath: string | null;
  promptFingerprint: PromptFingerprint | null;
  fetchImpl?: typeof fetch;
  now: () => number;
}): Promise<void> {
  const { config, caseDef, result } = params;
  const judgedAt = new Date(params.now()).toISOString();
  const judgeActive = isJudgeActive(config);

  if (!judgeActive) {
    result.judge = skippedJudgeResult(
      config.judge.model,
      config.judge.provider,
      judgedAt,
    );
    applyOverallPass(result, false);
    return;
  }

  if (!result.structuralPassed) {
    result.judge = notRunJudgeResult(
      config.judge.model,
      config.judge.provider,
      judgedAt,
    );
    applyOverallPass(result, true);
    return;
  }

  const relative = result.image?.localPath;
  const buffer =
    relative && downloadBuffer(params.runDir, relative);
  if (!buffer) {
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
    applyOverallPass(result, true);
    return;
  }

  let referenceImage: { label: string; buffer: Buffer; mimeType: string } | null =
    null;
  if (params.referenceFixturePath) {
    const refBuffer = readFileSync(params.referenceFixturePath);
    const refName = basename(params.referenceFixturePath);
    referenceImage = {
      label: `reference_${refName}`,
      buffer: refBuffer,
      mimeType: formatFromFilename(refName)
        ? mimeForFormat(formatFromFilename(refName)!)
        : "image/png",
    };
  }

  result.judge = await judgeCaseImage({
    repoRoot: config.repoRoot,
    caseDef,
    judgeConfig: config.judge,
    globalJudgeEnabled: true,
    generatedImage: buffer,
    generatedMimeType: mimeTypeForJudge(
      buffer,
      result.image?.format ?? null,
      result.image?.contentType ?? null,
    ),
    ...(referenceImage ? { referenceImage } : {}),
    now: params.now,
    ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
  });

  applyOverallPass(result, true);

  writeJsonFile(judgeResultPath(params.config.resultsDir, params.runId, caseDef.id), {
    schemaVersion: 1,
    runId: params.runId,
    caseId: caseDef.id,
    fingerprint: params.promptFingerprint,
    judge: result.judge,
  });
}

function downloadBuffer(runDir: string, relativePath: string): Buffer | null {
  try {
    return readFileSync(join(runDir, relativePath));
  } catch {
    return null;
  }
}

async function finalizeCaseResult(
  ctx: ExecuteCaseContext,
  result: EvalCaseResult,
  caseDef: EvalCase,
  now: () => number,
): Promise<EvalCaseResult> {
  const referenceFixturePath = resolveReferenceFixturePath(ctx.dataset, caseDef);
  await runInlineCaseJudge({
    config: ctx.config,
    runId: ctx.runId,
    runDir: ctx.runDir,
    caseDef,
    result,
    referenceFixturePath,
    promptFingerprint: ctx.promptFingerprint,
    ...(ctx.fetchImpl ? { fetchImpl: ctx.fetchImpl } : {}),
    now,
  });
  return finishResult(result, now);
}

function resolveModels(params: {
  cases: EvalCase[];
  models: ModelSummary[];
  overrideId: string | null;
}): {
  overrideError: string | null;
  byCaseId: Map<string, ModelResolution>;
} {
  const visible = params.models.filter((model) => model.visible !== false);
  const byCaseId = new Map<string, ModelResolution>();
  let overrideModel: ModelSummary | null = null;
  if (params.overrideId !== null) {
    overrideModel = visible.find((model) => model.id === params.overrideId) ?? null;
    if (!overrideModel) {
      return {
        overrideError: `Model override "${params.overrideId}" was not found in the visible catalog from GET /api/models`,
        byCaseId,
      };
    }
  }

  for (const caseDef of params.cases) {
    const model =
      overrideModel ??
      visible.find(
        (candidate) => candidate.providerModelId === caseDef.model.providerModelId,
      ) ??
      null;
    if (!model) {
      byCaseId.set(caseDef.id, {
        model: null,
        error: `No visible generation model found for providerModelId "${caseDef.model.providerModelId}"`,
      });
      continue;
    }
    const aspects = Array.isArray(model.supportedAspectRatios)
      ? model.supportedAspectRatios
      : [];
    if (!aspects.includes(caseDef.aspectRatio)) {
      byCaseId.set(caseDef.id, {
        model,
        error: `Model "${model.providerModelId}" (${model.id}) does not support aspect ratio "${caseDef.aspectRatio}" (supported: ${aspects.join(", ") || "none"})`,
      });
      continue;
    }
    const resolutions = Array.isArray(model.supportedResolutions)
      ? model.supportedResolutions
      : [];
    if (!resolutions.includes(caseDef.resolution)) {
      byCaseId.set(caseDef.id, {
        model,
        error: `Model "${model.providerModelId}" (${model.id}) does not support resolution "${caseDef.resolution}" (supported: ${resolutions.join(", ") || "none"})`,
      });
      continue;
    }
    byCaseId.set(caseDef.id, { model, error: null });
  }
  return { overrideError: null, byCaseId };
}

async function executeCase(ctx: ExecuteCaseContext): Promise<EvalCaseResult> {
  const {
    runId,
    runDir,
    dataset,
    caseDef,
    plan,
    descendants,
    resolvedModel,
    pool,
    api,
    coinCost,
    resultsByCaseId,
    now,
    sleep,
    createId,
    logger,
  } = ctx;
  const result = createBaseResult({ runId, caseDef, plan, now });
  logger.info(`[${caseDef.id}] starting (${caseDef.category})`);
  const startedMs = now();

  try {
    // 1. Dependency gate ------------------------------------------------------
    if (caseDef.continueFrom) {
      const parent = resultsByCaseId.get(caseDef.continueFrom);
      if (!parent) {
        return failBeforeExecution(
          result,
          "dependency",
          `Prerequisite case "${caseDef.continueFrom}" has not been executed`,
          now,
        );
      }
      if (!parent.passed) {
        const parentReason =
          parent.failureReasons.length > 0
            ? ` (${parent.failureReasons[0]})`
            : "";
        return failBeforeExecution(
          result,
          "dependency",
          `Prerequisite case "${caseDef.continueFrom}" failed${parentReason}; follow-up skipped`,
          now,
        );
      }
      if (!parent.session.id) {
        return failBeforeExecution(
          result,
          "dependency",
          `Prerequisite case "${caseDef.continueFrom}" did not record a session id`,
          now,
        );
      }
      if (!parent.accountId) {
        return failBeforeExecution(
          result,
          "dependency",
          `Prerequisite case "${caseDef.continueFrom}" did not record an account id`,
          now,
        );
      }
    }

    // 2. Model resolution -----------------------------------------------------
    if (!resolvedModel.model || resolvedModel.error) {
      if (resolvedModel.model) {
        result.model = {
          id: resolvedModel.model.id,
          provider: resolvedModel.model.provider,
          providerModelId: resolvedModel.model.providerModelId,
          title: resolvedModel.model.title,
        };
      }
      return failBeforeExecution(
        result,
        "model",
        resolvedModel.error ?? "No generation model resolved for this case",
        now,
      );
    }
    const model = resolvedModel.model;
    result.model = {
      id: model.id,
      provider: model.provider,
      providerModelId: model.providerModelId,
      title: model.title,
    };

    // 3. Account allocation ---------------------------------------------------
    let accountToken: string;
    try {
      const allocation = caseDef.continueFrom
        ? await pool.selectForDependent({
            caseId: caseDef.id,
            parentCaseId: caseDef.continueFrom,
            descendantCaseIds: descendants,
            coinCost,
          })
        : await pool.selectForRoot({
            rootCaseId: caseDef.id,
            familyCaseIds: [caseDef.id, ...descendants],
            coinCost,
          });
      result.accountId = allocation.account.id;
      accountToken = allocation.account.token;
    } catch (error) {
      return failBeforeExecution(
        result,
        "account",
        errorMessage(error),
        now,
      );
    }

    const correlationId = createId();
    const idempotencyKey = createId();

    // 4. Reference fixture upload --------------------------------------------
    let referenceUrl: string | null = null;
    if (caseDef.referenceImage) {
      const fixturePath = resolveReferenceFixturePath(dataset, caseDef);
      if (!fixturePath) {
        return failBeforeExecution(
          result,
          "reference_upload",
          `Reference fixture not found for "${caseDef.referenceImage}"`,
          now,
        );
      }
      let buffer: Buffer;
      try {
        buffer = readFileSync(fixturePath);
      } catch (error) {
        return failBeforeExecution(
          result,
          "reference_upload",
          `Could not read reference fixture "${caseDef.referenceImage}": ${errorMessage(error)}`,
          now,
        );
      }
      const filename = basename(fixturePath);
      const decodedFixture = decodeImage(buffer);
      const format =
        decodedFixture?.format ?? formatFromFilename(filename) ?? null;
      const contentType = format
        ? mimeForFormat(format)
        : "application/octet-stream";
      const uploadStart = now();
      try {
        const upload = await api.uploadReference(
          accountToken,
          { buffer, filename, contentType },
          { correlationId },
        );
        const uploadMs = Math.max(0, now() - uploadStart);
        referenceUrl = upload.url;
        result.reference = {
          fixturePath: caseDef.referenceImage,
          filename,
          contentType,
          uploadedUrl: upload.url,
          uploadMs,
        };
      } catch (error) {
        const normalized = normalizeApiError(error);
        return failBeforeExecution(
          result,
          "reference_upload",
          normalized.message,
          now,
          normalized,
        );
      }
    }

    // 5. Generate request -----------------------------------------------------
    const payload: GenerateRequestPayload = {
      originalPrompt: caseDef.prompt,
      modelId: model.id,
      requiredAspectRatio: caseDef.aspectRatio,
      requiredResolution: caseDef.resolution,
      preferences: caseDef.preferences,
      ...(caseDef.enhancedPrompt !== undefined
        ? { enhancedPrompt: caseDef.enhancedPrompt }
        : {}),
      ...(caseDef.usedEnhancedPrompt !== undefined
        ? { usedEnhancedPrompt: caseDef.usedEnhancedPrompt }
        : {}),
      ...(caseDef.continueFrom
        ? {
            sessionId: resultsByCaseId.get(caseDef.continueFrom)?.session.id ?? undefined,
          }
        : {}),
      ...(referenceUrl ? { referenceImageUrls: [referenceUrl] } : {}),
    };
    result.request = {
      body: payload,
      idempotencyKey,
      correlationId,
    };
    result.session.id = payload.sessionId ?? null;

    const latencyStart = now();
    let generateResponse: GenerateApiResponse;
    try {
      generateResponse = await api.generate(accountToken, payload, {
        idempotencyKey,
        correlationId,
      });
    } catch (error) {
      const generateMs = Math.max(0, now() - latencyStart);
      result.timings.generateRequestMs = generateMs;
      const normalized = normalizeApiError(error);
      result.error = {
        stage: "generate",
        message: normalized.message,
        ...(normalized.code ? { code: normalized.code } : {}),
        ...(normalized.statusCode !== undefined
          ? { statusCode: normalized.statusCode }
          : {}),
      };
      applyValidation({
        result,
        caseDef,
        imageUrl: null,
        download: null,
        decoded: null,
        latencyMs: null,
      });
      return finalizeCaseResult(ctx, result, caseDef, now);
    }

    const generateMs = Math.max(0, now() - latencyStart);
    result.timings.generateRequestMs = generateMs;
    result.session.id = generateResponse.session?.id ?? result.session.id;
    result.response = {
      jobId: generateResponse.job.id,
      assistantMessageId: generateResponse.assistantMessage?.id ?? null,
      initialJobStatus: generateResponse.job.status,
      coinCost:
        typeof generateResponse.job.coinCost === "number"
          ? generateResponse.job.coinCost
          : null,
      billing: generateResponse.job.billing ?? null,
      providerInput: generateResponse.providerInput ?? null,
      isFirstTurn:
        typeof generateResponse.isFirstTurn === "boolean"
          ? generateResponse.isFirstTurn
          : null,
    };

    // 6. Poll until terminal status ------------------------------------------
    const pollStart = now();
    const deadline = pollStart + ctx.pollTimeoutMs;
    let pollResponse: JobPollResponse | null = null;
    let consecutiveErrors = 0;
    let lastPollError: string | null = null;
    let terminalStatus: string | null = null;
    let pollFailure: { stage: "timeout" | "poll"; message: string; code?: string; statusCode?: number } | null = null;
    let firstPoll = true;

    while (true) {
      if (!firstPoll && now() >= deadline) {
        pollFailure = {
          stage: "timeout",
          message: `Timed out after ${ctx.pollTimeoutMs}ms waiting for job ${generateResponse.job.id} to reach a terminal status${pollResponse ? ` (last status: ${pollResponse.job.status})` : ""}${lastPollError ? `; last poll error: ${lastPollError}` : ""}`,
        };
        break;
      }
      firstPoll = false;
      result.timings.pollCount += 1;
      try {
        const polled = await api.getJob(accountToken, generateResponse.job.id, {
          correlationId,
        });
        consecutiveErrors = 0;
        lastPollError = null;
        pollResponse = polled;
        result.job = normalizePollJob(polled);
        result.message = normalizePollMessage(polled);
        if (TERMINAL_JOB_STATUSES.has(polled.job.status)) {
          terminalStatus = polled.job.status;
          break;
        }
      } catch (error) {
        if (!(error instanceof ApiError) || !error.transient) {
          const normalized = normalizeApiError(error);
          pollFailure = {
            stage: "poll",
            message: normalized.message,
            ...(normalized.code ? { code: normalized.code } : {}),
            ...(normalized.statusCode !== undefined
              ? { statusCode: normalized.statusCode }
              : {}),
          };
          break;
        }
        consecutiveErrors += 1;
        lastPollError = errorMessage(error);
        if (consecutiveErrors > ctx.maxConsecutivePollErrors) {
          pollFailure = {
            stage: "poll",
            message: `Stopped polling after ${consecutiveErrors} consecutive transient errors: ${lastPollError}`,
            code: error.code ?? undefined,
            statusCode: error.status ?? undefined,
          };
          break;
        }
      }
      if (now() >= deadline) {
        pollFailure = {
          stage: "timeout",
          message: `Timed out after ${ctx.pollTimeoutMs}ms waiting for job ${generateResponse.job.id} to reach a terminal status${pollResponse ? ` (last status: ${pollResponse.job.status})` : ""}${lastPollError ? `; last poll error: ${lastPollError}` : ""}`,
        };
        break;
      }
      await sleep(ctx.pollIntervalMs);
    }

    result.timings.pollDurationMs = Math.max(0, now() - pollStart);

    if (pollFailure) {
      result.error = pollFailure;
    }
    const latencyMs =
      terminalStatus !== null ? Math.max(0, now() - latencyStart) : null;

    // 7. Download + persist image --------------------------------------------
    const imageUrl = result.message?.imageUrl ?? null;
    let download: ImageDownload | null = null;
    let decoded: DecodedImage | null = null;
    let imageStageError: { stage: "metadata"; message: string } | null = null;

    if (imageUrl && isHttpUrl(imageUrl) && terminalStatus !== null) {
      const downloadStart = now();
      try {
        download = await api.downloadImage(imageUrl, { correlationId });
      } catch (error) {
        const elapsed = Math.max(0, now() - downloadStart);
        download = {
          attempted: true,
          ok: false,
          status: null,
          contentType: null,
          bytes: null,
          buffer: null,
          error: errorMessage(error),
          durationMs: elapsed,
          finalUrl: null,
        };
      }
      const downloadMs =
        download.durationMs > 0
          ? download.durationMs
          : Math.max(0, now() - downloadStart);
      result.timings.imageDownloadMs = downloadMs;
      if (download.ok && download.buffer) {
        decoded = decodeImage(download.buffer);
      }
      const sha256 =
        download.ok && download.buffer
          ? createHash("sha256").update(download.buffer).digest("hex")
          : null;
      let localPath: string | null = null;
      if (download.ok && download.buffer && download.buffer.length > 0) {
        const mimeFormat = formatFromMime(download.contentType);
        const ext = decoded
          ? extensionForFormat(decoded.format)
          : mimeFormat
            ? extensionForFormat(mimeFormat)
            : "bin";
        const relativePath = `images/${caseDef.id}.${ext}`;
        try {
          writeFileSync(join(runDir, relativePath), download.buffer);
          localPath = relativePath;
        } catch (error) {
          imageStageError = {
            stage: "metadata",
            message: `Failed to save image: ${errorMessage(error)}`,
          };
        }
      }
      result.image = {
        url: imageUrl,
        localPath,
        downloadStatus: download.status,
        downloadError: download.error,
        contentType: download.contentType,
        bytes: download.bytes ?? download.buffer?.length ?? null,
        format: decoded?.format ?? null,
        width: decoded?.width ?? null,
        height: decoded?.height ?? null,
        sha256,
      };
      if (imageStageError && !result.error) {
        result.error = imageStageError;
      }
    }

    // 8. Automated validation ------------------------------------------------
    applyValidation({
      result,
      caseDef,
      imageUrl,
      download,
      decoded,
      latencyMs,
    });
    return finalizeCaseResult(ctx, result, caseDef, now);
  } catch (error) {
    result.error = { stage: "unexpected", message: errorMessage(error) };
    result.structuralPassed = false;
    result.passed = false;
    result.failureReasons = [`unexpected: ${result.error.message}`];
    return finishResult(result, now);
  } finally {
    const elapsed = Math.max(0, now() - startedMs);
    logger.info(
      `[${caseDef.id}] ${result.passed ? "PASS" : "FAIL"} (${elapsed}ms${
        result.failureReasons.length > 0
          ? `; ${result.failureReasons[0]}`
          : ""
      })`,
    );
  }
}

export async function runEval(options: RunEvalOptions): Promise<RunEvalOutcome> {
  const { config } = options;
  const logger = options.logger ?? NOOP_LOGGER;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const createId = options.createId ?? randomUUID;
  const api =
    options.api ??
    new HttpEvalClient({
      baseUrl: config.apiBaseUrl,
      timeoutMs: config.apiTimeoutMs,
      downloadTimeoutMs: config.downloadTimeoutMs,
      fetchImpl: options.fetchImpl,
    });

  const dataset = loadDataset(config.datasetPath);
  const plan = createExecutionPlan(dataset.cases, options.caseIds);
  const runId = options.runId
    ? validateRunId(options.runId)
    : generateRunId(new Date(now()));
  const runDir = ensureRunDirectory(config.resultsDir, runId);
  snapshotRunInputs({ runDir, dataset, plan, runId });

  const createdAt = isoAt(now);
  const startedMs = now();
  const modelIdOverride =
    options.modelIdOverride !== undefined
      ? options.modelIdOverride
      : config.modelIdOverride;
  let promptFingerprint = options.promptFingerprint ?? null;
  if (promptFingerprint === null && isJudgeActive(config)) {
    try {
      promptFingerprint = computePromptFingerprint(config.repoRoot);
    } catch (error) {
      logger.warn("Could not compute prompt fingerprint", {
        error: errorMessage(error),
      });
    }
  }

  const metadata = createMetadata({
    runId,
    createdAt,
    dataset,
    plan,
    config,
    modelIdOverride,
    now,
  });
  metadata.promptFingerprint = promptFingerprint;
  writeRunMetadata(config.resultsDir, metadata);

  const results: EvalCaseResult[] = [];
  let pool: AccountPool | null = null;

  try {
    pool = new AccountPool({
      api,
      auth: config.auth,
      config: {
        mailhogUrl: config.mailhogUrl,
        bootstrapEmailDomain: config.bootstrapEmailDomain,
        bootstrapPollIntervalMs: config.bootstrapPollIntervalMs,
        otpTimeoutMs: config.otpTimeoutMs,
        accountReadyTimeoutMs: config.accountReadyTimeoutMs,
      },
      logger,
      fetchImpl: options.fetchImpl,
      now,
      sleep,
      randomSuffix: () => createId().replace(/[^a-zA-Z0-9]/g, "").slice(0, 8) || "eval",
    });
    await pool.initialize();
    metadata.accounts = pool.accountSummaries();
    writeRunMetadata(config.resultsDir, metadata);

    const preflightToken = pool.preflightToken();
    const models = await api.listModels(preflightToken);
    if (models.filter((model) => model.visible !== false).length === 0) {
      throw new Error(
        "GET /api/models returned no visible generation models",
      );
    }
    const modelResolution = resolveModels({
      cases: plan.ordered,
      models,
      overrideId: modelIdOverride,
    });
    if (modelResolution.overrideError) {
      throw new Error(modelResolution.overrideError);
    }

    const quote = await api.getQuote(preflightToken, "generation");
    if (
      typeof quote.coinCost !== "number" ||
      !Number.isFinite(quote.coinCost) ||
      quote.coinCost <= 0
    ) {
      throw new Error(
        `POST /api/wallet/quote returned an invalid generation coin cost: ${String(quote.coinCost)}`,
      );
    }
    const coinCost = quote.coinCost;

    const descendantsByCase = allDescendants(plan);
    const resultsByCaseId = new Map<string, EvalCaseResult>();

    for (const caseDef of plan.ordered) {
      const result = await executeCase({
        config,
        runId,
        runDir,
        dataset,
        caseDef,
        plan,
        descendants: descendantsByCase.get(caseDef.id) ?? [],
        resolvedModel: modelResolution.byCaseId.get(caseDef.id) ?? {
          model: null,
          error: "Model resolution missing",
        },
        pool,
        api,
        coinCost,
        resultsByCaseId,
        pollIntervalMs: config.pollIntervalMs,
        pollTimeoutMs: config.pollTimeoutMs,
        maxConsecutivePollErrors: config.maxConsecutivePollErrors,
        promptFingerprint,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        now,
        sleep,
        createId,
        logger,
      });
      results.push(result);
      resultsByCaseId.set(caseDef.id, result);
      writeCaseResult(config.resultsDir, result);
      metadata.dataset.executedCaseIds.push(caseDef.id);
      if (!result.passed) {
        pool.releaseObligations([
          caseDef.id,
          ...(descendantsByCase.get(caseDef.id) ?? []),
        ]);
      }
      metadata.accounts = pool.accountSummaries();
      writeRunMetadata(config.resultsDir, metadata);
      saveRunSummary({
        resultsDir: config.resultsDir,
        metadata,
        results,
        reviews: null,
        generatedAt: new Date(now()).toISOString(),
      });
    }

    metadata.status = results.some((item) => item.targeted && !item.passed)
      ? "completed_with_failures"
      : "completed";
  } catch (error) {
    metadata.status = "error";
    metadata.error = errorMessage(error);
    logger.error(`Eval run failed before completion: ${metadata.error}`);
  } finally {
    metadata.accounts = pool ? pool.accountSummaries() : metadata.accounts;
    const finishedMs = now();
    metadata.finishedAt = new Date(finishedMs).toISOString();
    metadata.durationMs = Math.max(0, finishedMs - startedMs);
    if (metadata.status === "running") {
      metadata.status = "error";
      metadata.error = metadata.error ?? "Eval run terminated unexpectedly";
    }
    writeRunMetadata(config.resultsDir, metadata);
  }

  const summary = saveRunSummary({
    resultsDir: config.resultsDir,
    metadata,
    results,
    reviews: null,
    generatedAt: metadata.finishedAt ?? new Date(now()).toISOString(),
  });

  return {
    runId,
    runDir,
    metadata,
    summary,
    results,
  };
}
