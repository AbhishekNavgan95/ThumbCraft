import { randomBytes } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveReferenceFixturePath, type ExecutionPlan } from "./dataset.js";
import { buildSummary, renderSummaryMarkdown } from "./report.js";
import type {
  EvalCaseResult,
  LoadedDataset,
  ReviewFile,
  RunListItem,
  RunMetadata,
  RunSummary,
} from "./types.js";

export class RunStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunStoreError";
  }
}

export function findRepoRoot(
  startDir: string = dirname(fileURLToPath(import.meta.url)),
): string {
  let current = resolve(startDir);
  for (let depth = 0; depth < 10; depth += 1) {
    if (
      existsSync(join(current, "pnpm-workspace.yaml")) ||
      existsSync(join(current, ".git"))
    ) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return resolve(startDir, "..", "..", "..");
}

export const REPO_ROOT = findRepoRoot();

export function defaultDatasetPath(repoRoot = REPO_ROOT): string {
  return join(repoRoot, "evals", "dataset.json");
}

export function defaultResultsDir(repoRoot = REPO_ROOT): string {
  return join(repoRoot, "evals", "results");
}

export function defaultPacksDir(repoRoot = REPO_ROOT): string {
  return join(repoRoot, "evals", "proof-packs");
}

export function resolveFromRepo(repoRoot: string, value: string): string {
  return isAbsolute(value) ? resolve(value) : resolve(repoRoot, value);
}

export function validateRunId(runId: string): string {
  const trimmed = runId.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 200 ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(trimmed) ||
    trimmed.includes("..")
  ) {
    throw new RunStoreError(
      `Invalid run id "${runId}": use letters, digits, ".", "_" or "-" (no path separators)`,
    );
  }
  return trimmed;
}

export function generateRunId(
  now: Date = new Date(),
  randomHex: () => string = () => randomBytes(3).toString("hex"),
): string {
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  return `${stamp}-${randomHex()}`;
}

export function writeJsonFile(filePath: string, value: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

export function readJsonFile(filePath: string): unknown {
  return JSON.parse(readFileSync(filePath, "utf8"));
}

export function ensureRunDirectory(resultsDir: string, runId: string): string {
  const safeRunId = validateRunId(runId);
  const runDir = join(resultsDir, safeRunId);
  for (const sub of [
    "inputs",
    join("inputs", "cases"),
    join("inputs", "fixtures"),
    "results",
    "images",
    "judge",
  ]) {
    mkdirSync(join(runDir, sub), { recursive: true });
  }
  return runDir;
}

export function snapshotRunInputs(params: {
  runDir: string;
  dataset: LoadedDataset;
  plan: ExecutionPlan;
  runId: string;
}): void {
  const { runDir, dataset, plan, runId } = params;
  const inputsDir = join(runDir, "inputs");
  copyFileSync(dataset.manifestPath, join(inputsDir, "dataset.json"));

  const orderedIds = plan.ordered.map((item) => item.id);
  const planInfo = {
    schemaVersion: 1,
    runId,
    dataset: {
      name: dataset.manifest.name,
      title: dataset.manifest.title ?? null,
    },
    selectedCaseIds: [...plan.targetedIds],
    orderedCaseIds: orderedIds,
    targetedCaseIds: orderedIds.filter((id) => plan.targetedIds.has(id)),
    dependencies: Object.fromEntries(
      plan.ordered.map((item) => [item.id, plan.ancestorsByCase.get(item.id) ?? []]),
    ),
    cases: plan.ordered.map((item) => ({
      id: item.id,
      caseFile: relative(dataset.rootDir, dataset.caseFiles.get(item.id)!).replaceAll(
        "\\",
        "/",
      ),
      ...(item.referenceImage ? { referenceImage: item.referenceImage } : {}),
    })),
  };
  writeJsonFile(join(inputsDir, "plan.json"), planInfo);

  for (const item of plan.ordered) {
    const caseFile = dataset.caseFiles.get(item.id);
    if (!caseFile) {
      throw new RunStoreError(
        `Missing source file for case "${item.id}" while snapshotting inputs`,
      );
    }
    copyFileSync(caseFile, join(inputsDir, "cases", `${item.id}.json`));
    const fixturePath = resolveReferenceFixturePath(dataset, item);
    if (fixturePath) {
      const destinationDir = join(inputsDir, "fixtures", item.id);
      mkdirSync(destinationDir, { recursive: true });
      copyFileSync(fixturePath, join(destinationDir, basename(fixturePath)));
    }
  }
}

export function runMetadataPath(resultsDir: string, runId: string): string {
  return join(resultsDir, validateRunId(runId), "run.json");
}

export function writeRunMetadata(
  resultsDir: string,
  metadata: RunMetadata,
): void {
  writeJsonFile(runMetadataPath(resultsDir, metadata.runId), metadata);
}

export function writeCaseResult(
  resultsDir: string,
  result: EvalCaseResult,
): void {
  writeJsonFile(
    join(resultsDir, validateRunId(result.runId), "results", `${result.caseId}.json`),
    result,
  );
}

export function reviewsPath(resultsDir: string, runId: string): string {
  return join(resultsDir, validateRunId(runId), "reviews.json");
}

export function judgeResultPath(
  resultsDir: string,
  runId: string,
  caseId: string,
): string {
  return join(
    resultsDir,
    validateRunId(runId),
    "judge",
    `${caseId}.json`,
  );
}

export function readReviews(
  resultsDir: string,
  runId: string,
): ReviewFile | null {
  const path = reviewsPath(resultsDir, runId);
  if (!existsSync(path)) return null;
  let raw: unknown;
  try {
    raw = readJsonFile(path);
  } catch (error) {
    throw new RunStoreError(
      `Could not parse ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (
    !raw ||
    typeof raw !== "object" ||
    (raw as { schemaVersion?: unknown }).schemaVersion !== 1 ||
    typeof (raw as { reviews?: unknown }).reviews !== "object" ||
    (raw as { reviews?: unknown }).reviews === null
  ) {
    throw new RunStoreError(`Invalid review file: ${path}`);
  }
  return raw as ReviewFile;
}

export function readRunMetadata(resultsDir: string, runId: string): RunMetadata {
  const safeRunId = validateRunId(runId);
  const path = runMetadataPath(resultsDir, safeRunId);
  if (!existsSync(path)) {
    throw new RunStoreError(`Run "${safeRunId}" not found under ${resultsDir}`);
  }
  let raw: unknown;
  try {
    raw = readJsonFile(path);
  } catch (error) {
    throw new RunStoreError(
      `Could not parse ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (
    !raw ||
    typeof raw !== "object" ||
    (raw as { schemaVersion?: unknown }).schemaVersion !== 1 ||
    (raw as { kind?: unknown }).kind !== "thumbcraft-eval-run" ||
    typeof (raw as { runId?: unknown }).runId !== "string"
  ) {
    throw new RunStoreError(`Invalid run metadata: ${path}`);
  }
  return raw as RunMetadata;
}

export function readCaseResults(
  resultsDir: string,
  metadata: RunMetadata,
): EvalCaseResult[] {
  const resultsPath = join(
    resultsDir,
    validateRunId(metadata.runId),
    "results",
  );
  if (!existsSync(resultsPath) || !statSync(resultsPath).isDirectory()) {
    return [];
  }
  const byCaseId = new Map<string, EvalCaseResult>();
  for (const name of readdirSync(resultsPath)) {
    if (!name.endsWith(".json")) continue;
    const filePath = join(resultsPath, name);
    let raw: unknown;
    try {
      raw = readJsonFile(filePath);
    } catch (error) {
      throw new RunStoreError(
        `Could not parse ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (
      !raw ||
      typeof raw !== "object" ||
      (raw as { schemaVersion?: unknown }).schemaVersion !== 1 ||
      typeof (raw as { caseId?: unknown }).caseId !== "string"
    ) {
      throw new RunStoreError(`Invalid case result file: ${filePath}`);
    }
    const result = raw as EvalCaseResult;
    byCaseId.set(result.caseId, result);
  }

  const orderedIds = metadata.dataset?.executedCaseIds ?? [];
  const ordered: EvalCaseResult[] = [];
  const seen = new Set<string>();
  for (const id of orderedIds) {
    const result = byCaseId.get(id);
    if (result) {
      ordered.push(result);
      seen.add(id);
    }
  }
  const remaining = [...byCaseId.values()]
    .filter((result) => !seen.has(result.caseId))
    .sort((a, b) => {
      if (a.startedAt !== b.startedAt) return a.startedAt.localeCompare(b.startedAt);
      return a.caseId.localeCompare(b.caseId);
    });
  return [...ordered, ...remaining];
}

export function summaryPaths(
  resultsDir: string,
  runId: string,
): { json: string; markdown: string } {
  const runDir = join(resultsDir, validateRunId(runId));
  return {
    json: join(runDir, "summary.json"),
    markdown: join(runDir, "summary.md"),
  };
}

export function saveRunSummary(params: {
  resultsDir: string;
  metadata: RunMetadata;
  results: EvalCaseResult[];
  reviews: ReviewFile | null;
  generatedAt?: string;
}): RunSummary {
  const { resultsDir, metadata, results, reviews } = params;
  const summary = buildSummary({
    runId: metadata.runId,
    createdAt: metadata.createdAt,
    finishedAt: metadata.finishedAt,
    dataset: {
      name: metadata.dataset.name,
      title: metadata.dataset.title,
    },
    results,
    reviews,
    generatedAt: params.generatedAt,
    promptFingerprint: metadata.promptFingerprint ?? null,
    llmJudgeEnabled: metadata.llmJudge?.enabled ?? false,
  });
  const paths = summaryPaths(resultsDir, metadata.runId);
  writeJsonFile(paths.json, summary);
  writeFileSync(
    paths.markdown,
    renderSummaryMarkdown(summary, reviews),
    "utf8",
  );
  return summary;
}

function readStoredSummary(
  resultsDir: string,
  runId: string,
): RunSummary | null {
  const path = summaryPaths(resultsDir, runId).json;
  if (!existsSync(path)) return null;
  try {
    const raw = readJsonFile(path);
    if (
      raw &&
      typeof raw === "object" &&
      (raw as { schemaVersion?: unknown }).schemaVersion === 1 &&
      (raw as { kind?: unknown }).kind === "thumbcraft-eval-summary" &&
      Array.isArray((raw as { results?: unknown }).results)
    ) {
      return raw as RunSummary;
    }
  } catch {
    return null;
  }
  return null;
}

export interface StoredRun {
  runId: string;
  runDir: string;
  metadata: RunMetadata;
  results: EvalCaseResult[];
  reviews: ReviewFile | null;
  summary: RunSummary;
}

export function loadStoredRun(
  resultsDir: string,
  requestedRunId?: string,
): StoredRun {
  const runId = requestedRunId
    ? validateRunId(requestedRunId)
    : resolveLatestRunId(resultsDir);
  const metadata = readRunMetadata(resultsDir, runId);
  const results = readCaseResults(resultsDir, metadata);
  const reviews = readReviews(resultsDir, runId);
  const summary =
    readStoredSummary(resultsDir, runId) ??
    buildSummary({
      runId,
      createdAt: metadata.createdAt,
      finishedAt: metadata.finishedAt,
      dataset: { name: metadata.dataset.name, title: metadata.dataset.title },
      results,
      reviews,
    });
  return {
    runId,
    runDir: join(resultsDir, runId),
    metadata,
    results,
    reviews,
    summary,
  };
}

function hasValidRunMetadata(resultsDir: string, dirName: string): boolean {
  try {
    const metadata = readRunMetadata(resultsDir, dirName);
    return metadata.runId === dirName;
  } catch {
    return false;
  }
}

export function listRunItems(resultsDir: string): RunListItem[] {
  if (!existsSync(resultsDir) || !statSync(resultsDir).isDirectory()) {
    return [];
  }
  const items: RunListItem[] = [];
  for (const name of readdirSync(resultsDir)) {
    if (!hasValidRunMetadata(resultsDir, name)) continue;
    try {
      const stored = loadStoredRun(resultsDir, name);
      items.push({
        runId: stored.runId,
        createdAt: stored.metadata.createdAt,
        finishedAt: stored.metadata.finishedAt,
        status: stored.metadata.status,
        total: stored.summary.automated.total,
        passed: stored.summary.automated.passed,
        failed: stored.summary.automated.failed,
        passRate: stored.summary.automated.passRate,
        manualReviewed: stored.summary.manualReview.reviewed,
        manualPending: stored.summary.manualReview.pending,
        judgePassed: stored.summary.llmJudge?.passed ?? 0,
        judgeFailed: stored.summary.llmJudge?.failed ?? 0,
        evalPassRate: stored.summary.eval?.passRate ?? stored.summary.automated.passRate,
      });
    } catch {
      // Ignore malformed/partial run directories when listing.
    }
  }
  return items.sort((a, b) => {
    const createdCompare = b.createdAt.localeCompare(a.createdAt);
    if (createdCompare !== 0) return createdCompare;
    return b.runId.localeCompare(a.runId);
  });
}

export function resolveLatestRunId(resultsDir: string): string {
  const items = listRunItems(resultsDir);
  if (items.length === 0) {
    throw new RunStoreError(
      `No stored eval runs found under ${resultsDir}. Run \`pnpm eval:golden\` first.`,
    );
  }
  return items[0]!.runId;
}
