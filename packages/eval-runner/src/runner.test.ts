import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ApiError } from "./api-client.js";
import { loadEvalConfig, type EvalConfig } from "./env.js";
import { runEval } from "./runner.js";
import { loadStoredRun } from "./store.js";
import {
  createFakeClock,
  createSequentialId,
  FakeEvalApi,
  makeCase,
  makePng,
  makeTempDir,
  removeDir,
  writeTestDataset,
} from "./test/helpers.js";
import type {
  EvalCase,
  GenerateApiResponse,
  GenerateRequestPayload,
  JobPollResponse,
  RunSummary,
} from "./types.js";

const MODEL_UUID = "11111111-1111-4111-8111-111111111111";
const OVERRIDE_UUID = "22222222-2222-4222-8222-222222222222";
const VALIDATION_IDS = [
  "completion_status",
  "image_url",
  "image_download",
  "image_bytes",
  "min_file_size",
  "image_format",
  "dimensions",
  "aspect_ratio",
  "latency",
];

const tempDirs: string[] = [];

function tempDir(prefix?: string): string {
  const dir = makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) removeDir(tempDirs.pop()!);
});

function writeDataset(
  cases: EvalCase[],
  fixtures: Record<string, Buffer> = {},
): string {
  const root = tempDir("eval-dataset-");
  for (const [relativePath, buffer] of Object.entries(fixtures)) {
    const target = join(root, relativePath);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, buffer);
  }
  writeTestDataset(root, cases);
  return join(root, "dataset.json");
}

function makeConfig(
  datasetPath: string,
  envOverrides: Record<string, string> = {},
): EvalConfig {
  const root = tempDir("eval-config-");
  return loadEvalConfig({
    repoRoot: root,
    env: {
      EVAL_AUTH_TOKEN: "eval-token",
      EVAL_DATASET: datasetPath,
      EVAL_RESULTS_DIR: join(root, "results"),
      EVAL_PACKS_DIR: join(root, "packs"),
      EVAL_POLL_INTERVAL_MS: "1500",
      EVAL_POLL_TIMEOUT_MS: "5000",
      EVAL_MAX_CONSECUTIVE_POLL_ERRORS: "2",
      EVAL_LLM_JUDGE_ENABLED: "false",
      ...envOverrides,
    },
  });
}

function createClockHarness() {
  const clock = createFakeClock(1_700_000_000_000);
  const sleepCalls: number[] = [];
  const sleep = async (ms: number): Promise<void> => {
    sleepCalls.push(ms);
    await clock.sleep(ms);
  };
  return { clock, sleepCalls, sleep };
}

function reservedResponse(
  payload: GenerateRequestPayload,
  n: number,
): GenerateApiResponse {
  return {
    session: {
      id: payload.sessionId ?? `session-${n}`,
      latestInteractionId: null,
      latestMessageId: null,
      latestAssistantMessageId: null,
    },
    job: {
      id: `job-${n}`,
      status: "reserved",
      coinCost: 5,
      billing: "reserved_then_capture_via_event",
    },
    assistantMessage: { id: `assistant-${n}`, status: "queued" },
    userMessage: { id: `user-${n}`, status: "completed" },
    providerInput: `assembled input ${n}`,
    isFirstTurn: !payload.sessionId,
  };
}

function capturedResponse(jobId: string, imageUrl: string): JobPollResponse {
  return {
    job: {
      id: jobId,
      status: "captured",
      error: null,
      completedAt: "2026-01-01T00:00:00.000Z",
    },
    message: {
      id: "assistant-1",
      status: "completed",
      imageUrl,
      mimeType: "image/png",
      width: 1024,
      height: 576,
      error: null,
      completedAt: "2026-01-01T00:00:00.000Z",
    },
  };
}

describe("runEval", () => {
  it("runs the dataset, uploads references, chains follow-ups, and persists structured results", async () => {
    const fixturePng = makePng(800, 450, 128);
    const datasetPath = writeDataset(
      [
        makeCase("root-case", {
          title: "Root Case",
          category: "text-rendering",
          prompt: "Make a bold thumbnail",
          preferences: { includeText: true, textContent: "EPIC", mood: "energetic" },
          enhancedPrompt: "Enhanced prompt text",
          usedEnhancedPrompt: true,
          referenceImage: "fixtures/ref.png",
        }),
        makeCase("follow-up", {
          title: "Follow Up",
          prompt: "Make it brighter",
          preferences: { includeText: "No" },
          continueFrom: "root-case",
        }),
      ],
      { "fixtures/ref.png": fixturePng },
    );
    const config = makeConfig(datasetPath);
    const { clock, sleep } = createClockHarness();
    let generateCount = 0;

    const api = new FakeEvalApi({
      uploadReference: async (_token, input) => {
        clock.advance(30);
        return {
          url: "https://cdn.example/uploads/ref.png",
          key: "references/ref.png",
          size: input.buffer.length,
        };
      },
      generate: async (_token, payload) => {
        generateCount += 1;
        clock.advance(100);
        return reservedResponse(payload, generateCount);
      },
      getJob: async (_token, jobId) => {
        clock.advance(900);
        return capturedResponse(
          jobId,
          `https://cdn.example/generated/${jobId}.png`,
        );
      },
    });

    const outcome = await runEval({
      config,
      api,
      now: clock.now,
      sleep,
      createId: createSequentialId("id-"),
    });

    expect(outcome.metadata.status).toBe("completed");
    expect(outcome.metadata.error).toBeNull();
    expect(outcome.metadata.durationMs).toBe(2030);
    expect(outcome.metadata.finishedAt).toBe(
      "2023-11-14T22:13:22.030Z",
    );
    expect(outcome.metadata.dataset).toMatchObject({
      name: "test-dataset",
      title: "Test Dataset",
      caseCount: 2,
      selectedCaseIds: ["root-case", "follow-up"],
      executedCaseIds: ["root-case", "follow-up"],
    });
    expect(outcome.metadata.api).toEqual({
      baseUrl: "http://localhost:3000",
      authMode: "token",
    });
    expect(outcome.metadata.options).toEqual({
      modelIdOverride: null,
      pollIntervalMs: 1500,
      pollTimeoutMs: 5000,
      maxConsecutivePollErrors: 2,
      structuralOnly: false,
    });
    expect(outcome.metadata.accounts).toEqual([
      { id: "configured-token", mode: "token" },
    ]);
    expect(outcome.runDir).toBe(join(config.resultsDir, outcome.runId));
    expect(outcome.results.map((result) => result.caseId)).toEqual([
      "root-case",
      "follow-up",
    ]);

    const [rootResult, followResult] = outcome.results;
    expect(rootResult).toBeDefined();
    expect(followResult).toBeDefined();
    if (!rootResult || !followResult) return;

    expect(rootResult).toMatchObject({
      passed: true,
      targeted: true,
      failureReasons: [],
      error: null,
      latencyMs: 1000,
      durationMs: 1030,
      accountId: "configured-token",
      model: {
        id: MODEL_UUID,
        provider: "gemini",
        providerModelId: "gemini-test",
        title: "Gemini Test",
      },
      dependency: { continueFrom: null, ancestors: [] },
      session: { id: "session-1", sourceCaseId: null, isFollowUp: false },
      reference: {
        fixturePath: "fixtures/ref.png",
        filename: "ref.png",
        contentType: "image/png",
        uploadedUrl: "https://cdn.example/uploads/ref.png",
        uploadMs: 30,
      },
      timings: {
        generateRequestMs: 100,
        pollDurationMs: 900,
        imageDownloadMs: 12,
        pollCount: 1,
      },
      job: {
        status: "captured",
        error: null,
        completedAt: "2026-01-01T00:00:00.000Z",
      },
      message: {
        status: "completed",
        imageUrl: "https://cdn.example/generated/job-1.png",
        mimeType: "image/png",
        width: 1024,
        height: 576,
        error: null,
      },
    });
    expect(rootResult.validation.map((check) => check.id)).toEqual(
      VALIDATION_IDS,
    );
    expect(rootResult.validation.every((check) => check.pass)).toBe(true);
    expect(
      rootResult.validation.find((check) => check.id === "latency")?.actual,
    ).toBe("1000ms");
    expect(rootResult.request).toMatchObject({
      idempotencyKey: "id-000000000002",
      correlationId: "id-000000000001",
      body: {
        originalPrompt: "Make a bold thumbnail",
        modelId: MODEL_UUID,
        requiredAspectRatio: "16:9",
        requiredResolution: "1K",
        preferences: { includeText: true, textContent: "EPIC", mood: "energetic" },
        enhancedPrompt: "Enhanced prompt text",
        usedEnhancedPrompt: true,
        referenceImageUrls: ["https://cdn.example/uploads/ref.png"],
      },
    });
    expect(rootResult.request?.body.sessionId).toBeUndefined();
    expect(rootResult.response).toEqual({
      jobId: "job-1",
      assistantMessageId: "assistant-1",
      initialJobStatus: "reserved",
      coinCost: 5,
      billing: "reserved_then_capture_via_event",
      providerInput: "assembled input 1",
      isFirstTurn: true,
    });

    const expectedImage = makePng(1024, 576);
    const expectedSha = createHash("sha256").update(expectedImage).digest("hex");
    expect(rootResult.image).toEqual({
      url: "https://cdn.example/generated/job-1.png",
      localPath: "images/root-case.png",
      downloadStatus: 200,
      downloadError: null,
      contentType: "image/png",
      bytes: 64,
      format: "png",
      width: 1024,
      height: 576,
      sha256: expectedSha,
    });
    expect(
      readFileSync(join(outcome.runDir, "images", "root-case.png")).equals(
        expectedImage,
      ),
    ).toBe(true);

    expect(followResult).toMatchObject({
      passed: true,
      targeted: true,
      failureReasons: [],
      error: null,
      latencyMs: 1000,
      durationMs: 1000,
      accountId: "configured-token",
      dependency: { continueFrom: "root-case", ancestors: ["root-case"] },
      session: { id: "session-1", sourceCaseId: "root-case", isFollowUp: true },
      reference: null,
      timings: {
        generateRequestMs: 100,
        pollDurationMs: 900,
        imageDownloadMs: 12,
        pollCount: 1,
      },
    });
    expect(followResult.validation.every((check) => check.pass)).toBe(true);
    expect(followResult.request?.body).toEqual({
      originalPrompt: "Make it brighter",
      modelId: MODEL_UUID,
      requiredAspectRatio: "16:9",
      requiredResolution: "1K",
      preferences: { includeText: "No" },
      sessionId: "session-1",
    });
    expect(followResult.response?.isFirstTurn).toBe(false);
    expect(followResult.image?.localPath).toBe("images/follow-up.png");

    expect(api.callsOf("listModels")).toEqual([
      { method: "listModels", args: ["eval-token"] },
    ]);
    expect(api.callsOf("getQuote")).toEqual([
      { method: "getQuote", args: ["eval-token", "generation"] },
    ]);
    expect(api.callsOf("uploadReference")).toHaveLength(1);
    expect(api.callsOf("uploadReference")[0]?.args[0]).toBe("eval-token");
    expect(api.callsOf("uploadReference")[0]?.args[1]).toMatchObject({
      filename: "ref.png",
      contentType: "image/png",
    });
    expect(
      (
        api.callsOf("uploadReference")[0]?.args[1] as {
          buffer: Buffer;
        }
      ).buffer.equals(fixturePng),
    ).toBe(true);
    expect(api.callsOf("uploadReference")[0]?.args[2]).toEqual({
      correlationId: "id-000000000001",
    });

    const generateCalls = api.callsOf("generate");
    expect(generateCalls).toHaveLength(2);
    expect(generateCalls[0]?.args[0]).toBe("eval-token");
    expect(generateCalls[0]?.args[2]).toEqual({
      idempotencyKey: "id-000000000002",
      correlationId: "id-000000000001",
    });
    expect(generateCalls[1]?.args[2]).toEqual({
      idempotencyKey: "id-000000000004",
      correlationId: "id-000000000003",
    });
    expect(api.callsOf("getJob")).toEqual([
      {
        method: "getJob",
        args: ["eval-token", "job-1", { correlationId: "id-000000000001" }],
      },
      {
        method: "getJob",
        args: ["eval-token", "job-2", { correlationId: "id-000000000003" }],
      },
    ]);
    expect(api.callsOf("downloadImage")).toEqual([
      {
        method: "downloadImage",
        args: [
          "https://cdn.example/generated/job-1.png",
          { correlationId: "id-000000000001" },
        ],
      },
      {
        method: "downloadImage",
        args: [
          "https://cdn.example/generated/job-2.png",
          { correlationId: "id-000000000003" },
        ],
      },
    ]);
    expect(api.callsOf("getWallet")).toHaveLength(2);

    for (const relative of [
      "run.json",
      "summary.json",
      "summary.md",
      "inputs/dataset.json",
      "inputs/plan.json",
      "inputs/cases/root-case.json",
      "inputs/cases/follow-up.json",
      "inputs/fixtures/root-case/ref.png",
      "results/root-case.json",
      "results/follow-up.json",
      "images/root-case.png",
      "images/follow-up.png",
    ]) {
      expect(existsSync(join(outcome.runDir, relative)), relative).toBe(true);
    }
    const stored = loadStoredRun(config.resultsDir, outcome.runId);
    expect(stored.results).toEqual(outcome.results);
    expect(stored.summary).toEqual(outcome.summary);
    expect(stored.metadata).toEqual(outcome.metadata);

    expect(outcome.summary.automated).toEqual({
      total: 2,
      passed: 2,
      failed: 0,
      passRate: 1,
      executedTotal: 2,
      prerequisites: 0,
    });
    expect(outcome.summary.manualReview).toMatchObject({
      total: 2,
      reviewed: 0,
      passed: 0,
      failed: 0,
      pending: 2,
    });
    expect(outcome.summary.latencyMs.attempted).toMatchObject({
      count: 2,
      minMs: 1000,
      maxMs: 1000,
      avgMs: 1000,
    });
  });

  it("runs prerequisites for a targeted case and counts only targeted cases in the pass rate", async () => {
    const datasetPath = writeDataset([
      makeCase("parent-case"),
      makeCase("unrelated-case"),
      makeCase("child-case", { continueFrom: "parent-case" }),
    ]);
    const config = makeConfig(datasetPath);
    const { clock, sleep } = createClockHarness();
    const api = new FakeEvalApi();

    const outcome = await runEval({
      config,
      api,
      caseIds: ["child-case"],
      runId: "run-targeted",
      now: clock.now,
      sleep,
      createId: createSequentialId("id-"),
    });

    expect(outcome.metadata.status).toBe("completed");
    expect(outcome.metadata.dataset.selectedCaseIds).toEqual(["child-case"]);
    expect(outcome.metadata.dataset.executedCaseIds).toEqual([
      "parent-case",
      "child-case",
    ]);
    expect(outcome.results.map((result) => result.caseId)).toEqual([
      "parent-case",
      "child-case",
    ]);
    const [parent, child] = outcome.results;
    expect(parent).toMatchObject({ targeted: false, passed: true });
    expect(child).toMatchObject({
      targeted: true,
      passed: true,
      dependency: { continueFrom: "parent-case", ancestors: ["parent-case"] },
      session: { id: "session-1", sourceCaseId: "parent-case", isFollowUp: true },
    });
    expect(api.callsOf("generate")).toHaveLength(2);
    expect(api.callsOf("generate")[1]?.args[1]).toMatchObject({
      sessionId: "session-1",
      originalPrompt: "Prompt for child-case",
    });
    expect(outcome.summary.automated).toEqual({
      total: 1,
      passed: 1,
      failed: 0,
      passRate: 1,
      executedTotal: 2,
      prerequisites: 1,
    });
    expect(outcome.summary.results.map((row) => [row.caseId, row.targeted])).toEqual([
      ["parent-case", false],
      ["child-case", true],
    ]);
  });

  it("isolates missing, hidden, and unsupported model failures without generating", async () => {
    const datasetPath = writeDataset([
      makeCase("good-case"),
      makeCase("hidden-case", {
        model: { providerModelId: "hidden-model" },
      }),
      makeCase("unsupported-ratio", { aspectRatio: "4:3" }),
      makeCase("unsupported-resolution", { resolution: "4K" }),
      makeCase("missing-model", {
        model: { providerModelId: "missing-model" },
      }),
    ]);
    const config = makeConfig(datasetPath);
    const { clock, sleep } = createClockHarness();
    const api = new FakeEvalApi({
      models: [
        {
          id: MODEL_UUID,
          provider: "gemini",
          providerModelId: "gemini-test",
          title: "Gemini Test",
          supportedAspectRatios: ["16:9", "1:1", "9:16"],
          supportedResolutions: ["1K"],
          visible: true,
        },
        {
          id: OVERRIDE_UUID,
          provider: "gemini",
          providerModelId: "hidden-model",
          title: "Hidden Model",
          supportedAspectRatios: ["16:9"],
          supportedResolutions: ["1K"],
          visible: false,
        },
      ],
    });

    const outcome = await runEval({
      config,
      api,
      now: clock.now,
      sleep,
      createId: createSequentialId("id-"),
    });

    expect(outcome.metadata.status).toBe("completed_with_failures");
    expect(outcome.results.map((result) => result.caseId)).toEqual([
      "good-case",
      "hidden-case",
      "missing-model",
      "unsupported-ratio",
      "unsupported-resolution",
    ]);
    const [good, hidden, missing, ratio, resolution] = outcome.results;
    expect(good?.passed).toBe(true);
    expect(api.callsOf("generate")).toHaveLength(1);
    expect(api.callsOf("getWallet")).toHaveLength(1);

    for (const [result, expectedMessage] of [
      [
        hidden,
        'No visible generation model found for providerModelId "hidden-model"',
      ],
      [
        ratio,
        'Model "gemini-test" (11111111-1111-4111-8111-111111111111) does not support aspect ratio "4:3" (supported: 16:9, 1:1, 9:16)',
      ],
      [
        resolution,
        'Model "gemini-test" (11111111-1111-4111-8111-111111111111) does not support resolution "4K" (supported: 1K)',
      ],
      [
        missing,
        'No visible generation model found for providerModelId "missing-model"',
      ],
    ] as const) {
      expect(result).toBeDefined();
      if (!result) continue;
      expect(result).toMatchObject({
        passed: false,
        targeted: true,
        latencyMs: null,
        accountId: null,
        request: null,
        response: null,
        job: null,
        message: null,
        image: null,
        validation: [],
        error: { stage: "model", message: expectedMessage },
        failureReasons: [`model: ${expectedMessage}`],
      });
    }
    expect(hidden?.model).toBeNull();
    expect(missing?.model).toBeNull();
    expect(ratio?.model).toMatchObject({ id: MODEL_UUID });
    expect(resolution?.model).toMatchObject({ id: MODEL_UUID });
    expect(outcome.summary.automated).toEqual({
      total: 5,
      passed: 1,
      failed: 4,
      passRate: 0.2,
      executedTotal: 5,
      prerequisites: 0,
    });
  });

  it("isolates generate failures, records validation checks, and continues other cases", async () => {
    const datasetPath = writeDataset([
      makeCase("fail-case"),
      makeCase("ok-case"),
    ]);
    const config = makeConfig(datasetPath);
    const { clock, sleep } = createClockHarness();
    let generateCount = 0;
    const api = new FakeEvalApi({
      generate: async (_token, payload) => {
        generateCount += 1;
        if (generateCount === 1) {
          clock.advance(40);
          throw new ApiError(
            "POST /api/generate failed (HTTP 422): prompt rejected",
            { status: 422, code: "VALIDATION_ERROR" },
          );
        }
        clock.advance(80);
        return {
          ...reservedResponse(payload, 2),
          session: {
            id: "session-ok",
            latestInteractionId: null,
            latestMessageId: null,
            latestAssistantMessageId: null,
          },
          job: { id: "job-ok", status: "reserved", coinCost: 5 },
        };
      },
    });

    const outcome = await runEval({
      config,
      api,
      now: clock.now,
      sleep,
      createId: createSequentialId("id-"),
    });

    expect(outcome.metadata.status).toBe("completed_with_failures");
    const [failed, ok] = outcome.results;
    expect(failed).toBeDefined();
    expect(ok).toBeDefined();
    if (!failed || !ok) return;

    expect(failed).toMatchObject({
      passed: false,
      targeted: true,
      latencyMs: null,
      accountId: "configured-token",
      model: { id: MODEL_UUID },
      session: { id: null, sourceCaseId: null, isFollowUp: false },
      request: {
        body: { originalPrompt: "Prompt for fail-case", modelId: MODEL_UUID },
        correlationId: "id-000000000001",
        idempotencyKey: "id-000000000002",
      },
      response: null,
      job: null,
      message: null,
      image: null,
      timings: {
        generateRequestMs: 40,
        pollDurationMs: null,
        imageDownloadMs: null,
        pollCount: 0,
      },
      error: {
        stage: "generate",
        message: "POST /api/generate failed (HTTP 422): prompt rejected",
        code: "VALIDATION_ERROR",
        statusCode: 422,
      },
    });
    expect(failed.validation.map((check) => check.id)).toEqual(VALIDATION_IDS);
    expect(failed.validation.every((check) => !check.pass)).toBe(true);
    expect(failed.failureReasons[0]).toBe(
      "generate: POST /api/generate failed (HTTP 422): prompt rejected",
    );
    expect(failed.failureReasons).toContain(
      "completion_status: job=missing, message=missing (expected job=captured, message=completed)",
    );

    expect(ok).toMatchObject({
      passed: true,
      targeted: true,
      latencyMs: 80,
      session: { id: "session-ok" },
      error: null,
      response: {
        jobId: "job-ok",
        initialJobStatus: "reserved",
        coinCost: 5,
        billing: null,
      },
    });
    expect(ok.validation.every((check) => check.pass)).toBe(true);
    expect(api.callsOf("generate")).toHaveLength(2);
    expect(api.callsOf("getJob")).toHaveLength(1);
    expect(outcome.summary.automated).toEqual({
      total: 2,
      passed: 1,
      failed: 1,
      passRate: 0.5,
      executedTotal: 2,
      prerequisites: 0,
    });
  });

  it("isolates reference upload failures before generation", async () => {
    const datasetPath = writeDataset(
      [
        makeCase("ref-fail", { referenceImage: "fixtures/ref.png" }),
        makeCase("after-case"),
      ],
      { "fixtures/ref.png": makePng(800, 450, 96) },
    );
    const config = makeConfig(datasetPath);
    const { clock, sleep } = createClockHarness();
    const message =
      "POST /api/uploads/reference failed (HTTP 400): unsupported image";
    const api = new FakeEvalApi({
      uploadReference: async () => {
        throw new ApiError(message, {
          status: 400,
          code: "VALIDATION_ERROR",
        });
      },
    });

    const outcome = await runEval({
      config,
      api,
      now: clock.now,
      sleep,
      createId: createSequentialId("id-"),
    });

    expect(outcome.metadata.status).toBe("completed_with_failures");
    const [after, failed] = outcome.results;
    expect(failed).toMatchObject({
      caseId: "ref-fail",
      passed: false,
      latencyMs: null,
      model: { id: MODEL_UUID },
      accountId: "configured-token",
      reference: null,
      request: null,
      response: null,
      validation: [],
      error: {
        stage: "reference_upload",
        message,
        code: "VALIDATION_ERROR",
        statusCode: 400,
      },
      failureReasons: [`reference_upload: ${message}`],
    });
    expect(after).toMatchObject({
      caseId: "after-case",
      passed: true,
      error: null,
    });
    expect(api.callsOf("uploadReference")).toHaveLength(1);
    expect(api.callsOf("generate")).toHaveLength(1);
    expect(api.callsOf("generate")[0]?.args[1]).toMatchObject({
      originalPrompt: "Prompt for after-case",
    });
  });

  it("blocks a follow-up when its prerequisite fails", async () => {
    const datasetPath = writeDataset([
      makeCase("root-case"),
      makeCase("follow-up", { continueFrom: "root-case" }),
    ]);
    const config = makeConfig(datasetPath);
    const { clock, sleep } = createClockHarness();
    let generateCalls = 0;
    const api = new FakeEvalApi({
      generate: async () => {
        generateCalls += 1;
        throw new ApiError(
          "POST /api/generate failed (HTTP 500): upstream boom",
          { status: 500, code: "INTERNAL_ERROR" },
        );
      },
    });

    const outcome = await runEval({
      config,
      api,
      now: clock.now,
      sleep,
      createId: createSequentialId("id-"),
    });

    expect(generateCalls).toBe(1);
    expect(outcome.metadata.status).toBe("completed_with_failures");
    const [root, follow] = outcome.results;
    expect(root?.error?.stage).toBe("generate");
    const rootReason =
      "generate: POST /api/generate failed (HTTP 500): upstream boom";
    expect(root?.failureReasons[0]).toBe(rootReason);
    const expectedMessage = `Prerequisite case "root-case" failed (${rootReason}); follow-up skipped`;
    expect(follow).toMatchObject({
      caseId: "follow-up",
      passed: false,
      targeted: true,
      latencyMs: null,
      accountId: null,
      model: null,
      dependency: { continueFrom: "root-case", ancestors: ["root-case"] },
      session: { id: null, sourceCaseId: "root-case", isFollowUp: true },
      reference: null,
      request: null,
      response: null,
      validation: [],
      error: { stage: "dependency", message: expectedMessage },
      failureReasons: [`dependency: ${expectedMessage}`],
    });
    expect(api.callsOf("getJob")).toHaveLength(0);
    expect(api.callsOf("downloadImage")).toHaveLength(0);
    expect(outcome.summary.automated).toEqual({
      total: 2,
      passed: 0,
      failed: 2,
      passRate: 0,
      executedTotal: 2,
      prerequisites: 0,
    });
  });

  it("tolerates transient poll errors within the configured limit", async () => {
    const datasetPath = writeDataset([makeCase("case-transient")]);
    const config = makeConfig(datasetPath);
    const { clock, sleepCalls, sleep } = createClockHarness();
    let pollCount = 0;
    const api = new FakeEvalApi({
      getJob: async (_token, jobId) => {
        pollCount += 1;
        if (pollCount <= 2) {
          throw new ApiError(
            `GET /api/jobs/${jobId} failed (HTTP 503): busy`,
            { status: 503, code: "SERVICE_UNAVAILABLE" },
          );
        }
        return capturedResponse(jobId, "https://cdn.example/recovered.png");
      },
    });

    const outcome = await runEval({
      config,
      api,
      now: clock.now,
      sleep,
      createId: createSequentialId("id-"),
    });

    expect(outcome.metadata.status).toBe("completed");
    const result = outcome.results[0];
    expect(result).toMatchObject({
      passed: true,
      error: null,
      latencyMs: 3000,
      timings: {
        generateRequestMs: 0,
        pollDurationMs: 3000,
        imageDownloadMs: 12,
        pollCount: 3,
      },
      job: { status: "captured" },
    });
    expect(result?.validation.every((check) => check.pass)).toBe(true);
    expect(api.callsOf("getJob")).toHaveLength(3);
    expect(sleepCalls).toEqual([1500, 1500]);
  });

  it("stops polling after exceeding consecutive transient errors", async () => {
    const datasetPath = writeDataset([
      makeCase("case-flaky", {
        validation: {
          expectedJobStatus: "captured",
          expectedMessageStatus: "completed",
          requireImageUrl: true,
          minBytes: 1,
          requireDecodableImage: true,
          minWidth: 512,
          minHeight: 512,
          aspectRatioTolerance: 0.08,
          maxLatencyMs: 180_000,
        },
      }),
    ]);
    const config = makeConfig(datasetPath, {
      EVAL_MAX_CONSECUTIVE_POLL_ERRORS: "2",
    });
    const { clock, sleepCalls, sleep } = createClockHarness();
    const api = new FakeEvalApi({
      getJob: async (_token, jobId) => {
        throw new ApiError(
          `GET /api/jobs/${jobId} failed (HTTP 503): still busy`,
          { status: 503, code: "SERVICE_UNAVAILABLE" },
        );
      },
    });

    const outcome = await runEval({
      config,
      api,
      now: clock.now,
      sleep,
      createId: createSequentialId("id-"),
    });

    expect(outcome.metadata.status).toBe("completed_with_failures");
    const result = outcome.results[0];
    const expectedMessage = `Stopped polling after 3 consecutive transient errors: GET /api/jobs/job-1 failed (HTTP 503): still busy`;
    expect(result).toMatchObject({
      passed: false,
      latencyMs: null,
      error: {
        stage: "poll",
        message: expectedMessage,
        code: "SERVICE_UNAVAILABLE",
        statusCode: 503,
      },
      timings: {
        generateRequestMs: 0,
        pollDurationMs: 3000,
        imageDownloadMs: null,
        pollCount: 3,
      },
      job: null,
      message: null,
      image: null,
    });
    expect(result?.failureReasons[0]).toBe(`poll: ${expectedMessage}`);
    expect(result?.failureReasons).toContain(
      "latency: latency was not measured because no terminal job status was observed",
    );
    expect(api.callsOf("getJob")).toHaveLength(3);
    expect(api.callsOf("downloadImage")).toHaveLength(0);
    expect(sleepCalls).toEqual([1500, 1500]);
  });

  it("stops immediately on non-transient poll errors", async () => {
    const datasetPath = writeDataset([makeCase("case-404")]);
    const config = makeConfig(datasetPath);
    const { clock, sleepCalls, sleep } = createClockHarness();
    const api = new FakeEvalApi({
      getJob: async () => {
        throw new ApiError("GET /api/jobs/job-1 failed (HTTP 404): not found", {
          status: 404,
          code: "NOT_FOUND",
        });
      },
    });

    const outcome = await runEval({
      config,
      api,
      now: clock.now,
      sleep,
      createId: createSequentialId("id-"),
    });

    const result = outcome.results[0];
    expect(result).toMatchObject({
      passed: false,
      latencyMs: null,
      error: {
        stage: "poll",
        message: "GET /api/jobs/job-1 failed (HTTP 404): not found",
        code: "NOT_FOUND",
        statusCode: 404,
      },
      timings: { pollCount: 1, pollDurationMs: 0 },
    });
    expect(api.callsOf("getJob")).toHaveLength(1);
    expect(sleepCalls).toEqual([]);
    expect(api.callsOf("downloadImage")).toHaveLength(0);
  });

  it("times out polling non-terminal jobs without measuring latency", async () => {
    const datasetPath = writeDataset([makeCase("case-slow")]);
    const config = makeConfig(datasetPath, {
      EVAL_POLL_INTERVAL_MS: "1500",
      EVAL_POLL_TIMEOUT_MS: "5000",
    });
    const { clock, sleepCalls, sleep } = createClockHarness();
    const api = new FakeEvalApi({
      getJob: async (_token, jobId) => ({
        job: {
          id: jobId,
          status: "processing",
          error: null,
          completedAt: null,
        },
        message: {
          id: "assistant-1",
          status: "processing",
          imageUrl: null,
          mimeType: null,
          width: null,
          height: null,
          error: null,
          completedAt: null,
        },
      }),
    });

    const outcome = await runEval({
      config,
      api,
      now: clock.now,
      sleep,
      createId: createSequentialId("id-"),
    });

    const result = outcome.results[0];
    expect(result).toMatchObject({
      passed: false,
      latencyMs: null,
      job: { status: "processing", error: null, completedAt: null },
      message: {
        status: "processing",
        imageUrl: null,
        mimeType: null,
        width: null,
        height: null,
        error: null,
      },
      error: {
        stage: "timeout",
        message:
          "Timed out after 5000ms waiting for job job-1 to reach a terminal status (last status: processing)",
      },
      timings: {
        generateRequestMs: 0,
        pollDurationMs: 6000,
        imageDownloadMs: null,
        pollCount: 4,
      },
      image: null,
    });
    expect(result?.failureReasons[0]).toBe(
      "timeout: Timed out after 5000ms waiting for job job-1 to reach a terminal status (last status: processing)",
    );
    expect(api.callsOf("getJob")).toHaveLength(4);
    expect(api.callsOf("downloadImage")).toHaveLength(0);
    expect(sleepCalls).toEqual([1500, 1500, 1500, 1500]);
    expect(outcome.metadata.status).toBe("completed_with_failures");
  });

  it("records failed terminal jobs with measured latency and validation failures", async () => {
    const datasetPath = writeDataset([makeCase("case-job-failed")]);
    const config = makeConfig(datasetPath);
    const { clock, sleep } = createClockHarness();
    const api = new FakeEvalApi({
      getJob: async (_token, jobId): Promise<JobPollResponse> => ({
        job: {
          id: jobId,
          status: "failed",
          error: "provider timeout",
          completedAt: "2026-01-01T00:00:02.000Z",
        },
        message: {
          id: "assistant-1",
          status: "failed",
          imageUrl: null,
          mimeType: null,
          width: null,
          height: null,
          error: "provider timeout",
          completedAt: "2026-01-01T00:00:02.000Z",
        },
      }),
    });

    const outcome = await runEval({
      config,
      api,
      now: clock.now,
      sleep,
      createId: createSequentialId("id-"),
    });

    const result = outcome.results[0];
    expect(result).toMatchObject({
      passed: false,
      latencyMs: 0,
      error: null,
      job: {
        status: "failed",
        error: "provider timeout",
        completedAt: "2026-01-01T00:00:02.000Z",
      },
      message: {
        status: "failed",
        imageUrl: null,
        error: "provider timeout",
      },
      image: null,
      timings: { pollCount: 1, pollDurationMs: 0 },
    });
    const completion = result?.validation.find(
      (check) => check.id === "completion_status",
    );
    expect(completion).toMatchObject({
      pass: false,
      detail:
        "job=failed, message=failed (expected job=captured, message=completed); job error: provider timeout",
    });
    expect(
      result?.validation.find((check) => check.id === "latency"),
    ).toMatchObject({ pass: true, actual: "0ms" });
    expect(result?.failureReasons).toContain(
      "completion_status: job=failed, message=failed (expected job=captured, message=completed); job error: provider timeout",
    );
    expect(result?.failureReasons).toContain(
      "image_url: no image URL in the job message",
    );
    expect(api.callsOf("downloadImage")).toHaveLength(0);
  });

  it("records download failures as validation failures and continues", async () => {
    const datasetPath = writeDataset([
      makeCase("case-404"),
      makeCase("case-throw"),
    ]);
    const config = makeConfig(datasetPath);
    const { clock, sleep } = createClockHarness();
    let downloadCalls = 0;
    const api = new FakeEvalApi({
      downloadImage: async (url) => {
        downloadCalls += 1;
        if (downloadCalls === 1) {
          return {
            attempted: true,
            ok: false,
            status: 404,
            contentType: "text/plain",
            bytes: null,
            buffer: null,
            error: "HTTP 404: missing",
            durationMs: 21,
            finalUrl: url,
          };
        }
        throw new Error("socket hang up");
      },
    });

    const outcome = await runEval({
      config,
      api,
      now: clock.now,
      sleep,
      createId: createSequentialId("id-"),
    });

    expect(outcome.metadata.status).toBe("completed_with_failures");
    const [notFound, thrown] = outcome.results;
    expect(notFound).toMatchObject({
      passed: false,
      error: null,
      latencyMs: 0,
      timings: { imageDownloadMs: 21, pollCount: 1 },
      image: {
        url: "https://cdn.example/generated/image.png",
        localPath: null,
        downloadStatus: 404,
        downloadError: "HTTP 404: missing",
        contentType: "text/plain",
        bytes: null,
        format: null,
        width: null,
        height: null,
        sha256: null,
      },
    });
    expect(
      notFound?.validation.find((check) => check.id === "image_download"),
    ).toMatchObject({
      pass: false,
      detail: "download failed (HTTP 404): HTTP 404: missing",
    });
    expect(
      notFound?.validation.find((check) => check.id === "latency")?.pass,
    ).toBe(true);
    expect(thrown).toMatchObject({
      passed: false,
      error: null,
      latencyMs: 0,
      image: {
        localPath: null,
        downloadStatus: null,
        downloadError: "socket hang up",
        contentType: null,
        bytes: null,
        format: null,
        width: null,
        height: null,
        sha256: null,
      },
    });
    expect(
      thrown?.validation.find((check) => check.id === "image_download"),
    ).toMatchObject({
      pass: false,
      detail: "download failed: socket hang up",
    });
    expect(downloadCalls).toBe(2);
    expect(outcome.summary.automated).toEqual({
      total: 2,
      passed: 0,
      failed: 2,
      passRate: 0,
      executedTotal: 2,
      prerequisites: 0,
    });
  });

  it("rejects an unknown model override as a global run error", async () => {
    const datasetPath = writeDataset([makeCase("case-a")]);
    const config = makeConfig(datasetPath);
    const { clock, sleep } = createClockHarness();
    const api = new FakeEvalApi();

    const outcome = await runEval({
      config,
      api,
      modelIdOverride: OVERRIDE_UUID,
      now: clock.now,
      sleep,
      createId: createSequentialId("id-"),
    });

    expect(outcome.metadata.status).toBe("error");
    expect(outcome.metadata.error).toBe(
      `Model override "${OVERRIDE_UUID}" was not found in the visible catalog from GET /api/models`,
    );
    expect(outcome.metadata.finishedAt).not.toBeNull();
    expect(outcome.metadata.durationMs).not.toBeNull();
    expect(outcome.results).toEqual([]);
    expect(outcome.summary.automated.total).toBe(0);
    expect(api.callsOf("listModels")).toHaveLength(1);
    expect(api.callsOf("getQuote")).toHaveLength(0);
    expect(api.callsOf("getWallet")).toHaveLength(0);
    expect(api.callsOf("generate")).toHaveLength(0);
    expect(existsSync(join(outcome.runDir, "run.json"))).toBe(true);
    expect(existsSync(join(outcome.runDir, "summary.json"))).toBe(true);
    expect(loadStoredRun(config.resultsDir, outcome.runId).metadata.status).toBe(
      "error",
    );
  });

  it("uses EVAL_MODEL_ID to route cases to a different visible model UUID", async () => {
    const datasetPath = writeDataset([makeCase("case-override")]);
    const config = makeConfig(datasetPath, { EVAL_MODEL_ID: OVERRIDE_UUID });
    const { clock, sleep } = createClockHarness();
    const api = new FakeEvalApi({
      models: [
        {
          id: MODEL_UUID,
          provider: "gemini",
          providerModelId: "gemini-test",
          title: "Gemini Test",
          supportedAspectRatios: ["16:9"],
          supportedResolutions: ["1K"],
          visible: true,
        },
        {
          id: OVERRIDE_UUID,
          provider: "gemini",
          providerModelId: "gemini-override",
          title: "Gemini Override",
          supportedAspectRatios: ["16:9"],
          supportedResolutions: ["1K"],
          visible: true,
        },
      ],
    });

    const outcome = await runEval({
      config,
      api,
      now: clock.now,
      sleep,
      createId: createSequentialId("id-"),
    });

    expect(outcome.metadata.status).toBe("completed");
    expect(outcome.metadata.options.modelIdOverride).toBe(OVERRIDE_UUID);
    const result = outcome.results[0];
    expect(result?.model).toEqual({
      id: OVERRIDE_UUID,
      provider: "gemini",
      providerModelId: "gemini-override",
      title: "Gemini Override",
    });
    expect(api.callsOf("generate")[0]?.args[1]).toMatchObject({
      modelId: OVERRIDE_UUID,
    });
  });

  it("reports missing visible models and invalid quote costs as global run errors", async () => {
    const datasetPath = writeDataset([makeCase("case-global")]);

    const noModelsConfig = makeConfig(datasetPath);
    const noModelsClock = createClockHarness();
    const noModelsApi = new FakeEvalApi({
      models: [
        {
          id: MODEL_UUID,
          provider: "gemini",
          providerModelId: "gemini-test",
          title: "Hidden",
          supportedAspectRatios: ["16:9"],
          supportedResolutions: ["1K"],
          visible: false,
        },
      ],
    });
    const noModels = await runEval({
      config: noModelsConfig,
      api: noModelsApi,
      now: noModelsClock.clock.now,
      sleep: noModelsClock.sleep,
      createId: createSequentialId("id-"),
    });
    expect(noModels.metadata.status).toBe("error");
    expect(noModels.metadata.error).toBe(
      "GET /api/models returned no visible generation models",
    );
    expect(noModels.results).toEqual([]);
    expect(noModelsApi.callsOf("getQuote")).toHaveLength(0);
    expect(noModelsApi.callsOf("generate")).toHaveLength(0);

    const badQuoteConfig = makeConfig(datasetPath);
    const badQuoteClock = createClockHarness();
    const badQuoteApi = new FakeEvalApi({
      getQuote: async () => ({ kind: "generation", coinCost: 0 }),
    });
    const badQuote = await runEval({
      config: badQuoteConfig,
      api: badQuoteApi,
      now: badQuoteClock.clock.now,
      sleep: badQuoteClock.sleep,
      createId: createSequentialId("id-"),
    });
    expect(badQuote.metadata.status).toBe("error");
    expect(badQuote.metadata.error).toBe(
      "POST /api/wallet/quote returned an invalid generation coin cost: 0",
    );
    expect(badQuote.results).toEqual([]);
    expect(badQuoteApi.callsOf("getQuote")).toHaveLength(1);
    expect(badQuoteApi.callsOf("generate")).toHaveLength(0);
  });

  it("fails a case at the account stage when coins are insufficient and bootstrap is disabled", async () => {
    const datasetPath = writeDataset([makeCase("case-poor")]);
    const config = makeConfig(datasetPath);
    const { clock, sleep } = createClockHarness();
    const api = new FakeEvalApi({
      getWallet: async () => ({ balanceCoins: 3, reservedCoins: 0 }),
    });

    const outcome = await runEval({
      config,
      api,
      now: clock.now,
      sleep,
      createId: createSequentialId("id-"),
    });

    expect(outcome.metadata.status).toBe("completed_with_failures");
    const expectedMessage =
      'Insufficient coins for case "case-poor" (family of 1 case(s), 5 coins each): configured-token=3/5. Set EVAL_ALLOW_BOOTSTRAP=true to create extra accounts.';
    const result = outcome.results[0];
    expect(result).toMatchObject({
      passed: false,
      targeted: true,
      latencyMs: null,
      accountId: null,
      model: { id: MODEL_UUID },
      request: null,
      response: null,
      validation: [],
      error: { stage: "account", message: expectedMessage },
      failureReasons: [`account: ${expectedMessage}`],
    });
    expect(api.callsOf("getWallet")).toHaveLength(1);
    expect(api.callsOf("generate")).toHaveLength(0);
  });

  it("bootstraps an extra account when allowed and the configured account lacks coins", async () => {
    const datasetPath = writeDataset([makeCase("case-bootstrap")]);
    const config = makeConfig(datasetPath, {
      EVAL_ALLOW_BOOTSTRAP: "true",
    });
    const { clock, sleep } = createClockHarness();
    let signupEmail = "";
    let verifiedInput: { email: string; otp: string } | null = null;
    const api = new FakeEvalApi({
      signup: async (input) => {
        signupEmail = input.email;
        return { email: input.email, message: "OTP sent" };
      },
      verifyOtp: async (input) => {
        verifiedInput = input;
        return {
          token: "bootstrap-token",
          user: { id: "user-boot", name: "Eval Runner 1" },
        };
      },
      getWallet: async (token) =>
        token === "bootstrap-token"
          ? { balanceCoins: 1000, reservedCoins: 0 }
          : { balanceCoins: 3, reservedCoins: 0 },
    });
    const fetchCalls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      fetchCalls.push(url);
      const [mailbox, domain] = signupEmail.split("@");
      return new Response(
        JSON.stringify({
          items: [
            {
              Content: {
                Headers: {
                  To: [{ Mailbox: mailbox, Domain: domain }],
                },
                Body: "Your verification code is 654321.",
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const outcome = await runEval({
      config,
      api,
      fetchImpl,
      now: clock.now,
      sleep,
      createId: createSequentialId("id-"),
    });

    expect(outcome.metadata.status).toBe("completed");
    expect(outcome.results[0]).toMatchObject({
      passed: true,
      accountId: "bootstrap-1",
      error: null,
    });
    expect(outcome.metadata.accounts).toEqual([
      { id: "configured-token", mode: "token" },
      { id: "bootstrap-1", mode: "bootstrap" },
    ]);
    expect(signupEmail).toMatch(
      /^eval-[a-z0-9]+-1-[a-z0-9]+@eval\.thumbcraft\.local$/,
    );
    expect(api.callsOf("signup")).toHaveLength(1);
    expect(api.callsOf("signup")[0]?.args[0]).toMatchObject({
      name: "Eval Runner 1",
      email: signupEmail,
    });
    expect(verifiedInput).toEqual({ email: signupEmail, otp: "654321" });
    expect(fetchCalls).toEqual([
      "http://localhost:8025/api/v2/messages?limit=200",
    ]);
    expect(api.callsOf("getWallet").map((call) => call.args[0])).toEqual([
      "eval-token",
      "bootstrap-token",
    ]);
    expect(api.callsOf("listModels")[0]?.args[0]).toBe("eval-token");
    expect(api.callsOf("getQuote")[0]?.args[0]).toBe("eval-token");
    expect(api.callsOf("generate")[0]?.args[0]).toBe("bootstrap-token");
  });

  it("initializes a pure bootstrap account when no auth env is configured", async () => {
    const datasetPath = writeDataset([makeCase("case-pure-bootstrap")]);
    const config = makeConfig(datasetPath, { EVAL_AUTH_TOKEN: "" });
    expect(config.auth.mode).toBe("bootstrap");
    const { clock, sleep } = createClockHarness();
    let signupEmail = "";
    const api = new FakeEvalApi({
      signup: async (input) => {
        signupEmail = input.email;
        return { email: input.email };
      },
      verifyOtp: async () => ({
        token: "bootstrap-token",
        user: { id: "user-boot", name: "Eval Runner 1" },
      }),
      getWallet: async () => ({ balanceCoins: 1000, reservedCoins: 0 }),
    });
    const fetchImpl: typeof fetch = async () => {
      const [mailbox, domain] = signupEmail.split("@");
      return new Response(
        JSON.stringify({
          items: [
            {
              Content: {
                Headers: { To: `${mailbox}@${domain}` },
                Body: "Your verification code is 123123.",
              },
            },
          ],
        }),
        { status: 200 },
      );
    };

    const outcome = await runEval({
      config,
      api,
      fetchImpl,
      now: clock.now,
      sleep,
      createId: createSequentialId("id-"),
    });

    expect(outcome.metadata.status).toBe("completed");
    expect(outcome.metadata.api.authMode).toBe("bootstrap");
    expect(outcome.results[0]).toMatchObject({
      passed: true,
      accountId: "bootstrap-1",
    });
    expect(outcome.metadata.accounts).toEqual([
      { id: "bootstrap-1", mode: "bootstrap" },
    ]);
    expect(api.callsOf("verifyOtp")).toHaveLength(1);
    expect(api.callsOf("listModels")[0]?.args[0]).toBe("bootstrap-token");
    expect(api.callsOf("getQuote")[0]?.args[0]).toBe("bootstrap-token");
    expect(api.callsOf("generate")[0]?.args[0]).toBe("bootstrap-token");
  });

  it("records credentials login failures as global run errors", async () => {
    const datasetPath = writeDataset([makeCase("case-login")]);
    const config = makeConfig(datasetPath, {
      EVAL_AUTH_TOKEN: "",
      EVAL_EMAIL: "eval@example.com",
      EVAL_PASSWORD: "wrong-password",
    });
    expect(config.auth.mode).toBe("credentials");
    const { clock, sleep } = createClockHarness();
    const api = new FakeEvalApi({
      login: async () => {
        throw new Error("invalid credentials");
      },
    });

    const outcome = await runEval({
      config,
      api,
      now: clock.now,
      sleep,
      createId: createSequentialId("id-"),
    });

    expect(outcome.metadata.status).toBe("error");
    expect(outcome.metadata.error).toBe(
      "Failed to log in with EVAL_EMAIL/EVAL_PASSWORD: invalid credentials",
    );
    expect(outcome.metadata.accounts).toEqual([]);
    expect(outcome.results).toEqual([]);
    expect(api.callsOf("login")).toHaveLength(1);
    expect(api.callsOf("listModels")).toHaveLength(0);
    expect(api.callsOf("generate")).toHaveLength(0);
    const summary: RunSummary = outcome.summary;
    expect(summary.automated.total).toBe(0);
  });
});
