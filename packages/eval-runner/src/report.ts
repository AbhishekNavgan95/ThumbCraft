import { computeLatencyStats } from "./stats.js";
import { inferStructuralPassed } from "./structural.js";
import type { PromptFingerprint } from "./prompt-fingerprint.js";
import type {
  EvalCaseResult,
  LlmJudgeSummary,
  ManualReview,
  ManualReviewSummary,
  ReviewFile,
  RunSummary,
  SummaryCaseRow,
} from "./types.js";
import { REVIEW_DIMENSION_KEYS } from "./types.js";

const DIMENSION_LABELS: Record<(typeof REVIEW_DIMENSION_KEYS)[number], string> = {
  promptAdherence: "Prompt adherence",
  composition: "Composition",
  visualQuality: "Visual quality",
  textAccuracy: "Text accuracy",
  faceEmphasis: "Face emphasis",
  overallSuitability: "Overall suitability",
};

export interface BuildSummaryInput {
  runId: string;
  createdAt: string;
  finishedAt: string | null;
  dataset: { name: string; title: string | null };
  results: EvalCaseResult[];
  reviews: ReviewFile | null;
  generatedAt?: string;
  promptFingerprint?: PromptFingerprint | null;
  llmJudgeEnabled?: boolean;
}

function buildLlmJudgeSummary(
  results: EvalCaseResult[],
  enabled: boolean,
): LlmJudgeSummary {
  const cases: LlmJudgeSummary["cases"] = {};
  let judged = 0;
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let notRun = 0;
  let errors = 0;

  for (const result of results) {
    const judge = result.judge;
    if (!judge) {
      cases[result.caseId] = {
        status: enabled ? "not_run" : "skipped",
        passed: true,
        verdict: null,
      };
      if (enabled) notRun += 1;
      else skipped += 1;
      continue;
    }
    cases[result.caseId] = {
      status: judge.status,
      passed: judge.passed,
      verdict: judge.output?.verdict ?? null,
    };
    if (judge.status === "passed") {
      judged += 1;
      passed += 1;
    } else if (judge.status === "failed") {
      judged += 1;
      failed += 1;
    } else if (judge.status === "error") {
      judged += 1;
      errors += 1;
      failed += 1;
    } else if (judge.status === "skipped") {
      skipped += 1;
    } else if (judge.status === "not_run") {
      notRun += 1;
    }
  }

  const judgedTotal = passed + failed;
  const passRate =
    judgedTotal === 0 ? 0 : Math.round((passed / judgedTotal) * 10000) / 10000;

  return {
    enabled,
    total: results.length,
    judged,
    passed,
    failed,
    skipped,
    notRun,
    errors,
    passRate,
    cases,
  };
}

export function buildSummary(input: BuildSummaryInput): RunSummary {
  const { results, reviews } = input;
  const reviewEntries: ManualReviewSummary["cases"] = {};
  let manualReviewed = 0;
  let manualPassed = 0;
  let manualFailed = 0;

  for (const result of results) {
    const review = reviews?.reviews[result.caseId] ?? null;
    if (review) {
      manualReviewed += 1;
      if (review.verdict === "pass") manualPassed += 1;
      else manualFailed += 1;
      reviewEntries[result.caseId] = {
        status: "reviewed",
        verdict: review.verdict,
        reviewer: review.reviewer,
        reviewedAt: review.reviewedAt,
      };
    } else {
      reviewEntries[result.caseId] = {
        status: "pending",
        verdict: null,
        reviewer: null,
        reviewedAt: null,
      };
    }
  }

  const targeted = results.filter((result) => result.targeted);
  const automatedPassed = targeted.filter(
    (result) => inferStructuralPassed(result),
  ).length;
  const automatedTotal = targeted.length;
  const automatedFailed = automatedTotal - automatedPassed;
  const passRate =
    automatedTotal === 0
      ? 0
      : Math.round((automatedPassed / automatedTotal) * 10000) / 10000;

  const evalPassedCount = targeted.filter((result) => result.passed).length;
  const evalTotal = automatedTotal;
  const evalFailed = evalTotal - evalPassedCount;
  const evalPassRate =
    evalTotal === 0
      ? 0
      : Math.round((evalPassedCount / evalTotal) * 10000) / 10000;

  const judgeEnabled = input.llmJudgeEnabled ?? false;
  const llmJudge = buildLlmJudgeSummary(results, judgeEnabled);

  const rows: SummaryCaseRow[] = results.map((result) => {
    const reviewEntry = reviewEntries[result.caseId]!;
    const structural = inferStructuralPassed(result);
    return {
      caseId: result.caseId,
      title: result.title,
      category: result.category,
      targeted: result.targeted,
      automatedPassed: structural,
      structuralPassed: structural,
      evalPassed: result.passed,
      judgeStatus: result.judge?.status ?? null,
      judgeVerdict: result.judge?.output?.verdict ?? null,
      failureReasons: result.failureReasons,
      latencyMs: result.latencyMs,
      imageUrl: result.image?.url ?? result.message?.imageUrl ?? null,
      imageLocalPath: result.image?.localPath ?? null,
      manualReviewStatus: reviewEntry.status,
      manualVerdict: reviewEntry.verdict,
      reviewer: reviewEntry.reviewer,
    };
  });

  return {
    schemaVersion: 1,
    kind: "thumbcraft-eval-summary",
    runId: input.runId,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    createdAt: input.createdAt,
    finishedAt: input.finishedAt,
    dataset: {
      name: input.dataset.name,
      title: input.dataset.title,
    },
    automated: {
      total: automatedTotal,
      passed: automatedPassed,
      failed: automatedFailed,
      passRate,
      executedTotal: results.length,
      prerequisites: results.length - targeted.length,
    },
    eval: {
      total: evalTotal,
      passed: evalPassedCount,
      failed: evalFailed,
      passRate: evalPassRate,
    },
    llmJudge,
    promptFingerprint: input.promptFingerprint ?? null,
    manualReview: {
      total: results.length,
      reviewed: manualReviewed,
      passed: manualPassed,
      failed: manualFailed,
      pending: results.length - manualReviewed,
      cases: reviewEntries,
    },
    latencyMs: {
      attempted: computeLatencyStats(results.map((result) => result.latencyMs)),
      passed: computeLatencyStats(
        results
          .filter((result) => result.passed)
          .map((result) => result.latencyMs),
      ),
    },
    results: rows,
  };
}

export function formatPassPercent(passRate: number): string {
  return `${(passRate * 100).toFixed(1)}%`;
}

export function formatLatency(value: number | null): string {
  return value === null ? "-" : `${value} ms`;
}

function escapeCell(value: string | null | undefined): string {
  if (value === null || value === undefined || value === "") return "-";
  return value.replace(/\r?\n/g, " ").replace(/\|/g, "\\|");
}

function escapeInline(value: string): string {
  return value.replace(/\r?\n/g, " ");
}

export function renderSummaryMarkdown(
  summary: RunSummary,
  reviews: ReviewFile | null = null,
): string {
  const lines: string[] = [];
  lines.push(`# Thumbcraft Golden Eval Summary - ${summary.runId}`);
  lines.push("");
  lines.push("| Field | Value |");
  lines.push("|-------|-------|");
  lines.push(`| Run ID | \`${summary.runId}\` |`);
  lines.push(
    `| Dataset | ${escapeCell(summary.dataset.title ?? summary.dataset.name)} (\`${summary.dataset.name}\`) |`,
  );
  lines.push(`| Created | ${summary.createdAt} |`);
  lines.push(`| Finished | ${summary.finishedAt ?? "-"} |`);
  lines.push(
    `| Structural pass | **${summary.automated.passed}/${summary.automated.total}** (${formatPassPercent(summary.automated.passRate)}) |`,
  );
  if (summary.llmJudge.enabled) {
    lines.push(
      `| LLM judge | ${summary.llmJudge.passed}/${summary.llmJudge.judged} passed (${formatPassPercent(summary.llmJudge.passRate)}); ${summary.llmJudge.skipped} skipped, ${summary.llmJudge.notRun} not run, ${summary.llmJudge.errors} errors |`,
    );
    lines.push(
      `| Eval pass (structural + judge) | **${summary.eval.passed}/${summary.eval.total}** (${formatPassPercent(summary.eval.passRate)}) |`,
    );
  }
  if (summary.promptFingerprint) {
    lines.push(
      `| Prompt fingerprint | \`${summary.promptFingerprint.combinedSha256.slice(0, 12)}…\` (catalog v${summary.promptFingerprint.preferenceCatalogVersion}, rubric v${summary.promptFingerprint.judgeRubricVersion}) |`,
    );
  }
  lines.push(
    `| Manual review | ${summary.manualReview.reviewed}/${summary.manualReview.total} reviewed, ${summary.manualReview.pending} pending |`,
  );
  lines.push("");

  if (summary.llmJudge.enabled) {
    lines.push("## LLM-as-judge");
    lines.push("");
    lines.push(
      "> Vision LLM scores the same six dimensions as manual review (prompt adherence, composition, visual quality, text accuracy, face emphasis, overall suitability). Eval pass requires structural checks **and** judge pass when the judge pipeline is enabled.",
    );
    lines.push("");
    lines.push("| Metric | Value |");
    lines.push("|--------|-------|");
    lines.push(`| Judged cases | ${summary.llmJudge.judged} |`);
    lines.push(`| Judge passed | ${summary.llmJudge.passed} |`);
    lines.push(`| Judge failed | ${summary.llmJudge.failed} |`);
    lines.push(`| Pass rate (judged only) | ${formatPassPercent(summary.llmJudge.passRate)} |`);
    lines.push("");
  }

  lines.push("## Structural validation");
  lines.push("");
  lines.push(
    "> Structural checks verify completion, image delivery, decodable bytes, dimensions, aspect ratio, minimum file size, and latency. They do not measure prompt adherence, composition, visual quality, text accuracy, face emphasis, or overall suitability (use LLM judge or manual review for that).",
  );
  lines.push("");
  lines.push("| Metric | Value |");
  lines.push("|--------|-------|");
  lines.push(`| Targeted cases | ${summary.automated.total} |`);
  lines.push(`| Passed | ${summary.automated.passed} |`);
  lines.push(`| Failed | ${summary.automated.failed} |`);
  lines.push(
    `| Pass rate | ${formatPassPercent(summary.automated.passRate)} |`,
  );
  lines.push(`| Total executed (incl. prerequisites) | ${summary.automated.executedTotal} |`);
  lines.push(`| Prerequisite cases | ${summary.automated.prerequisites} |`);
  lines.push("");

  lines.push("## Latency");
  lines.push("");
  lines.push(
    "Latency is measured from immediately before `POST /api/generate` until the terminal job status is observed.",
  );
  lines.push("");
  lines.push("| Set | Count | Min | Avg | P50 | P90 | P95 | Max |");
  lines.push("|-----|-------|-----|-----|-----|-----|-----|-----|");
  for (const [label, stats] of [
    ["Attempted", summary.latencyMs.attempted],
    ["Passed", summary.latencyMs.passed],
  ] as const) {
    lines.push(
      `| ${label} | ${stats.count} | ${formatLatency(stats.minMs)} | ${formatLatency(stats.avgMs)} | ${formatLatency(stats.p50Ms)} | ${formatLatency(stats.p90Ms)} | ${formatLatency(stats.p95Ms)} | ${formatLatency(stats.maxMs)} |`,
    );
  }
  lines.push("");

  lines.push("## Manual review");
  lines.push("");
  lines.push(
    "> Manual review is separate from automated validation. Recording a review never changes the automated pass/fail result or pass rate.",
  );
  lines.push("");
  lines.push("| Metric | Value |");
  lines.push("|--------|-------|");
  lines.push(`| Total cases | ${summary.manualReview.total} |`);
  lines.push(`| Reviewed | ${summary.manualReview.reviewed} |`);
  lines.push(`| Passed (manual) | ${summary.manualReview.passed} |`);
  lines.push(`| Failed (manual) | ${summary.manualReview.failed} |`);
  lines.push(`| Pending | ${summary.manualReview.pending} |`);
  lines.push("");

  lines.push("## Cases");
  lines.push("");
  lines.push(
    "| Case | Category | Targeted | Automated | Failure reasons | Latency | Local image | Image URL | Manual review |",
  );
  lines.push(
    "|------|----------|----------|-----------|-----------------|---------|-------------|-----------|---------------|",
  );
  for (const row of summary.results) {
    const automated = row.automatedPassed ? "PASS" : "FAIL";
    const manual =
      row.manualReviewStatus === "pending"
        ? "pending"
        : `${row.manualVerdict?.toUpperCase() ?? "-"} (${row.reviewer ?? "unknown"})`;
    const localImage =
      row.imageLocalPath === null
        ? "-"
        : `[${escapeCell(row.imageLocalPath)}](${row.imageLocalPath})`;
    const imageUrl =
      row.imageUrl === null
        ? "-"
        : /^https?:\/\//i.test(row.imageUrl)
          ? `<${row.imageUrl}>`
          : escapeCell(row.imageUrl);
    lines.push(
      `| \`${row.caseId}\` | ${escapeCell(row.category)} | ${row.targeted ? "yes" : "no (prerequisite)"} | ${automated} | ${escapeCell(row.failureReasons.join("; "))} | ${formatLatency(row.latencyMs)} | ${localImage} | ${imageUrl} | ${escapeCell(manual)} |`,
    );
  }
  lines.push("");

  const reviewedEntries: Array<[string, ManualReview]> = [];
  if (reviews) {
    for (const result of summary.results) {
      const review = reviews.reviews[result.caseId];
      if (review) reviewedEntries.push([result.caseId, review]);
    }
  }
  if (reviewedEntries.length > 0) {
    lines.push("## Manual review notes");
    lines.push("");
    for (const [caseId, review] of reviewedEntries) {
      lines.push(`### \`${caseId}\` - ${review.verdict.toUpperCase()}`);
      lines.push("");
      lines.push(
        `Reviewer: ${escapeInline(review.reviewer)} | Reviewed at: ${review.reviewedAt}`,
      );
      lines.push("");
      const scores = REVIEW_DIMENSION_KEYS.map((key) => {
        const dimension = review.dimensions[key];
        const note = dimension.notes ? ` (${escapeInline(dimension.notes)})` : "";
        return `- ${DIMENSION_LABELS[key]}: ${String(dimension.score)}${note}`;
      });
      lines.push(...scores);
      if (review.notes.trim().length > 0) {
        lines.push("", `Notes: ${review.notes}`);
      }
      lines.push("");
    }
  }

  lines.push("## Reproduce");
  lines.push("");
  lines.push("```bash");
  lines.push("pnpm eval:golden");
  lines.push(`pnpm eval:report ${summary.runId}`);
  lines.push(`pnpm eval:pack ${summary.runId}`);
  lines.push("```");
  lines.push("");

  return lines.join("\n");
}
