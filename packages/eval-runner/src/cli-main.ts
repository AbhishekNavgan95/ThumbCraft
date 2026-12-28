import { resolve } from "node:path";
import type { EvalApiClient } from "./api-client.js";
import {
  CliArgsError,
  HELP_TEXT,
  parseCliArgs,
  type PathCliOptions,
  type ReviewCliOptions,
  type RunCliOptions,
} from "./cli-args.js";
import {
  EvalConfigError,
  loadEvalConfig,
  loadEvalPaths,
  type EnvRecord,
  type EvalConfig,
  type EvalPaths,
} from "./env.js";
import {
  formatLatency,
  formatPassPercent,
} from "./report.js";
import {
  parseDimensionNotes,
  parseReviewScore,
  parseScoreAssignments,
  parseVerdict,
  recordManualReview,
  ReviewError,
} from "./review.js";
import { runJudgeForStoredRun } from "./judge-runner.js";
import { runEval, type RunEvalOutcome } from "./runner.js";
import { resolveLatestRunId } from "./store.js";
import {
  listRunItems,
  loadStoredRun,
  REPO_ROOT,
  type StoredRun,
} from "./store.js";
import type {
  EvalLogger,
  ManualReview,
  ReviewDimension,
  ReviewDimensionKey,
  ReviewInput,
  ReviewScore,
  RunListItem,
  RunSummary,
} from "./types.js";
import { REVIEW_DIMENSION_KEYS } from "./types.js";
import { TOOL_VERSION } from "./version.js";
import { buildProofPack } from "./proof-pack.js";

export interface CliIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  isTTY?: boolean;
  ask?: (question: string) => Promise<string>;
  repoRoot?: string;
  env?: EnvRecord;
  fetchImpl?: typeof fetch;
  apiFactory?: (config: EvalConfig) => EvalApiClient;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  createId?: () => string;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function createCliLogger(io: Required<Pick<CliIo, "stdout" | "stderr">>): EvalLogger {
  const render = (level: string, message: string, meta?: Record<string, unknown>): string =>
    meta ? `${level} ${message} ${JSON.stringify(meta)}` : `${level} ${message}`;
  return {
    info: (message, meta) => io.stdout(render("INFO", message, meta)),
    warn: (message, meta) => io.stderr(render("WARN", message, meta)),
    error: (message, meta) => io.stderr(render("ERROR", message, meta)),
  };
}

function resolveOverridePath(value: string): string {
  return resolve(process.cwd(), value);
}

function applyPathOverrides<T extends EvalPaths>(
  paths: T,
  options: PathCliOptions,
): T {
  return {
    ...paths,
    ...(options.dataset ? { datasetPath: resolveOverridePath(options.dataset) } : {}),
    ...(options.resultsDir
      ? { resultsDir: resolveOverridePath(options.resultsDir) }
      : {}),
    ...(options.packsDir ? { packsDir: resolveOverridePath(options.packsDir) } : {}),
  };
}

function loadPaths(
  io: CliIo,
  options: PathCliOptions,
): EvalPaths {
  const repoRoot = io.repoRoot ?? REPO_ROOT;
  const env = io.env ?? (process.env as EnvRecord);
  return applyPathOverrides(loadEvalPaths({ repoRoot, env }), options);
}

function loadRunConfig(
  io: CliIo,
  options: RunCliOptions,
): EvalConfig {
  const repoRoot = io.repoRoot ?? REPO_ROOT;
  const env = io.env ?? (process.env as EnvRecord);
  const config = loadEvalConfig({
    repoRoot,
    env,
    structuralOnly: options.structuralOnly === true,
  });
  const withPaths = applyPathOverrides(config, options);
  if (options.modelId !== undefined) {
    const trimmed = options.modelId.trim();
    if (!UUID_RE.test(trimmed)) {
      throw new EvalConfigError(
        `--model-id must be a UUID, received "${options.modelId}"`,
      );
    }
    return { ...withPaths, modelIdOverride: trimmed };
  }
  return withPaths;
}

function printRunOutcome(io: { stdout: (line: string) => void }, outcome: RunEvalOutcome): void {
  const { summary, metadata, results } = outcome;
  io.stdout("");
  io.stdout(`Run ${outcome.runId} — ${metadata.status}`);
  io.stdout(`Results: ${outcome.runDir}`);
  if (metadata.error) {
    io.stdout(`Run error: ${metadata.error}`);
  }
  io.stdout(
    `Structural (targeted): ${summary.automated.passed}/${summary.automated.total} passed (${formatPassPercent(summary.automated.passRate)}), ${summary.automated.failed} failed; executed ${summary.automated.executedTotal} case(s) including ${summary.automated.prerequisites} prerequisite(s)`,
  );
  if (summary.llmJudge.enabled) {
    io.stdout(
      `LLM judge: ${summary.llmJudge.passed}/${summary.llmJudge.judged} passed (${formatPassPercent(summary.llmJudge.passRate)}); eval ${summary.eval.passed}/${summary.eval.total} (${formatPassPercent(summary.eval.passRate)})`,
    );
    if (summary.promptFingerprint) {
      io.stdout(
        `Prompt fingerprint: ${summary.promptFingerprint.combinedSha256.slice(0, 16)}… (catalog v${summary.promptFingerprint.preferenceCatalogVersion})`,
      );
    }
  }
  io.stdout(
    `Manual review: ${summary.manualReview.reviewed}/${summary.manualReview.total} reviewed, ${summary.manualReview.pending} pending`,
  );
  for (const result of results) {
    const label = result.targeted ? "" : " [prerequisite]";
    const latency = result.latencyMs === null ? "-" : `${result.latencyMs}ms`;
    io.stdout(
      `  ${result.passed ? "PASS" : "FAIL"} ${result.caseId}${label} (${latency})${
        result.failureReasons.length > 0
          ? ` — ${result.failureReasons.join("; ")}`
          : ""
      }`,
    );
  }
}

function formatLatencySet(stats: RunSummary["latencyMs"]["attempted"]): string {
  if (stats.count === 0) return "n=0";
  return `n=${stats.count} min=${formatLatency(stats.minMs)} avg=${formatLatency(stats.avgMs)} p50=${formatLatency(stats.p50Ms)} p90=${formatLatency(stats.p90Ms)} p95=${formatLatency(stats.p95Ms)} max=${formatLatency(stats.maxMs)}`;
}

function formatReviewDimensions(review: ManualReview): string {
  return REVIEW_DIMENSION_KEYS.map((key) => {
    const dimension = review.dimensions[key];
    return `${key}=${dimension.score}${dimension.notes ? ` (${dimension.notes})` : ""}`;
  }).join(", ");
}

function renderStoredRunReport(stored: StoredRun): string {
  const { metadata, summary, reviews } = stored;
  const lines: string[] = [];
  lines.push(`Run: ${metadata.runId}`);
  lines.push(
    `Status: ${metadata.status} | Created: ${metadata.createdAt} | Finished: ${metadata.finishedAt ?? "-"} | Duration: ${metadata.durationMs === null ? "-" : `${metadata.durationMs} ms`}`,
  );
  lines.push(
    `Dataset: ${metadata.dataset.title ?? metadata.dataset.name} (${metadata.dataset.name})`,
  );
  lines.push(`API: ${metadata.api.baseUrl} (${metadata.api.authMode} auth)`);
  if (metadata.error) {
    lines.push(`Run error: ${metadata.error}`);
  }
  lines.push(
    `Structural (targeted): ${summary.automated.passed}/${summary.automated.total} passed (${formatPassPercent(summary.automated.passRate)}), ${summary.automated.failed} failed`,
  );
  lines.push(
    `Executed: ${summary.automated.executedTotal} case(s), ${summary.automated.prerequisites} prerequisite(s)`,
  );
  lines.push(`Latency attempted: ${formatLatencySet(summary.latencyMs.attempted)}`);
  lines.push(`Latency passed:    ${formatLatencySet(summary.latencyMs.passed)}`);
  lines.push(
    `Manual review: ${summary.manualReview.reviewed}/${summary.manualReview.total} reviewed (${summary.manualReview.passed} pass, ${summary.manualReview.failed} fail), ${summary.manualReview.pending} pending`,
  );
  lines.push("");
  lines.push("Cases:");
  for (const row of summary.results) {
    const review = reviews?.reviews[row.caseId] ?? null;
    const manual = review
      ? `${review.verdict.toUpperCase()} by ${review.reviewer} at ${review.reviewedAt}`
      : "pending";
    lines.push(
      `  ${row.automatedPassed ? "PASS" : "FAIL"} ${row.caseId}${row.targeted ? "" : " [prerequisite]"} | category=${row.category} | latency=${row.latencyMs === null ? "-" : `${row.latencyMs} ms`} | manual=${manual}`,
    );
    if (row.failureReasons.length > 0) {
      lines.push(`       Failure reasons: ${row.failureReasons.join("; ")}`);
    }
    if (row.imageUrl || row.imageLocalPath) {
      lines.push(
        `       Output: ${row.imageUrl ?? "-"}${row.imageLocalPath ? ` | local=${row.imageLocalPath}` : ""}`,
      );
    }
    if (review) {
      lines.push(`       Dimensions: ${formatReviewDimensions(review)}`);
      if (review.notes.trim()) {
        lines.push(`       Review notes: ${review.notes}`);
      }
    }
  }
  return lines.join("\n");
}

function renderRunList(items: RunListItem[]): string {
  if (items.length === 0) return "No stored eval runs found.";
  const lines: string[] = [];
  lines.push("Run ID | Created | Status | Automated | Pass rate | Manual review");
  for (const item of items) {
    lines.push(
      `${item.runId} | ${item.createdAt} | ${item.status} | ${item.passed}/${item.total} (failed ${item.failed}) | ${formatPassPercent(item.passRate)} | ${item.manualReviewed} reviewed / ${item.manualPending} pending`,
    );
  }
  return lines.join("\n");
}

async function promptReviewer(
  io: CliIo,
  provided: string | undefined,
): Promise<string> {
  if (provided !== undefined && provided.trim().length > 0) return provided.trim();
  if (!io.isTTY || !io.ask) {
    throw new ReviewError(
      "Recording a manual review requires --reviewer <name> and --verdict <pass|fail> when not running in an interactive terminal",
    );
  }
  while (true) {
    const answer = (await io.ask("Reviewer name: ")).trim();
    if (answer.length > 0) return answer;
    io.stderr("Reviewer name is required.");
  }
}

async function promptVerdict(
  io: CliIo,
  provided: string | undefined,
): Promise<"pass" | "fail"> {
  if (provided !== undefined) return parseVerdict(provided);
  if (!io.isTTY || !io.ask) {
    throw new ReviewError(
      "Recording a manual review requires --verdict <pass|fail> when not running in an interactive terminal",
    );
  }
  while (true) {
    const answer = await io.ask("Verdict (pass/fail): ");
    try {
      return parseVerdict(answer);
    } catch (error) {
      if (!(error instanceof ReviewError)) throw error;
      io.stderr(error.message);
    }
  }
}

async function promptScore(
  io: CliIo,
  dimension: ReviewDimensionKey,
  provided: ReviewScore | undefined,
): Promise<ReviewScore> {
  if (provided !== undefined) return provided;
  if (!io.ask) return "na";
  while (true) {
    const answer = await io.ask(
      `${dimension} score (1-5 or na) [na]: `,
    );
    try {
      return parseReviewScore(answer);
    } catch (error) {
      if (!(error instanceof ReviewError)) throw error;
      io.stderr(error.message);
    }
  }
}

async function recordReviewCommand(
  io: Required<Pick<CliIo, "stdout" | "stderr">> & CliIo,
  runId: string,
  caseId: string,
  options: ReviewCliOptions,
  paths: EvalPaths,
): Promise<number> {
  const hasAllRequiredFlags =
    options.reviewer !== undefined && options.verdict !== undefined;
  if (!hasAllRequiredFlags && (!io.isTTY || !io.ask)) {
    throw new ReviewError(
      "Non-interactive review requires --reviewer <name> and --verdict <pass|fail>. " +
        `Example: pnpm eval:review ${runId} ${caseId} --reviewer "Your Name" --verdict pass --scores promptAdherence=4,overallSuitability=4`,
    );
  }

  const parsedScores = parseScoreAssignments(options.scores);
  const parsedDimensionNotes = parseDimensionNotes(options.dimensionNotes);

  const reviewer = await promptReviewer(io, options.reviewer);
  const verdict = await promptVerdict(io, options.verdict);
  const interactive = !hasAllRequiredFlags;

  const dimensions = {} as Record<ReviewDimensionKey, ReviewDimension>;
  for (const dimension of REVIEW_DIMENSION_KEYS) {
    const score = interactive
      ? await promptScore(io, dimension, parsedScores[dimension])
      : (parsedScores[dimension] ?? "na");
    const dimensionNote = parsedDimensionNotes[dimension];
    dimensions[dimension] = dimensionNote
      ? { score, notes: dimensionNote }
      : { score };
  }

  let notes = options.notes ?? "";
  if (interactive && options.notes === undefined && io.ask) {
    notes = (await io.ask("Overall notes (optional): ")).trim();
  }

  const input: ReviewInput = {
    reviewer,
    verdict,
    dimensions,
    notes,
  };
  const recorded = recordManualReview({
    resultsDir: paths.resultsDir,
    runId,
    caseId,
    input,
    ...(io.now ? { now: new Date(io.now()) } : {}),
  });
  io.stdout(`Recorded manual review for case "${caseId}" in run "${recorded.runId}"`);
  io.stdout(`Reviewer: ${recorded.review.reviewer} | Verdict: ${recorded.review.verdict.toUpperCase()}`);
  io.stdout(
    `Manual review progress: ${recorded.summary.manualReview.reviewed}/${recorded.summary.manualReview.total} reviewed (${recorded.summary.manualReview.passed} pass, ${recorded.summary.manualReview.failed} fail, ${recorded.summary.manualReview.pending} pending)`,
  );
  io.stdout(
    `Automated result unchanged: ${recorded.summary.automated.passed}/${recorded.summary.automated.total} passed (${formatPassPercent(recorded.summary.automated.passRate)})`,
  );
  io.stdout(`Files: ${recorded.reviewsPath}, ${recorded.summaryJsonPath}, ${recorded.summaryMarkdownPath}`);
  return 0;
}

export async function runCli(argv: string[], ioOverrides: Partial<CliIo> = {}): Promise<number> {
  const stdout = ioOverrides.stdout ?? ((line: string) => process.stdout.write(`${line}\n`));
  const stderr = ioOverrides.stderr ?? ((line: string) => process.stderr.write(`${line}\n`));
  const io: Required<Pick<CliIo, "stdout" | "stderr">> & CliIo = {
    ...ioOverrides,
    stdout,
    stderr,
    isTTY:
      ioOverrides.isTTY ??
      (Boolean(process.stdin.isTTY) && Boolean(process.stdout.isTTY)),
  };

  try {
    const parsed = parseCliArgs(argv);
    if (parsed.kind === "help") {
      io.stdout(HELP_TEXT);
      return 0;
    }
    if (parsed.kind === "version") {
      io.stdout(TOOL_VERSION);
      return 0;
    }

    if (parsed.kind === "judge") {
      const config = loadEvalConfig({
        repoRoot: io.repoRoot ?? REPO_ROOT,
        env: io.env ?? (process.env as EnvRecord),
      });
      const withPaths = applyPathOverrides(config, parsed.options);
      const runId =
        parsed.runId ??
        resolveLatestRunId(withPaths.resultsDir);
      const logger = createCliLogger(io);
      const outcome = await runJudgeForStoredRun({
        config: withPaths,
        runId,
        caseIds:
          parsed.options.caseIds.length > 0
            ? parsed.options.caseIds
            : undefined,
        logger,
        fetchImpl: io.fetchImpl,
        now: io.now,
      });
      io.stdout(`Re-judged ${outcome.updated} case(s) in run "${outcome.runId}"`);
      const stored = loadStoredRun(withPaths.resultsDir, outcome.runId);
      if (stored.summary.llmJudge.enabled) {
        io.stdout(
          `LLM judge: ${stored.summary.llmJudge.passed}/${stored.summary.llmJudge.judged} passed; eval ${stored.summary.eval.passed}/${stored.summary.eval.total} (${formatPassPercent(stored.summary.eval.passRate)})`,
        );
      }
      return stored.results.some((item) => item.targeted && !item.passed) ? 1 : 0;
    }

    if (parsed.kind === "run" || parsed.kind === "case") {
      const config = loadRunConfig(io, parsed.options);
      const logger = createCliLogger(io);
      const api = io.apiFactory ? io.apiFactory(config) : undefined;
      const outcome = await runEval({
        config,
        api,
        caseIds: parsed.kind === "case" ? [parsed.caseId] : undefined,
        logger,
        fetchImpl: io.fetchImpl,
        now: io.now,
        sleep: io.sleep,
        createId: io.createId,
      });
      printRunOutcome(io, outcome);
      if (outcome.metadata.status === "error") {
        io.stderr(`Run failed: ${outcome.metadata.error ?? "unknown error"}`);
        return 1;
      }
      return outcome.metadata.status === "completed" ? 0 : 1;
    }

    if (parsed.kind === "pack") {
      const paths = loadPaths(io, parsed.options);
      const result = buildProofPack({
        resultsDir: paths.resultsDir,
        packsDir: paths.packsDir,
        runId: parsed.runId,
        now: io.now,
      });
      io.stdout(`Proof pack built for run "${result.runId}"`);
      io.stdout(`Pack folder: ${result.packDir}`);
      io.stdout(`Zip: ${result.zipPath} (${result.zipBytes} bytes)`);
      io.stdout(`Cases: ${result.caseCount}`);
      io.stdout(`Manifest: ${result.manifestPath}`);
      return 0;
    }

    if (parsed.kind === "report") {
      const paths = loadPaths(io, parsed.options);
      if (parsed.options.list) {
        const items = listRunItems(paths.resultsDir);
        if (parsed.options.json) {
          io.stdout(JSON.stringify(items, null, 2));
        } else {
          io.stdout(renderRunList(items));
        }
        return 0;
      }
      const stored = loadStoredRun(paths.resultsDir, parsed.runId);
      if (parsed.options.json) {
        io.stdout(JSON.stringify(stored.summary, null, 2));
      } else {
        io.stdout(renderStoredRunReport(stored));
      }
      return 0;
    }

    if (parsed.kind === "review") {
      const paths = loadPaths(io, parsed.options);
      return await recordReviewCommand(
        io,
        parsed.runId,
        parsed.caseId,
        parsed.options,
        paths,
      );
    }

    return 1;
  } catch (error) {
    if (error instanceof CliArgsError) {
      if (error.message === "__HELP__") {
        io.stdout(HELP_TEXT);
        return 0;
      }
      io.stderr(`Error: ${error.message}`);
      io.stderr('Run "thumbcraft-eval --help" for usage.');
      return 2;
    }
    io.stderr(`Error: ${errorMessage(error)}`);
    return 1;
  }
}
