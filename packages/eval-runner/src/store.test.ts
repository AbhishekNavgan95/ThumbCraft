import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createExecutionPlan, loadDataset } from "./dataset.js";
import {
  ensureRunDirectory,
  generateRunId,
  listRunItems,
  loadStoredRun,
  readCaseResults,
  readReviews,
  readRunMetadata,
  resolveLatestRunId,
  RunStoreError,
  saveRunSummary,
  snapshotRunInputs,
  validateRunId,
  writeCaseResult,
  writeRunMetadata,
} from "./store.js";
import {
  makeCase,
  makeCaseResult,
  makePng,
  makeTempDir,
  removeDir,
  writeTestDataset,
} from "./test/helpers.js";
import type { RunMetadata } from "./types.js";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = makeTempDir();
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) removeDir(tempDirs.pop()!);
});

function makeMetadata(runId: string, overrides: Partial<RunMetadata> = {}): RunMetadata {
  return {
    schemaVersion: 1,
    kind: "thumbcraft-eval-run",
    runId,
    createdAt: "2026-01-02T03:00:00.000Z",
    finishedAt: "2026-01-02T03:05:00.000Z",
    durationMs: 300_000,
    status: "completed",
    error: null,
    tool: { name: "@thumbcraft/eval-runner", version: "0.1.0" },
    environment: { node: process.version, platform: process.platform },
    dataset: {
      schemaVersion: 1,
      name: "test-dataset",
      title: "Test Dataset",
      caseCount: 2,
      selectedCaseIds: ["case-a"],
      executedCaseIds: ["case-a"],
    },
    api: { baseUrl: "http://localhost:3000", authMode: "token" },
    options: {
      modelIdOverride: null,
      pollIntervalMs: 1500,
      pollTimeoutMs: 180_000,
      maxConsecutivePollErrors: 3,
      structuralOnly: true,
    },
    promptFingerprint: null,
    llmJudge: null,
    accounts: [{ id: "configured-token", mode: "token" }],
    ...overrides,
  };
}

describe("run ids and layout", () => {
  it("validates and generates run ids", () => {
    expect(validateRunId("2026-01-02T03-04-05-000Z-abc123")).toBe(
      "2026-01-02T03-04-05-000Z-abc123",
    );
    expect(validateRunId("  run_1.2-3  ")).toBe("run_1.2-3");
    for (const bad of ["", ".", "..", "../x", "a/b", "a\\b", "-leading", "a b", "a..b", "x".repeat(201)]) {
      expect(() => validateRunId(bad)).toThrow(RunStoreError);
    }
    expect(
      generateRunId(new Date("2026-01-02T03:04:05.678Z"), () => "abc123"),
    ).toBe("2026-01-02T03-04-05-678Z-abc123");
  });

  it("creates the expected run directory structure", () => {
    const resultsDir = tempDir();
    const runDir = ensureRunDirectory(resultsDir, "run-1");
    expect(runDir).toBe(join(resultsDir, "run-1"));
    for (const sub of [
      "inputs",
      join("inputs", "cases"),
      join("inputs", "fixtures"),
      "results",
      "images",
    ]) {
      expect(existsSync(join(runDir, sub))).toBe(true);
    }
  });

  it("snapshots dataset manifest, selected cases, plan, and fixtures", () => {
    const dataRoot = tempDir();
    mkdirSync(join(dataRoot, "fixtures"), { recursive: true });
    const png = makePng(64, 64);
    writeFileSync(join(dataRoot, "fixtures", "ref.png"), png);
    writeTestDataset(dataRoot, [
      makeCase("parent-case", { referenceImage: "fixtures/ref.png" }),
      makeCase("child-case", { continueFrom: "parent-case" }),
      makeCase("unused-case"),
    ]);
    const dataset = loadDataset(join(dataRoot, "dataset.json"));
    const plan = createExecutionPlan(dataset.cases, ["child-case"]);
    const resultsDir = tempDir();
    const runDir = ensureRunDirectory(resultsDir, "run-snap");
    snapshotRunInputs({ runDir, dataset, plan, runId: "run-snap" });

    const inputs = join(runDir, "inputs");
    expect(readFileSync(join(inputs, "dataset.json"), "utf8")).toBe(
      readFileSync(dataset.manifestPath, "utf8"),
    );
    expect(existsSync(join(inputs, "cases", "parent-case.json"))).toBe(true);
    expect(existsSync(join(inputs, "cases", "child-case.json"))).toBe(true);
    expect(existsSync(join(inputs, "cases", "unused-case.json"))).toBe(false);
    expect(readFileSync(join(inputs, "fixtures", "parent-case", "ref.png")).equals(png)).toBe(true);
    const planJson = JSON.parse(readFileSync(join(inputs, "plan.json"), "utf8"));
    expect(planJson).toMatchObject({
      schemaVersion: 1,
      runId: "run-snap",
      dataset: { name: "test-dataset", title: "Test Dataset" },
      selectedCaseIds: ["child-case"],
      orderedCaseIds: ["parent-case", "child-case"],
      targetedCaseIds: ["child-case"],
      dependencies: { "parent-case": [], "child-case": ["parent-case"] },
    });
    expect(planJson.cases).toEqual([
      {
        id: "parent-case",
        caseFile: "cases/parent-case.json",
        referenceImage: "fixtures/ref.png",
      },
      { id: "child-case", caseFile: "cases/child-case.json" },
    ]);
  });
});

describe("storing and loading runs", () => {
  it("persists metadata, case results, reviews, and summaries", () => {
    const resultsDir = tempDir();
    const runId = "run-1";
    ensureRunDirectory(resultsDir, runId);
    const metadata = makeMetadata(runId);
    writeRunMetadata(resultsDir, metadata);
    expect(readRunMetadata(resultsDir, runId)).toEqual(metadata);

    const resultA = makeCaseResult(runId, "case-a", { passed: true, latencyMs: 1200 });
    const resultB = makeCaseResult(runId, "case-b", { targeted: false, passed: false, latencyMs: null });
    writeCaseResult(resultsDir, resultA);
    writeCaseResult(resultsDir, resultB);
    expect(readCaseResults(resultsDir, metadata)).toEqual([resultA, resultB]);

    writeFileSync(
      join(resultsDir, runId, "reviews.json"),
      JSON.stringify({ schemaVersion: 1, runId, updatedAt: metadata.createdAt, reviews: {} }),
    );
    expect(readReviews(resultsDir, runId)?.reviews).toEqual({});

    const summary = saveRunSummary({
      resultsDir,
      metadata,
      results: [resultA, resultB],
      reviews: null,
      generatedAt: "2026-01-02T03:06:00.000Z",
    });
    expect(summary.automated.total).toBe(1);
    expect(existsSync(join(resultsDir, runId, "summary.json"))).toBe(true);
    expect(existsSync(join(resultsDir, runId, "summary.md"))).toBe(true);
    const loaded = loadStoredRun(resultsDir, runId);
    expect(loaded.runId).toBe(runId);
    expect(loaded.results).toHaveLength(2);
    expect(loaded.summary.generatedAt).toBe("2026-01-02T03:06:00.000Z");
    expect(loaded.summary.automated.passed).toBe(1);
  });

  it("orders case results by executedCaseIds then remaining files", () => {
    const resultsDir = tempDir();
    const metadata = makeMetadata("run-order", {
      dataset: {
        schemaVersion: 1,
        name: "test-dataset",
        title: null,
        caseCount: 3,
        selectedCaseIds: [],
        executedCaseIds: ["case-c", "case-a"],
      },
    });
    writeCaseResult(resultsDir, makeCaseResult("run-order", "case-a"));
    writeCaseResult(resultsDir, makeCaseResult("run-order", "case-b", { startedAt: "2026-01-02T03:04:00.000Z" }));
    writeCaseResult(resultsDir, makeCaseResult("run-order", "case-c"));
    const ordered = readCaseResults(resultsDir, metadata);
    expect(ordered.map((item) => item.caseId)).toEqual(["case-c", "case-a", "case-b"]);
  });

  it("falls back to rebuilding a summary when summary.json is missing", () => {
    const resultsDir = tempDir();
    const runId = "run-fallback";
    ensureRunDirectory(resultsDir, runId);
    writeRunMetadata(resultsDir, makeMetadata(runId));
    writeCaseResult(resultsDir, makeCaseResult(runId, "case-a"));
    const stored = loadStoredRun(resultsDir, runId);
    expect(stored.summary.runId).toBe(runId);
    expect(stored.summary.automated.passed).toBe(1);
    expect(stored.reviews).toBeNull();
  });

  it("lists valid runs newest first, ignores malformed directories, and resolves latest", () => {
    const resultsDir = tempDir();
    for (const [runId, createdAt] of [
      ["run-old", "2026-01-01T00:00:00.000Z"],
      ["run-new", "2026-01-03T00:00:00.000Z"],
      ["run-mid", "2026-01-02T00:00:00.000Z"],
    ] as const) {
      ensureRunDirectory(resultsDir, runId);
      const metadata = makeMetadata(runId, { createdAt });
      writeRunMetadata(resultsDir, metadata);
      writeCaseResult(
        resultsDir,
        makeCaseResult(runId, "case-a", { passed: runId !== "run-mid", latencyMs: 1000 }),
      );
      saveRunSummary({
        resultsDir,
        metadata,
        results: [makeCaseResult(runId, "case-a", { passed: runId !== "run-mid" })],
        reviews: null,
      });
    }
    mkdirSync(join(resultsDir, "not-a-run"));
    writeFileSync(join(resultsDir, "junk.txt"), "x");
    writeFileSync(join(resultsDir, "not-a-run", "run.json"), "{bad");
    ensureRunDirectory(resultsDir, "invalid-kind");
    writeFileSync(
      join(resultsDir, "invalid-kind", "run.json"),
      JSON.stringify({ schemaVersion: 1, kind: "other", runId: "invalid-kind" }),
    );

    const items = listRunItems(resultsDir);
    expect(items.map((item) => item.runId)).toEqual(["run-new", "run-mid", "run-old"]);
    expect(items[0]).toMatchObject({
      passed: 1,
      total: 1,
      failed: 0,
      passRate: 1,
      manualReviewed: 0,
      manualPending: 1,
    });
    expect(items[1]).toMatchObject({ passed: 0, failed: 1, passRate: 0 });
    expect(resolveLatestRunId(resultsDir)).toBe("run-new");

    expect(listRunItems(join(resultsDir, "missing"))).toEqual([]);
    expect(() => resolveLatestRunId(join(resultsDir, "missing"))).toThrow(
      /No stored eval runs found/,
    );
  });

  it("reports missing or malformed stored runs clearly", () => {
    const resultsDir = tempDir();
    expect(() => loadStoredRun(resultsDir, "nope")).toThrow(/not found/);
    expect(() => loadStoredRun(resultsDir)).toThrow(/No stored eval runs/);

    ensureRunDirectory(resultsDir, "bad-meta");
    writeFileSync(join(resultsDir, "bad-meta", "run.json"), "{oops");
    expect(() => readRunMetadata(resultsDir, "bad-meta")).toThrow(
      /Could not parse .*run\.json/,
    );

    ensureRunDirectory(resultsDir, "bad-case");
    writeRunMetadata(resultsDir, makeMetadata("bad-case"));
    mkdirSync(join(resultsDir, "bad-case", "results"), { recursive: true });
    writeFileSync(join(resultsDir, "bad-case", "results", "x.json"), "[]");
    expect(() => loadStoredRun(resultsDir, "bad-case")).toThrow(
      /Invalid case result file/,
    );

    ensureRunDirectory(resultsDir, "bad-reviews");
    writeRunMetadata(resultsDir, makeMetadata("bad-reviews"));
    writeFileSync(join(resultsDir, "bad-reviews", "reviews.json"), "{bad");
    expect(() => readReviews(resultsDir, "bad-reviews")).toThrow(
      /Could not parse/,
    );
    rmSync(join(resultsDir, "bad-reviews", "reviews.json"));
    writeFileSync(join(resultsDir, "bad-reviews", "reviews.json"), "[]");
    expect(() => readReviews(resultsDir, "bad-reviews")).toThrow(
      /Invalid review file/,
    );
  });
});
