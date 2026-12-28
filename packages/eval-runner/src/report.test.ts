import { describe, expect, it } from "vitest";
import {
  buildSummary,
  formatLatency,
  formatPassPercent,
  renderSummaryMarkdown,
} from "./report.js";
import { makeCaseResult } from "./test/helpers.js";
import type { ReviewFile } from "./types.js";

function makeReviews(): ReviewFile {
  return {
    schemaVersion: 1,
    runId: "run-1",
    updatedAt: "2026-01-02T04:00:00.000Z",
    reviews: {
      "case-root": {
        caseId: "case-root",
        reviewer: "Alice",
        reviewedAt: "2026-01-02T04:00:00.000Z",
        verdict: "pass",
        dimensions: {
          promptAdherence: { score: 5, notes: "Solid" },
          composition: { score: 4 },
          visualQuality: { score: 4 },
          textAccuracy: { score: 3 },
          faceEmphasis: { score: "na" },
          overallSuitability: { score: 4 },
        },
        notes: "Looks good",
      },
    },
  };
}

describe("buildSummary", () => {
  const root = makeCaseResult("run-1", "case-root", { latencyMs: 1000 });
  const prereq = makeCaseResult("run-1", "case-parent", {
    targeted: false,
    latencyMs: 4000,
  });
  const failed = makeCaseResult("run-1", "case-fail", {
    passed: false,
    latencyMs: 6000,
    failureReasons: ["latency: exceeded"],
    image: null,
    message: null,
  });

  it("counts automated totals against targeted cases only", () => {
    const summary = buildSummary({
      runId: "run-1",
      createdAt: "2026-01-02T03:00:00.000Z",
      finishedAt: "2026-01-02T03:10:00.000Z",
      dataset: { name: "golden", title: "Golden" },
      results: [root, prereq, failed],
      reviews: null,
      generatedAt: "2026-01-02T03:10:00.000Z",
    });
    expect(summary.automated).toEqual({
      total: 2,
      passed: 1,
      failed: 1,
      passRate: 0.5,
      executedTotal: 3,
      prerequisites: 1,
    });
    expect(summary.latencyMs.attempted.count).toBe(3);
    expect(summary.latencyMs.attempted.avgMs).toBe(3666.7);
    expect(summary.latencyMs.passed.count).toBe(2);
    expect(summary.latencyMs.passed.avgMs).toBe(2500);
    expect(summary.results.map((row) => row.caseId)).toEqual([
      "case-root",
      "case-parent",
      "case-fail",
    ]);
    expect(summary.results[2]?.imageUrl).toBeNull();
  });

  it("tracks manual review separately from automated pass/fail", () => {
    const summary = buildSummary({
      runId: "run-1",
      createdAt: "2026-01-02T03:00:00.000Z",
      finishedAt: null,
      dataset: { name: "golden", title: null },
      results: [root, prereq],
      reviews: makeReviews(),
      generatedAt: "2026-01-02T03:10:00.000Z",
    });
    expect(summary.manualReview).toMatchObject({
      total: 2,
      reviewed: 1,
      passed: 1,
      failed: 0,
      pending: 1,
    });
    expect(summary.manualReview.cases["case-root"]).toMatchObject({
      status: "reviewed",
      verdict: "pass",
      reviewer: "Alice",
    });
    expect(summary.manualReview.cases["case-parent"]).toEqual({
      status: "pending",
      verdict: null,
      reviewer: null,
      reviewedAt: null,
    });
    expect(summary.automated.passed).toBe(1);
    expect(summary.results[0]).toMatchObject({
      manualReviewStatus: "reviewed",
      manualVerdict: "pass",
      reviewer: "Alice",
    });
    expect(summary.results[1]?.manualReviewStatus).toBe("pending");
  });

  it("handles zero targeted cases with passRate 0", () => {
    const summary = buildSummary({
      runId: "run-2",
      createdAt: "2026-01-02T03:00:00.000Z",
      finishedAt: null,
      dataset: { name: "golden", title: null },
      results: [prereq],
      reviews: null,
    });
    expect(summary.automated.total).toBe(0);
    expect(summary.automated.passRate).toBe(0);
  });

  it("rounds pass rates to four decimals", () => {
    const results = [1, 2, 3].map((index) =>
      makeCaseResult("run-1", `case-${index}`, { passed: index === 1 }),
    );
    const summary = buildSummary({
      runId: "run-1",
      createdAt: "2026-01-02T03:00:00.000Z",
      finishedAt: null,
      dataset: { name: "golden", title: null },
      results,
      reviews: null,
    });
    expect(summary.automated.passRate).toBe(0.3333);
  });
});

describe("report formatting", () => {
  it("formats pass percentages and latencies", () => {
    expect(formatPassPercent(0.5)).toBe("50.0%");
    expect(formatPassPercent(0.3333)).toBe("33.3%");
    expect(formatPassPercent(1)).toBe("100.0%");
    expect(formatLatency(null)).toBe("-");
    expect(formatLatency(1234.5)).toBe("1234.5 ms");
  });

  it("renders human-readable markdown with validation disclaimers and manual notes", () => {
    const reviews = makeReviews();
    const summary = buildSummary({
      runId: "run-1",
      createdAt: "2026-01-02T03:00:00.000Z",
      finishedAt: "2026-01-02T03:10:00.000Z",
      dataset: { name: "golden", title: "Golden Set" },
      results: [
        makeCaseResult("run-1", "case-root", { latencyMs: 1000 }),
        makeCaseResult("run-1", "case-fail", {
          passed: false,
          failureReasons: ["aspect_ratio: off"],
          latencyMs: null,
        }),
        makeCaseResult("run-1", "case-parent", {
          targeted: false,
          latencyMs: 4000,
        }),
      ],
      reviews,
      generatedAt: "2026-01-02T03:10:00.000Z",
    });
    const markdown = renderSummaryMarkdown(summary, reviews);
    expect(markdown).toContain("# Thumbcraft Golden Eval Summary - run-1");
    expect(markdown).toContain("50.0%");
    expect(markdown).toContain("do not measure prompt adherence");
    expect(markdown).toContain("Manual review is separate");
    expect(markdown).toContain("`case-root`");
    expect(markdown).toContain("PASS");
    expect(markdown).toContain("no (prerequisite)");
    expect(markdown).toContain("aspect_ratio: off");
    expect(markdown).toContain("## Manual review notes");
    expect(markdown).toContain("### `case-root` - PASS");
    expect(markdown).toContain("Prompt adherence: 5 (Solid)");
    expect(markdown).toContain("Notes: Looks good");
    expect(markdown).toContain("pnpm eval:golden");
    expect(markdown).toContain("pnpm eval:report run-1");
    expect(markdown).toContain("pnpm eval:pack run-1");
  });

  it("escapes table cells and omits manual notes section without reviews", () => {
    const summary = buildSummary({
      runId: "run-3",
      createdAt: "2026-01-02T03:00:00.000Z",
      finishedAt: null,
      dataset: { name: "golden", title: "A | B" },
      results: [
        makeCaseResult("run-3", "case-one", {
          failureReasons: ["one | two\nthree"],
        }),
      ],
      reviews: null,
    });
    const markdown = renderSummaryMarkdown(summary);
    expect(markdown).toContain("A \\| B");
    expect(markdown).toContain("one \\| two three");
    expect(markdown).not.toContain("## Manual review notes");
  });
});
