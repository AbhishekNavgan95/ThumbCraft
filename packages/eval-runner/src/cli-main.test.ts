import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HELP_TEXT } from "./cli-args.js";
import { runCli, type CliIo } from "./cli-main.js";
import type { EnvRecord } from "./env.js";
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
import type { EvalCase } from "./types.js";
import { TOOL_VERSION } from "./version.js";

const MODEL_UUID = "11111111-1111-4111-8111-111111111111";
const OVERRIDE_UUID = "22222222-2222-4222-8222-222222222222";
const FIXED_ISO = "2023-11-14T22:13:20.000Z";

const tempDirs: string[] = [];

function tempDir(prefix?: string): string {
  const dir = makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) removeDir(tempDirs.pop()!);
});

interface CliFixture {
  root: string;
  datasetPath: string;
  resultsDir: string;
  packsDir: string;
  env: EnvRecord;
  offlineEnv: EnvRecord;
  clock: ReturnType<typeof createFakeClock>;
  sleep: (ms: number) => Promise<void>;
  createId: () => string;
}

function setupFixture(
  cases: EvalCase[],
  fixtures: Record<string, Buffer> = {},
): CliFixture {
  const root = tempDir("eval-cli-");
  const datasetRoot = join(root, "dataset");
  for (const [relativePath, buffer] of Object.entries(fixtures)) {
    const target = join(datasetRoot, relativePath);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, buffer);
  }
  const datasetPath = writeTestDataset(datasetRoot, cases);
  const resultsDir = join(root, "results");
  const packsDir = join(root, "packs");
  const clock = createFakeClock(1_700_000_000_000);
  const sleep = (ms: number): Promise<void> => clock.sleep(ms);
  return {
    root,
    datasetPath,
    resultsDir,
    packsDir,
    env: {
      EVAL_AUTH_TOKEN: "eval-token",
      EVAL_DATASET: datasetPath,
      EVAL_RESULTS_DIR: resultsDir,
      EVAL_PACKS_DIR: packsDir,
      EVAL_POLL_INTERVAL_MS: "1500",
      EVAL_POLL_TIMEOUT_MS: "5000",
      EVAL_MAX_CONSECUTIVE_POLL_ERRORS: "2",
    },
    offlineEnv: {
      EVAL_RESULTS_DIR: resultsDir,
      EVAL_PACKS_DIR: packsDir,
    },
    clock,
    sleep,
    createId: createSequentialId("id-"),
  };
}

async function runCliCapture(
  argv: string[],
  overrides: Partial<CliIo> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(argv, {
    isTTY: false,
    ...overrides,
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
  });
  return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
}

async function runFixtureCommand(
  fx: CliFixture,
  argv: string[],
  options: {
    api?: FakeEvalApi;
    env?: EnvRecord;
    cli?: Partial<CliIo>;
  } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const api = options.api ?? new FakeEvalApi();
  return runCliCapture(argv, {
    repoRoot: fx.root,
    env: options.env ?? fx.env,
    apiFactory: () => api,
    now: fx.clock.now,
    sleep: fx.sleep,
    createId: fx.createId,
    ...options.cli,
  });
}

function extractRunId(stdout: string): string {
  const match = stdout.match(/^Run (\S+) — /m);
  if (!match?.[1]) {
    throw new Error(`Could not find a run id in CLI output:\n${stdout}`);
  }
  return match[1];
}

describe("runCli help, version, and usage", () => {
  it("prints help and version and exits 2 for CLI usage errors", async () => {
    const help = await runCliCapture([]);
    expect(help.code).toBe(0);
    expect(help.stdout).toBe(HELP_TEXT);
    expect(help.stderr).toBe("");

    const explicitHelp = await runCliCapture(["--help"]);
    expect(explicitHelp.code).toBe(0);
    expect(explicitHelp.stdout).toBe(HELP_TEXT);

    const subcommandHelp = await runCliCapture(["case", "--help"]);
    expect(subcommandHelp.code).toBe(0);
    expect(subcommandHelp.stdout).toBe(HELP_TEXT);

    const version = await runCliCapture(["--version"]);
    expect(version.code).toBe(0);
    expect(version.stdout).toBe(TOOL_VERSION);
    expect(version.stderr).toBe("");

    const unknownCommand = await runCliCapture(["bogus"]);
    expect(unknownCommand.code).toBe(2);
    expect(unknownCommand.stdout).toBe("");
    expect(unknownCommand.stderr).toContain(
      'Error: Unknown command "bogus"',
    );
    expect(unknownCommand.stderr).toContain(
      'Run "thumbcraft-eval --help" for usage.',
    );

    const missingCaseId = await runCliCapture(["case"]);
    expect(missingCaseId.code).toBe(2);
    expect(missingCaseId.stderr).toContain(
      'Command "case" requires exactly one <caseId> argument',
    );

    const unknownFlag = await runCliCapture(["run", "--nope"]);
    expect(unknownFlag.code).toBe(2);
    expect(unknownFlag.stderr).toContain(
      'Unknown option --nope for command "run"',
    );
  });

  it("reports invalid eval configuration and unknown case ids as exit 1", async () => {
    const fx = setupFixture([makeCase("case-a")]);
    let factoryCalls = 0;

    const noAuth = await runCliCapture(
      ["run", "--dataset", fx.datasetPath, "--results-dir", fx.resultsDir],
      {
        repoRoot: fx.root,
        env: { EVAL_ALLOW_BOOTSTRAP: "false" },
        apiFactory: () => {
          factoryCalls += 1;
          return new FakeEvalApi();
        },
        now: fx.clock.now,
        sleep: fx.sleep,
        createId: fx.createId,
      },
    );
    expect(noAuth.code).toBe(1);
    expect(noAuth.stderr).toContain("Error: No auth configured");
    expect(factoryCalls).toBe(0);

    const badModelOverride = await runFixtureCommand(fx, [
      "run",
      "--model-id",
      "not-a-uuid",
    ]);
    expect(badModelOverride.code).toBe(1);
    expect(badModelOverride.stderr).toContain(
      'Error: --model-id must be a UUID, received "not-a-uuid"',
    );

    const unknownCase = await runFixtureCommand(fx, [
      "case",
      "does-not-exist",
    ]);
    expect(unknownCase.code).toBe(1);
    expect(unknownCase.stderr).toContain(
      "Error: Unknown case id(s): does-not-exist",
    );
  });
});

describe("runCli run and case commands", () => {
  it("runs the full dataset with path overrides and prints a completed summary", async () => {
    const fixturePng = makePng(640, 360, 96);
    const fx = setupFixture(
      [
        makeCase("case-a", {
          category: "reference-image",
          referenceImage: "fixtures/ref.png",
        }),
        makeCase("case-b", {
          preferences: { includeText: true, textContent: "BOLD" },
        }),
      ],
      { "fixtures/ref.png": fixturePng },
    );
    const api = new FakeEvalApi();

    const result = await runFixtureCommand(
      fx,
      [
        "run",
        "--dataset",
        fx.datasetPath,
        "--results-dir",
        fx.resultsDir,
        "--packs-dir",
        fx.packsDir,
      ],
      { api, env: { EVAL_AUTH_TOKEN: "eval-token" } },
    );

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const runId = extractRunId(result.stdout);
    expect(runId).toMatch(
      /^2023-11-14T22-13-20-000Z-[0-9a-f]+$/,
    );
    expect(result.stdout).toContain(`Run ${runId} — completed`);
    expect(result.stdout).toContain(
      `Results: ${join(fx.resultsDir, runId)}`,
    );
    expect(result.stdout).toContain(
      "Structural (targeted): 2/2 passed (100.0%), 0 failed; executed 2 case(s) including 0 prerequisite(s)",
    );
    expect(result.stdout).toContain("Manual review: 0/2 reviewed, 2 pending");
    expect(result.stdout).toContain("  PASS case-a (0ms)");
    expect(result.stdout).toContain("  PASS case-b (0ms)");

    expect(api.callsOf("listModels")).toHaveLength(1);
    expect(api.callsOf("generate")).toHaveLength(2);
    expect(api.callsOf("generate")[0]?.args[1]).toMatchObject({
      originalPrompt: "Prompt for case-a",
      modelId: MODEL_UUID,
      requiredAspectRatio: "16:9",
      requiredResolution: "1K",
      preferences: { includeText: "No" },
      referenceImageUrls: ["https://cdn.example/uploads/ref.png"],
    });

    const stored = loadStoredRun(fx.resultsDir, runId);
    expect(stored.metadata.status).toBe("completed");
    expect(stored.metadata.options).toEqual({
      modelIdOverride: null,
      pollIntervalMs: 1500,
      pollTimeoutMs: 180_000,
      maxConsecutivePollErrors: 3,
      structuralOnly: false,
    });
    expect(stored.results).toHaveLength(2);
    expect(stored.results.every((item) => item.passed)).toBe(true);
    expect(stored.results[0]?.reference).toMatchObject({
      fixturePath: "fixtures/ref.png",
      filename: "ref.png",
    });
    expect(
      existsSync(join(stored.runDir, "inputs", "fixtures", "case-a", "ref.png")),
    ).toBe(true);
    expect(existsSync(join(stored.runDir, "images", "case-a.png"))).toBe(true);
    expect(existsSync(join(stored.runDir, "images", "case-b.png"))).toBe(true);
  });

  it("uses --model-id to route generation to another visible model", async () => {
    const fx = setupFixture([makeCase("override-case")]);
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

    const result = await runFixtureCommand(
      fx,
      ["run", "--model-id", OVERRIDE_UUID],
      { api },
    );

    expect(result.code).toBe(0);
    const runId = extractRunId(result.stdout);
    const stored = loadStoredRun(fx.resultsDir, runId);
    expect(stored.metadata.options.modelIdOverride).toBe(OVERRIDE_UUID);
    expect(stored.results[0]?.model).toEqual({
      id: OVERRIDE_UUID,
      provider: "gemini",
      providerModelId: "gemini-override",
      title: "Gemini Override",
    });
    expect(api.callsOf("generate")[0]?.args[1]).toMatchObject({
      modelId: OVERRIDE_UUID,
    });
  });

  it("exits 1 with failed-case details while still running remaining cases", async () => {
    const fx = setupFixture([
      makeCase("case-fail"),
      makeCase("case-ok"),
    ]);
    const api = new FakeEvalApi({
      getJob: async (_token, jobId) => {
        if (jobId === "job-1") {
          return {
            job: {
              id: jobId,
              status: "failed",
              error: "provider timeout",
              completedAt: "2026-01-01T00:00:00.000Z",
            },
            message: {
              id: "assistant-1",
              status: "failed",
              imageUrl: null,
              mimeType: null,
              width: null,
              height: null,
              error: "provider timeout",
              completedAt: "2026-01-01T00:00:00.000Z",
            },
          };
        }
        return {
          job: {
            id: jobId,
            status: "captured",
            error: null,
            completedAt: "2026-01-01T00:00:00.000Z",
          },
          message: {
            id: "assistant-2",
            status: "completed",
            imageUrl: "https://cdn.example/generated/ok.png",
            mimeType: "image/png",
            width: 1024,
            height: 576,
            error: null,
            completedAt: "2026-01-01T00:00:00.000Z",
          },
        };
      },
    });

    const result = await runFixtureCommand(fx, ["run"], { api });

    expect(result.code).toBe(1);
    expect(result.stderr).toBe("");
    const runId = extractRunId(result.stdout);
    expect(result.stdout).toContain(`Run ${runId} — completed_with_failures`);
    expect(result.stdout).toContain(
      "Structural (targeted): 1/2 passed (50.0%), 1 failed; executed 2 case(s) including 0 prerequisite(s)",
    );
    expect(result.stdout).toContain("  FAIL case-fail");
    expect(result.stdout).toContain(
      "completion_status: job=failed, message=failed (expected job=captured, message=completed); job error: provider timeout",
    );
    expect(result.stdout).toContain("  PASS case-ok");

    const stored = loadStoredRun(fx.resultsDir, runId);
    expect(stored.metadata.status).toBe("completed_with_failures");
    expect(
      stored.results.map((item) => [item.caseId, item.passed]),
    ).toEqual([
      ["case-fail", false],
      ["case-ok", true],
    ]);
    expect(stored.summary.automated).toMatchObject({
      total: 2,
      passed: 1,
      failed: 1,
      passRate: 0.5,
    });
  });

  it("exits 1 and reports global run errors", async () => {
    const fx = setupFixture([makeCase("case-a")]);
    const api = new FakeEvalApi({ models: [] });

    const result = await runFixtureCommand(fx, ["run"], { api });

    expect(result.code).toBe(1);
    const runId = extractRunId(result.stdout);
    expect(result.stdout).toContain(`Run ${runId} — error`);
    expect(result.stdout).toContain(
      "Run error: GET /api/models returned no visible generation models",
    );
    expect(result.stderr).toContain(
      "Run failed: GET /api/models returned no visible generation models",
    );
    expect(api.callsOf("generate")).toHaveLength(0);

    const stored = loadStoredRun(fx.resultsDir, runId);
    expect(stored.metadata.status).toBe("error");
    expect(stored.metadata.error).toBe(
      "GET /api/models returned no visible generation models",
    );
    expect(stored.results).toEqual([]);
  });

  it("runs only the requested case plus its prerequisites", async () => {
    const fx = setupFixture([
      makeCase("parent-case"),
      makeCase("unrelated-case"),
      makeCase("child-case", { continueFrom: "parent-case" }),
    ]);
    const api = new FakeEvalApi();

    const result = await runFixtureCommand(
      fx,
      ["case", "child-case"],
      { api },
    );

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const runId = extractRunId(result.stdout);
    expect(result.stdout).toContain(
      "Structural (targeted): 1/1 passed (100.0%), 0 failed; executed 2 case(s) including 1 prerequisite(s)",
    );
    expect(result.stdout).toContain(
      "  PASS parent-case [prerequisite] (0ms)",
    );
    expect(result.stdout).toContain("  PASS child-case (0ms)");

    expect(api.callsOf("generate")).toHaveLength(2);
    expect(api.callsOf("generate")[0]?.args[1]).toMatchObject({
      originalPrompt: "Prompt for parent-case",
    });
    expect(api.callsOf("generate")[1]?.args[1]).toMatchObject({
      originalPrompt: "Prompt for child-case",
      sessionId: "session-1",
    });

    const stored = loadStoredRun(fx.resultsDir, runId);
    expect(stored.metadata.dataset).toMatchObject({
      selectedCaseIds: ["child-case"],
      executedCaseIds: ["parent-case", "child-case"],
    });
    expect(
      stored.results.map((item) => ({
        caseId: item.caseId,
        targeted: item.targeted,
        passed: item.passed,
      })),
    ).toEqual([
      { caseId: "parent-case", targeted: false, passed: true },
      { caseId: "child-case", targeted: true, passed: true },
    ]);
  });
});

describe("runCli pack and report commands", () => {
  it("builds a proof pack from an explicit or latest run", async () => {
    const fixturePng = makePng(640, 360, 96);
    const fx = setupFixture(
      [
        makeCase("case-a", {
          title: "Reviewed Case",
          referenceImage: "fixtures/ref.png",
        }),
        makeCase("case-b", { title: "Pending Case" }),
      ],
      { "fixtures/ref.png": fixturePng },
    );
    const runResult = await runFixtureCommand(fx, ["run"]);
    expect(runResult.code).toBe(0);
    const runId = extractRunId(runResult.stdout);

    const reviewResult = await runFixtureCommand(
      fx,
      [
        "review",
        runId,
        "case-a",
        "--reviewer",
        "Alice",
        "--verdict",
        "pass",
        "--scores",
        "promptAdherence=5,composition=4",
        "--notes",
        "Looks good",
      ],
      { env: fx.offlineEnv },
    );
    expect(reviewResult.code).toBe(0);

    const explicitPack = await runFixtureCommand(fx, ["pack", runId], {
      env: fx.offlineEnv,
    });
    expect(explicitPack.code).toBe(0);
    expect(explicitPack.stderr).toBe("");
    const packDir = join(fx.packsDir, `thumbcraft-eval-${runId}`);
    const zipPath = join(fx.packsDir, `thumbcraft-eval-${runId}.zip`);
    expect(explicitPack.stdout).toContain(
      `Proof pack built for run "${runId}"`,
    );
    expect(explicitPack.stdout).toContain(`Pack folder: ${packDir}`);
    expect(explicitPack.stdout).toContain(`Zip: ${zipPath}`);
    expect(explicitPack.stdout).toContain("Cases: 2");
    expect(explicitPack.stdout).toContain(
      `Manifest: ${join(packDir, "manifest.json")}`,
    );
    for (const relative of [
      "README.md",
      "manifest.json",
      "run.json",
      "summary.json",
      "summary.md",
      "reviews.json",
      "cases/case-a/case.json",
      "cases/case-a/result.json",
      "cases/case-a/review.json",
      "cases/case-a/image.png",
      "cases/case-a/reference.png",
      "cases/case-b/case.json",
      "cases/case-b/result.json",
      "cases/case-b/review.json",
      "cases/case-b/image.png",
    ]) {
      expect(existsSync(join(packDir, relative)), relative).toBe(true);
    }
    expect(existsSync(zipPath)).toBe(true);

    const manifest = JSON.parse(
      readFileSync(join(packDir, "manifest.json"), "utf8"),
    ) as {
      kind: string;
      runId: string;
      generatedAt: string;
      automated: Record<string, unknown>;
      manualReview: Record<string, unknown>;
      warnings: string[];
      cases: Array<{
        caseId: string;
        targeted: boolean;
        automatedPassed: boolean;
        manualReview: Record<string, unknown>;
        files: Record<string, string | null>;
      }>;
    };
    expect(manifest).toMatchObject({
      kind: "thumbcraft-eval-proof-pack",
      runId,
      generatedAt: FIXED_ISO,
      automated: { total: 2, passed: 2, failed: 0, passRate: 1 },
      manualReview: {
        total: 2,
        reviewed: 1,
        passed: 1,
        failed: 0,
        pending: 1,
      },
      warnings: [],
    });
    const caseA = manifest.cases.find((item) => item.caseId === "case-a");
    expect(caseA).toMatchObject({
      targeted: true,
      automatedPassed: true,
      manualReview: {
        status: "reviewed",
        verdict: "pass",
        reviewer: "Alice",
        reviewedAt: FIXED_ISO,
      },
      files: {
        image: "cases/case-a/image.png",
        reference: "cases/case-a/reference.png",
      },
    });
    const caseB = manifest.cases.find((item) => item.caseId === "case-b");
    expect(caseB?.manualReview).toEqual({
      status: "pending",
      verdict: null,
      reviewer: null,
      reviewedAt: null,
    });

    const latestPack = await runFixtureCommand(fx, ["pack"], {
      env: fx.offlineEnv,
    });
    expect(latestPack.code).toBe(0);
    expect(latestPack.stdout).toContain(
      `Proof pack built for run "${runId}"`,
    );
    expect(existsSync(join(packDir, "README.md"))).toBe(true);
  });

  it("prints stored run reports as text or JSON, including review status", async () => {
    const fx = setupFixture([
      makeCase("case-a"),
      makeCase("case-b"),
    ]);
    const runResult = await runFixtureCommand(fx, ["run"]);
    expect(runResult.code).toBe(0);
    const runId = extractRunId(runResult.stdout);

    const reviewResult = await runFixtureCommand(
      fx,
      [
        "review",
        runId,
        "case-a",
        "--reviewer",
        "Alice",
        "--verdict",
        "fail",
        "--scores",
        "composition=2",
        "--dimension-note",
        "composition=Awkward crop",
        "--notes",
        "Needs work",
      ],
      { env: fx.offlineEnv },
    );
    expect(reviewResult.code).toBe(0);

    const listText = await runFixtureCommand(fx, ["report", "--list"], {
      env: fx.offlineEnv,
    });
    expect(listText.code).toBe(0);
    expect(listText.stderr).toBe("");
    expect(listText.stdout).toContain(
      "Run ID | Created | Status | Automated | Pass rate | Manual review",
    );
    expect(listText.stdout).toContain(
      `${runId} | ${FIXED_ISO} | completed | 2/2 (failed 0) | 100.0% | 1 reviewed / 1 pending`,
    );

    const listJson = await runFixtureCommand(
      fx,
      ["report", "--list", "--json"],
      { env: fx.offlineEnv },
    );
    expect(listJson.code).toBe(0);
    expect(JSON.parse(listJson.stdout)).toEqual([
      {
        runId,
        createdAt: FIXED_ISO,
        finishedAt: FIXED_ISO,
        status: "completed",
        total: 2,
        passed: 2,
        failed: 0,
        passRate: 1,
        manualReviewed: 1,
        manualPending: 1,
        judgePassed: 0,
        judgeFailed: 0,
        evalPassRate: 1,
      },
    ]);

    const reportText = await runFixtureCommand(fx, ["report", runId], {
      env: fx.offlineEnv,
    });
    expect(reportText.code).toBe(0);
    expect(reportText.stderr).toBe("");
    expect(reportText.stdout).toContain(`Run: ${runId}`);
    expect(reportText.stdout).toContain(`Status: completed | Created: ${FIXED_ISO} | Finished: ${FIXED_ISO}`);
    expect(reportText.stdout).toContain("Dataset: Test Dataset (test-dataset)");
    expect(reportText.stdout).toContain("API: http://localhost:3000 (token auth)");
    expect(reportText.stdout).toContain(
      "Structural (targeted): 2/2 passed (100.0%), 0 failed",
    );
    expect(reportText.stdout).toContain(
      "Manual review: 1/2 reviewed (0 pass, 1 fail), 1 pending",
    );
    expect(reportText.stdout).toContain("  PASS case-a");
    expect(reportText.stdout).toContain("  PASS case-b");
    expect(reportText.stdout).toContain(
      `manual=FAIL by Alice at ${FIXED_ISO}`,
    );
    expect(reportText.stdout).toContain("manual=pending");
    expect(reportText.stdout).toContain(
      "Dimensions: promptAdherence=na, composition=2 (Awkward crop), visualQuality=na, textAccuracy=na, faceEmphasis=na, overallSuitability=na",
    );
    expect(reportText.stdout).toContain("Review notes: Needs work");

    const reportJson = await runFixtureCommand(
      fx,
      ["report", runId, "--json"],
      { env: fx.offlineEnv },
    );
    expect(reportJson.code).toBe(0);
    const parsed = JSON.parse(reportJson.stdout);
    expect(parsed).toEqual(loadStoredRun(fx.resultsDir, runId).summary);
    expect(parsed.automated).toMatchObject({
      total: 2,
      passed: 2,
      failed: 0,
      passRate: 1,
    });
    expect(parsed.manualReview).toMatchObject({
      total: 2,
      reviewed: 1,
      passed: 0,
      failed: 1,
      pending: 1,
    });

    const latestReport = await runFixtureCommand(fx, ["report"], {
      env: fx.offlineEnv,
    });
    expect(latestReport.code).toBe(0);
    expect(latestReport.stdout).toContain(`Run: ${runId}`);
  });

  it("handles empty result directories and missing runs with clear errors", async () => {
    const emptyRoot = tempDir("eval-cli-empty-");
    const emptyEnv: EnvRecord = {
      EVAL_RESULTS_DIR: join(emptyRoot, "results"),
      EVAL_PACKS_DIR: join(emptyRoot, "packs"),
    };

    const listEmpty = await runCliCapture(["report", "--list"], {
      repoRoot: emptyRoot,
      env: emptyEnv,
    });
    expect(listEmpty.code).toBe(0);
    expect(listEmpty.stdout).toBe("No stored eval runs found.");

    const listEmptyJson = await runCliCapture(
      ["report", "--list", "--json"],
      { repoRoot: emptyRoot, env: emptyEnv },
    );
    expect(listEmptyJson.code).toBe(0);
    expect(JSON.parse(listEmptyJson.stdout)).toEqual([]);

    const reportEmpty = await runCliCapture(["report"], {
      repoRoot: emptyRoot,
      env: emptyEnv,
    });
    expect(reportEmpty.code).toBe(1);
    expect(reportEmpty.stderr).toContain(
      "Error: No stored eval runs found under",
    );

    const packEmpty = await runCliCapture(["pack"], {
      repoRoot: emptyRoot,
      env: emptyEnv,
    });
    expect(packEmpty.code).toBe(1);
    expect(packEmpty.stderr).toContain(
      "Error: No stored eval runs found under",
    );

    const fx = setupFixture([makeCase("case-a")]);
    const runResult = await runFixtureCommand(fx, ["run"]);
    expect(runResult.code).toBe(0);

    const missingReport = await runFixtureCommand(
      fx,
      ["report", "missing-run"],
      { env: fx.offlineEnv },
    );
    expect(missingReport.code).toBe(1);
    expect(missingReport.stderr).toContain(
      'Error: Run "missing-run" not found',
    );

    const badRunId = await runFixtureCommand(
      fx,
      ["report", "../outside"],
      { env: fx.offlineEnv },
    );
    expect(badRunId.code).toBe(1);
    expect(badRunId.stderr).toContain("Error: Invalid run id");

    const missingPack = await runFixtureCommand(
      fx,
      ["pack", "missing-run"],
      { env: fx.offlineEnv },
    );
    expect(missingPack.code).toBe(1);
    expect(missingPack.stderr).toContain(
      'Error: Run "missing-run" not found',
    );
  });
});

describe("runCli review command", () => {
  it("records non-interactive reviews with flags, updates summaries, and preserves automated results", async () => {
    const fx = setupFixture([
      makeCase("case-a"),
      makeCase("case-b"),
    ]);
    const runResult = await runFixtureCommand(fx, ["run"]);
    expect(runResult.code).toBe(0);
    const runId = extractRunId(runResult.stdout);

    const missingFlags = await runFixtureCommand(
      fx,
      ["review", runId, "case-a"],
      { env: fx.offlineEnv },
    );
    expect(missingFlags.code).toBe(1);
    expect(missingFlags.stderr).toContain(
      "Error: Non-interactive review requires --reviewer <name> and --verdict <pass|fail>.",
    );
    expect(missingFlags.stderr).toContain("Example: pnpm eval:review");
    expect(
      existsSync(join(fx.resultsDir, runId, "reviews.json")),
    ).toBe(false);

    const first = await runFixtureCommand(
      fx,
      [
        "review",
        runId,
        "case-a",
        "--reviewer",
        "Alice",
        "--verdict",
        "pass",
        "--scores",
        "promptAdherence=5,composition=4",
        "--score",
        "visualQuality=3",
        "--dimension-note",
        "promptAdherence=Matches brief",
        "--dimension-note=composition=Nice layout",
        "--notes",
        "Overall solid",
      ],
      { env: fx.offlineEnv },
    );
    expect(first.code).toBe(0);
    expect(first.stderr).toBe("");
    expect(first.stdout).toContain(
      `Recorded manual review for case "case-a" in run "${runId}"`,
    );
    expect(first.stdout).toContain("Reviewer: Alice | Verdict: PASS");
    expect(first.stdout).toContain(
      "Manual review progress: 1/2 reviewed (1 pass, 0 fail, 1 pending)",
    );
    expect(first.stdout).toContain(
      "Automated result unchanged: 2/2 passed (100.0%)",
    );
    expect(first.stdout).toContain(
      `Files: ${join(fx.resultsDir, runId, "reviews.json")}, ${join(fx.resultsDir, runId)}/summary.json, ${join(fx.resultsDir, runId)}/summary.md`,
    );

    const reviewFile = JSON.parse(
      readFileSync(join(fx.resultsDir, runId, "reviews.json"), "utf8"),
    );
    expect(reviewFile).toEqual({
      schemaVersion: 1,
      runId,
      updatedAt: FIXED_ISO,
      reviews: {
        "case-a": {
          caseId: "case-a",
          reviewer: "Alice",
          reviewedAt: FIXED_ISO,
          verdict: "pass",
          dimensions: {
            promptAdherence: { score: 5, notes: "Matches brief" },
            composition: { score: 4, notes: "Nice layout" },
            visualQuality: { score: 3 },
            textAccuracy: { score: "na" },
            faceEmphasis: { score: "na" },
            overallSuitability: { score: "na" },
          },
          notes: "Overall solid",
        },
      },
    });

    const storedAfterFirst = loadStoredRun(fx.resultsDir, runId);
    expect(storedAfterFirst.summary.automated).toMatchObject({
      total: 2,
      passed: 2,
      failed: 0,
      passRate: 1,
    });
    expect(storedAfterFirst.summary.manualReview).toMatchObject({
      total: 2,
      reviewed: 1,
      passed: 1,
      failed: 0,
      pending: 1,
    });
    expect(storedAfterFirst.results.every((item) => item.passed)).toBe(true);
    expect(
      readFileSync(join(fx.resultsDir, runId, "summary.md"), "utf8"),
    ).toContain("Matches brief");

    const second = await runFixtureCommand(
      fx,
      [
        "review",
        runId,
        "case-b",
        "--reviewer",
        "Bob",
        "--verdict",
        "fail",
        "--score",
        "overallSuitability=2",
        "--notes",
        "Not suitable",
      ],
      { env: fx.offlineEnv },
    );
    expect(second.code).toBe(0);
    expect(second.stdout).toContain("Reviewer: Bob | Verdict: FAIL");
    expect(second.stdout).toContain(
      "Manual review progress: 2/2 reviewed (1 pass, 1 fail, 0 pending)",
    );

    const finalStored = loadStoredRun(fx.resultsDir, runId);
    expect(finalStored.reviews?.reviews["case-a"]?.reviewer).toBe("Alice");
    expect(finalStored.reviews?.reviews["case-b"]).toMatchObject({
      reviewer: "Bob",
      verdict: "fail",
      notes: "Not suitable",
    });
    expect(finalStored.summary.manualReview).toMatchObject({
      total: 2,
      reviewed: 2,
      passed: 1,
      failed: 1,
      pending: 0,
    });
    expect(finalStored.summary.automated.passed).toBe(2);
  });

  it("rejects invalid review inputs and unknown cases", async () => {
    const fx = setupFixture([makeCase("case-a")]);
    const runResult = await runFixtureCommand(fx, ["run"]);
    expect(runResult.code).toBe(0);
    const runId = extractRunId(runResult.stdout);

    const unknownCase = await runFixtureCommand(
      fx,
      [
        "review",
        runId,
        "not-executed",
        "--reviewer",
        "Alice",
        "--verdict",
        "pass",
      ],
      { env: fx.offlineEnv },
    );
    expect(unknownCase.code).toBe(1);
    expect(unknownCase.stderr).toContain(
      'Error: Case "not-executed" was not executed in run',
    );

    const badVerdict = await runFixtureCommand(
      fx,
      [
        "review",
        runId,
        "case-a",
        "--reviewer",
        "Alice",
        "--verdict",
        "maybe",
      ],
      { env: fx.offlineEnv },
    );
    expect(badVerdict.code).toBe(1);
    expect(badVerdict.stderr).toContain(
      'Error: Verdict must be "pass" or "fail", received "maybe"',
    );

    const badDimension = await runFixtureCommand(
      fx,
      [
        "review",
        runId,
        "case-a",
        "--reviewer",
        "Alice",
        "--verdict",
        "pass",
        "--scores",
        "nope=4",
      ],
      { env: fx.offlineEnv },
    );
    expect(badDimension.code).toBe(1);
    expect(badDimension.stderr).toContain(
      'Error: Unknown review dimension "nope"',
    );

    const badScore = await runFixtureCommand(
      fx,
      [
        "review",
        runId,
        "case-a",
        "--reviewer",
        "Alice",
        "--verdict",
        "pass",
        "--score",
        "composition=9",
      ],
      { env: fx.offlineEnv },
    );
    expect(badScore.code).toBe(1);
    expect(badScore.stderr).toContain(
      'Error: Score must be 1-5 or "na", received "9"',
    );

    const missingRun = await runFixtureCommand(
      fx,
      [
        "review",
        "missing-run",
        "case-a",
        "--reviewer",
        "Alice",
        "--verdict",
        "pass",
      ],
      { env: fx.offlineEnv },
    );
    expect(missingRun.code).toBe(1);
    expect(missingRun.stderr).toContain(
      'Error: Run "missing-run" not found',
    );

    expect(
      existsSync(join(fx.resultsDir, runId, "reviews.json")),
    ).toBe(false);
  });

  it("falls back to interactive TTY prompts with validation retries", async () => {
    const fx = setupFixture([
      makeCase("case-a"),
      makeCase("case-b"),
    ]);
    const runResult = await runFixtureCommand(fx, ["run"]);
    expect(runResult.code).toBe(0);
    const runId = extractRunId(runResult.stdout);

    const answers = [
      "   ",
      "Bob",
      "maybe",
      "fail",
      "4",
      "bad",
      "3",
      "na",
      "5",
      "2",
      "",
      "  Interactive notes  ",
    ];
    const questions: string[] = [];
    let index = 0;

    const review = await runFixtureCommand(fx, ["review", runId, "case-a"], {
      env: fx.offlineEnv,
      cli: {
        isTTY: true,
        ask: async (question) => {
          questions.push(question);
          const answer = answers[index] ?? "";
          index += 1;
          return answer;
        },
      },
    });

    expect(review.code).toBe(0);
    expect(index).toBe(answers.length);
    expect(questions).toEqual([
      "Reviewer name: ",
      "Reviewer name: ",
      "Verdict (pass/fail): ",
      "Verdict (pass/fail): ",
      "promptAdherence score (1-5 or na) [na]: ",
      "composition score (1-5 or na) [na]: ",
      "composition score (1-5 or na) [na]: ",
      "visualQuality score (1-5 or na) [na]: ",
      "textAccuracy score (1-5 or na) [na]: ",
      "faceEmphasis score (1-5 or na) [na]: ",
      "overallSuitability score (1-5 or na) [na]: ",
      "Overall notes (optional): ",
    ]);
    expect(review.stderr).toContain("Reviewer name is required.");
    expect(review.stderr).toContain(
      'Verdict must be "pass" or "fail", received "maybe"',
    );
    expect(review.stderr).toContain(
      'Score must be 1-5 or "na", received "bad"',
    );
    expect(review.stdout).toContain("Reviewer: Bob | Verdict: FAIL");
    expect(review.stdout).toContain(
      "Manual review progress: 1/2 reviewed (0 pass, 1 fail, 1 pending)",
    );
    expect(review.stdout).toContain(
      "Automated result unchanged: 2/2 passed (100.0%)",
    );

    const stored = loadStoredRun(fx.resultsDir, runId);
    expect(stored.reviews?.reviews["case-a"]).toEqual({
      caseId: "case-a",
      reviewer: "Bob",
      reviewedAt: FIXED_ISO,
      verdict: "fail",
      dimensions: {
        promptAdherence: { score: 4 },
        composition: { score: 3 },
        visualQuality: { score: "na" },
        textAccuracy: { score: 5 },
        faceEmphasis: { score: 2 },
        overallSuitability: { score: "na" },
      },
      notes: "Interactive notes",
    });
  });
});
