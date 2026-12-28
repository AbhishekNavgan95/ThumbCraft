import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  collectInteractiveReviewInput,
  buildManualReview,
  normalizeDimensionKey,
  parseDimensionNotes,
  parseReviewScore,
  parseScoreAssignments,
  parseVerdict,
  recordManualReview,
  ReviewError,
} from "./review.js";
import {
  ensureRunDirectory,
  loadStoredRun,
  saveRunSummary,
  writeCaseResult,
  writeRunMetadata,
} from "./store.js";
import {
  makeCaseResult,
  makeTempDir,
  removeDir,
} from "./test/helpers.js";
import type { ManualReview, ReviewFile, RunMetadata } from "./types.js";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = makeTempDir();
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) removeDir(tempDirs.pop()!);
});

function createStoredRun(resultsDir: string, runId: string): void {
  ensureRunDirectory(resultsDir, runId);
  const metadata: RunMetadata = {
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
      selectedCaseIds: ["case-a", "case-b"],
      executedCaseIds: ["case-a", "case-b"],
    },
    api: { baseUrl: "http://localhost:3000", authMode: "token" },
    options: {
      modelIdOverride: null,
      pollIntervalMs: 1500,
      pollTimeoutMs: 180_000,
      maxConsecutivePollErrors: 3,
    },
    accounts: [{ id: "configured-token", mode: "token" }],
  };
  writeRunMetadata(resultsDir, metadata);
  const results = [
    makeCaseResult(runId, "case-a", { passed: true }),
    makeCaseResult(runId, "case-b", { passed: false, failureReasons: ["bad"] }),
  ];
  for (const result of results) writeCaseResult(resultsDir, result);
  saveRunSummary({ resultsDir, metadata, results, reviews: null });
}

describe("review parsing", () => {
  it("parses scores", () => {
    expect(parseReviewScore("1")).toBe(1);
    expect(parseReviewScore(" 5 ")).toBe(5);
    expect(parseReviewScore(3)).toBe(3);
    for (const value of ["", "na", "N/A", "-"]) {
      expect(parseReviewScore(value)).toBe("na");
    }
    for (const bad of ["0", "6", "abc", "3.5", 0, 6, 2.5]) {
      expect(() => parseReviewScore(bad)).toThrow(ReviewError);
    }
  });

  it("parses verdicts", () => {
    for (const pass of ["pass", "PASS", "passed", "p", "yes"]) {
      expect(parseVerdict(pass)).toBe("pass");
    }
    for (const fail of ["fail", "FAILED", "f", "no"]) {
      expect(parseVerdict(fail)).toBe("fail");
    }
    expect(() => parseVerdict("maybe")).toThrow(/Verdict must be/);
  });

  it("normalizes dimension names", () => {
    expect(normalizeDimensionKey("prompt adherence")).toBe("promptAdherence");
    expect(normalizeDimensionKey("prompt_adherence")).toBe("promptAdherence");
    expect(normalizeDimensionKey("Prompt-Adherence")).toBe("promptAdherence");
    expect(normalizeDimensionKey("overall suitability")).toBe(
      "overallSuitability",
    );
    expect(() => normalizeDimensionKey("unknown")).toThrow(
      /Unknown review dimension/,
    );
  });

  it("parses repeated and comma-separated score assignments", () => {
    expect(
      parseScoreAssignments([
        "promptAdherence=5,composition=4",
        "composition=3",
        "visual_quality=na",
      ]),
    ).toEqual({
      promptAdherence: 5,
      composition: 3,
      visualQuality: "na",
    });
    expect(() => parseScoreAssignments(["composition"])).toThrow(
      /Expected <dimension>=<value>/,
    );
    expect(() => parseScoreAssignments(["composition=9"])).toThrow(ReviewError);
  });

  it("parses dimension notes and enforces length", () => {
    expect(
      parseDimensionNotes(["composition= Nice framing ", "overallSuitability=ok"]),
    ).toEqual({
      composition: "Nice framing",
      overallSuitability: "ok",
    });
    expect(() =>
      parseDimensionNotes([`composition=${"x".repeat(2001)}`]),
    ).toThrow(/exceeds 2000 characters/);
  });
});

describe("buildManualReview", () => {
  const now = new Date("2026-02-03T04:05:06.000Z");

  it("fills missing dimensions with na and trims fields", () => {
    const review = buildManualReview(
      "case-a",
      {
        reviewer: "  Reviewer  ",
        verdict: "pass",
        dimensions: {
          promptAdherence: 5,
          composition: { score: 4, notes: "  Good layout  " },
          visualQuality: "na",
        } as never,
        notes: "  overall fine  ",
      },
      now,
    );
    expect(review).toEqual({
      caseId: "case-a",
      reviewer: "Reviewer",
      reviewedAt: "2026-02-03T04:05:06.000Z",
      verdict: "pass",
      dimensions: {
        promptAdherence: { score: 5 },
        composition: { score: 4, notes: "Good layout" },
        visualQuality: { score: "na" },
        textAccuracy: { score: "na" },
        faceEmphasis: { score: "na" },
        overallSuitability: { score: "na" },
      },
      notes: "overall fine",
    });
  });

  it("rejects empty reviewer, invalid score, and oversized notes", () => {
    expect(() =>
      buildManualReview(
        "case-a",
        { reviewer: "   ", verdict: "pass", dimensions: {} as never },
        now,
      ),
    ).toThrow(/Invalid manual review: reviewer/);
    expect(() =>
      buildManualReview(
        "case-a",
        {
          reviewer: "A",
          verdict: "pass",
          dimensions: { composition: 9 } as never,
        },
        now,
      ),
    ).toThrow(ReviewError);
    expect(() =>
      buildManualReview(
        "case-a",
        {
          reviewer: "A",
          verdict: "fail",
          dimensions: {},
          notes: "x".repeat(4001),
        } as never,
        now,
      ),
    ).toThrow(/Invalid manual review/);
  });
});

describe("recordManualReview", () => {
  it("records, updates, and summarizes reviews without changing automated results", () => {
    const resultsDir = tempDir();
    createStoredRun(resultsDir, "run-1");
    const first = recordManualReview({
      resultsDir,
      runId: "run-1",
      caseId: "case-b",
      input: {
        reviewer: "Alice",
        verdict: "fail",
        dimensions: {
          promptAdherence: { score: 2, notes: "Missed title" },
          composition: 3,
        },
        notes: "Wrong text",
      },
      now: new Date("2026-01-02T06:00:00.000Z"),
    });
    expect(first.review.caseId).toBe("case-b");
    expect(first.summary.automated).toMatchObject({
      total: 2,
      passed: 1,
      failed: 1,
      passRate: 0.5,
    });
    expect(first.summary.manualReview).toMatchObject({
      total: 2,
      reviewed: 1,
      passed: 0,
      failed: 1,
      pending: 1,
    });
    expect(first.review.dimensions.promptAdherence).toEqual({
      score: 2,
      notes: "Missed title",
    });
    expect(first.review.dimensions.composition).toEqual({ score: 3 });
    expect(first.review.dimensions.textAccuracy).toEqual({ score: "na" });

    const storedReviews = JSON.parse(readFileSync(first.reviewsPath, "utf8")) as ReviewFile;
    expect(storedReviews.reviews["case-b"]).toEqual(first.review);

    const second = recordManualReview({
      resultsDir,
      runId: "run-1",
      caseId: "case-b",
      input: {
        reviewer: "Bob",
        verdict: "pass",
        dimensions: { overallSuitability: 5 },
        notes: "Re-reviewed",
      },
      now: new Date("2026-01-02T07:00:00.000Z"),
    });
    expect(second.summary.manualReview).toMatchObject({
      reviewed: 1,
      passed: 1,
      failed: 0,
      pending: 1,
    });
    expect(second.review.reviewer).toBe("Bob");
    const loaded = loadStoredRun(resultsDir, "run-1");
    expect(loaded.summary.manualReview.reviewed).toBe(1);
    expect(loaded.summary.automated.passRate).toBe(0.5);
    expect(loaded.reviews?.reviews["case-b"]?.verdict).toBe("pass");
  });

  it("rejects unknown runs and cases that were not executed", () => {
    const resultsDir = tempDir();
    createStoredRun(resultsDir, "run-1");
    expect(() =>
      recordManualReview({
        resultsDir,
        runId: "run-1",
        caseId: "not-executed",
        input: { reviewer: "A", verdict: "pass", dimensions: {} as never },
      }),
    ).toThrow(/was not executed in run "run-1"/);
    expect(() =>
      recordManualReview({
        resultsDir,
        runId: "missing-run",
        caseId: "case-a",
        input: { reviewer: "A", verdict: "pass", dimensions: {} as never },
      }),
    ).toThrow(/not found/);
  });

  it("preserves existing reviews when adding another case", () => {
    const resultsDir = tempDir();
    createStoredRun(resultsDir, "run-1");
    const existingReview: ManualReview = {
      caseId: "case-a",
      reviewer: "Alice",
      reviewedAt: "2026-01-02T04:00:00.000Z",
      verdict: "pass",
      dimensions: {
        promptAdherence: { score: 5 },
        composition: { score: 5 },
        visualQuality: { score: 5 },
        textAccuracy: { score: 5 },
        faceEmphasis: { score: 5 },
        overallSuitability: { score: 5 },
      },
      notes: "",
    };
    const existing: ReviewFile = {
      schemaVersion: 1,
      runId: "run-1",
      updatedAt: "2026-01-02T04:00:00.000Z",
      reviews: { "case-a": existingReview },
    };
    writeFileSync(
      join(resultsDir, "run-1", "reviews.json"),
      JSON.stringify(existing),
    );
    const recorded = recordManualReview({
      resultsDir,
      runId: "run-1",
      caseId: "case-b",
      input: { reviewer: "Bob", verdict: "fail", dimensions: {} as never },
    });
    expect(recorded.summary.manualReview.reviewed).toBe(2);
    expect(recorded.reviewsFile.reviews["case-a"]).toEqual(existingReview);
    expect(recorded.reviewsFile.reviews["case-b"]?.verdict).toBe("fail");
  });
});

describe("collectInteractiveReviewInput", () => {
  it("prompts with retries for invalid answers", async () => {
    const answers = [
      "  Alice ",
      "maybe",
      "pass",
      "10",
      "5",
      "na",
      "na",
      "na",
      "na",
      "4",
      "  done  ",
    ];
    let index = 0;
    const input = await collectInteractiveReviewInput("case-a", {
      ask: async () => answers[index++] ?? "",
    });
    expect(input).toEqual({
      reviewer: "Alice",
      verdict: "pass",
      dimensions: {
        promptAdherence: 5,
        composition: "na",
        visualQuality: "na",
        textAccuracy: "na",
        faceEmphasis: "na",
        overallSuitability: 4,
      },
      notes: "done",
    });
    expect(index).toBe(answers.length);
  });
});
