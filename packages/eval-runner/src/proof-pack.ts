import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { renderSummaryMarkdown } from "./report.js";
import { loadStoredRun, RunStoreError } from "./store.js";
import type {
  EvalCase,
  ManualReview,
  ReviewFile,
  ReviewVerdict,
  RunSummary,
} from "./types.js";
import { writeZipFile, type ZipEntry } from "./zip.js";
import { TOOL_NAME, TOOL_VERSION } from "./version.js";

export interface ProofPackCaseFiles {
  case: string;
  result: string;
  review: string;
  image: string | null;
  reference: string | null;
}

export interface ProofPackCaseEntry {
  caseId: string;
  title: string | null;
  category: string;
  targeted: boolean;
  automatedPassed: boolean;
  failureReasons: string[];
  latencyMs: number | null;
  generatedImageUrl: string | null;
  generatedImageLocalPath: string | null;
  manualReview: {
    status: "pending" | "reviewed";
    verdict: ReviewVerdict | null;
    reviewer: string | null;
    reviewedAt: string | null;
  };
  files: ProofPackCaseFiles;
}

export interface ProofPackManifest {
  schemaVersion: 1;
  kind: "thumbcraft-eval-proof-pack";
  runId: string;
  generatedAt: string;
  tool: { name: string; version: string };
  run: {
    status: string;
    createdAt: string;
    finishedAt: string | null;
    durationMs: number | null;
    apiBaseUrl: string;
    authMode: string;
  };
  dataset: {
    name: string;
    title: string | null;
    caseCount: number;
  };
  automated: RunSummary["automated"];
  manualReview: {
    total: number;
    reviewed: number;
    passed: number;
    failed: number;
    pending: number;
  };
  files: {
    readme: string;
    manifest: string;
    run: string;
    summaryJson: string;
    summaryMarkdown: string;
    reviews: string | null;
  };
  warnings: string[];
  cases: ProofPackCaseEntry[];
}

export interface BuildProofPackOptions {
  resultsDir: string;
  packsDir: string;
  runId?: string;
  now?: () => number;
}

export interface ProofPackResult {
  runId: string;
  packName: string;
  packDir: string;
  zipPath: string;
  manifestPath: string;
  readmePath: string;
  caseCount: number;
  zipBytes: number;
  manifest: ProofPackManifest;
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function toPosix(path: string): string {
  return path.replaceAll("\\", "/");
}

function writeJson(filePath: string, value: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function readSnapshotCase(filePath: string, caseId: string): EvalCase {
  if (!existsSync(filePath)) {
    throw new RunStoreError(
      `Missing input snapshot for case "${caseId}": ${filePath}. Re-run the eval with this runner to create a complete proof pack.`,
    );
  }
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as EvalCase;
  } catch (error) {
    throw new RunStoreError(
      `Could not parse input snapshot ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function copyIfReadable(source: string, destination: string): boolean {
  if (!existsSync(source) || !statSync(source).isFile()) return false;
  mkdirSync(dirname(destination), { recursive: true });
  copyFileSync(source, destination);
  return true;
}

function collectFiles(rootDir: string): Array<{ relativePath: string; absolutePath: string }> {
  const collected: Array<{ relativePath: string; absolutePath: string }> = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const absolutePath = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(absolutePath);
      } else if (entry.isFile()) {
        collected.push({
          relativePath: toPosix(relative(rootDir, absolutePath)),
          absolutePath,
        });
      }
    }
  };
  walk(rootDir);
  return collected.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

function renderReviewJson(caseId: string, review: ManualReview | null): Record<string, unknown> {
  if (!review) {
    return {
      status: "pending",
      caseId,
      note: "Not manually reviewed yet.",
    };
  }
  return {
    status: "reviewed",
    ...review,
  };
}

function renderProofPackReadme(
  manifest: ProofPackManifest,
  summary: RunSummary,
  reviews: ReviewFile | null,
): string {
  const lines: string[] = [];
  lines.push(`# Thumbcraft Eval Proof Pack — ${manifest.runId}`);
  lines.push("");
  lines.push(
    "This folder is a self-contained snapshot of one golden-set evaluation run: inputs, preferences, generated images, automated validation results, latency, and manual review status.",
  );
  lines.push("");
  lines.push("## Run summary");
  lines.push("");
  lines.push("| Field | Value |");
  lines.push("|-------|-------|");
  lines.push(`| Run ID | \`${manifest.runId}\` |`);
  lines.push(`| Generated | ${manifest.generatedAt} |`);
  lines.push(`| Status | ${manifest.run.status} |`);
  lines.push(
    `| Dataset | ${manifest.dataset.title ?? manifest.dataset.name} (\`${manifest.dataset.name}\`) |`,
  );
  lines.push(
    `| Automated pass rate (targeted) | **${manifest.automated.passed}/${manifest.automated.total}** (${(manifest.automated.passRate * 100).toFixed(1)}%) |`,
  );
  lines.push(
    `| Cases executed (incl. prerequisites) | ${summary.automated.executedTotal} |`,
  );
  lines.push(
    `| Manual review | ${manifest.manualReview.reviewed}/${manifest.manualReview.total} reviewed; ${manifest.manualReview.pending} pending |`,
  );
  lines.push(
    `| API base URL | ${manifest.run.apiBaseUrl} (${manifest.run.authMode} auth) |`,
  );
  lines.push("");
  lines.push(
    "> Automated validation only verifies completion, image URL/delivery, decodable bytes, dimensions/aspect ratio, minimum file size, and latency. It does not measure prompt adherence, composition, visual quality, text accuracy, face emphasis, or overall suitability. Manual review is separate and never changes the automated pass/fail result.",
  );
  lines.push("");
  lines.push("## Layout");
  lines.push("");
  lines.push("```text");
  lines.push("README.md              # this overview");
  lines.push("manifest.json          # machine-readable index with S3 URLs and file paths");
  lines.push("run.json               # run metadata (environment, auth mode, timings, accounts)");
  lines.push("summary.json           # structured summary (automated + manual review + latency)");
  lines.push("summary.md             # human-readable run summary");
  lines.push("reviews.json           # recorded manual reviews (when present)");
  lines.push("cases/<caseId>/");
  lines.push("  case.json            # input prompt, preferences, model, validation rules");
  lines.push("  result.json          # per-case structured result and validation checks");
  lines.push("  review.json          # manual review status (pending or reviewed)");
  lines.push("  image.<ext>          # generated image when downloaded");
  lines.push("  reference.<ext>      # reference fixture when the case used one");
  lines.push("```");
  lines.push("");
  lines.push("## Case index");
  lines.push("");
  lines.push(
    "| Case | Category | Targeted | Automated | Latency | Manifest image URL | Local image | Manual review | Files |",
  );
  lines.push(
    "|------|----------|----------|-----------|---------|--------------------|-------------|---------------|-------|",
  );
  for (const entry of manifest.cases) {
    const imageLink = entry.files.image
      ? `[${entry.files.image}](${entry.files.image})`
      : "-";
    const reviewStatus = entry.manualReview.status === "reviewed"
      ? `${entry.manualReview.verdict?.toUpperCase() ?? "REVIEWED"} (${entry.manualReview.reviewer ?? "unknown"})`
      : "pending";
    const files = [
      `[case](${entry.files.case})`,
      `[result](${entry.files.result})`,
      `[review](${entry.files.review})`,
      ...(entry.files.reference ? [`[reference](${entry.files.reference})`] : []),
    ].join(" ");
    const escape = (value: string): string =>
      value.replace(/\r?\n/g, " ").replace(/\|/g, "\\|");
    lines.push(
      `| \`${entry.caseId}\` | ${escape(entry.category)} | ${entry.targeted ? "yes" : "no (prerequisite)"} | ${entry.automatedPassed ? "PASS" : "FAIL"} | ${
        entry.latencyMs === null ? "-" : `${entry.latencyMs} ms`
      } | ${entry.generatedImageUrl ? `<${entry.generatedImageUrl}>` : "-"} | ${imageLink} | ${reviewStatus} | ${files} |`,
    );
  }
  lines.push("");
  if (manifest.warnings.length > 0) {
    lines.push("## Pack warnings");
    lines.push("");
    for (const warning of manifest.warnings) {
      lines.push(`- ${warning}`);
    }
    lines.push("");
  }
  lines.push("## Automated failures");
  lines.push("");
  const failed = manifest.cases.filter(
    (entry) => entry.targeted && !entry.automatedPassed,
  );
  if (failed.length === 0) {
    lines.push("No targeted automated failures.");
  } else {
    for (const entry of failed) {
      lines.push(`- \`${entry.caseId}\`: ${entry.failureReasons.join("; ") || "failed"}`);
    }
  }
  lines.push("");
  lines.push("## Manual review");
  lines.push("");
  lines.push(
    `Reviewed ${manifest.manualReview.reviewed}/${manifest.manualReview.total} cases (${manifest.manualReview.passed} pass, ${manifest.manualReview.failed} fail, ${manifest.manualReview.pending} pending).`,
  );
  lines.push("");
  if (reviews && Object.keys(reviews.reviews).length > 0) {
    for (const entry of manifest.cases) {
      const review = reviews.reviews[entry.caseId];
      if (!review) continue;
      lines.push(`### \`${entry.caseId}\` — ${review.verdict.toUpperCase()}`);
      lines.push("");
      lines.push(`Reviewer: ${review.reviewer} | Reviewed at: ${review.reviewedAt}`);
      lines.push("");
      for (const [key, dimension] of Object.entries(review.dimensions)) {
        lines.push(
          `- ${key}: ${String(dimension.score)}${dimension.notes ? ` (${dimension.notes})` : ""}`,
        );
      }
      if (review.notes.trim()) {
        lines.push("", `Notes: ${review.notes}`);
      }
      lines.push("");
    }
  } else {
    lines.push("No manual reviews recorded for this run yet.");
    lines.push("");
  }
  lines.push("## Reproduce");
  lines.push("");
  lines.push("```bash");
  lines.push("pnpm eval:golden");
  lines.push(`pnpm eval:report ${manifest.runId}`);
  lines.push(`pnpm eval:pack ${manifest.runId}`);
  lines.push(`pnpm eval:review ${manifest.runId} <caseId> --reviewer <name> --verdict pass --scores promptAdherence=4`);
  lines.push("```");
  lines.push("");
  return lines.join("\n");
}

export function buildProofPack(options: BuildProofPackOptions): ProofPackResult {
  const stored = loadStoredRun(options.resultsDir, options.runId);
  const { runId, runDir, metadata, results, reviews, summary } = stored;
  const nowMs = options.now?.() ?? Date.now();
  const generatedAt = new Date(nowMs).toISOString();
  const packName = `thumbcraft-eval-${runId}`;
  const packDir = join(options.packsDir, packName);
  const zipPath = join(options.packsDir, `${packName}.zip`);

  rmSync(packDir, { recursive: true, force: true });
  rmSync(zipPath, { force: true });
  mkdirSync(packDir, { recursive: true });
  mkdirSync(options.packsDir, { recursive: true });

  writeJson(join(packDir, "run.json"), metadata);
  writeJson(join(packDir, "summary.json"), summary);
  writeFileSync(
    join(packDir, "summary.md"),
    renderSummaryMarkdown(summary, reviews),
    "utf8",
  );
  if (reviews) {
    writeJson(join(packDir, "reviews.json"), reviews);
  }

  const warnings: string[] = [];
  const caseEntries: ProofPackCaseEntry[] = [];

  for (const result of results) {
    const caseId = result.caseId;
    const caseDir = join(packDir, "cases", caseId);
    mkdirSync(caseDir, { recursive: true });

    const snapshotCasePath = join(runDir, "inputs", "cases", `${caseId}.json`);
    const snapshotCase = readSnapshotCase(snapshotCasePath, caseId);
    const caseRel = `cases/${caseId}/case.json`;
    const resultRel = `cases/${caseId}/result.json`;
    const reviewRel = `cases/${caseId}/review.json`;
    copyFileSync(snapshotCasePath, join(packDir, "cases", caseId, "case.json"));
    writeJson(join(packDir, "cases", caseId, "result.json"), result);

    const review = reviews?.reviews[caseId] ?? null;
    writeJson(join(packDir, "cases", caseId, "review.json"), renderReviewJson(caseId, review));

    let imageRel: string | null = null;
    const localPath = result.image?.localPath ?? null;
    if (localPath) {
      const candidate = resolve(runDir, localPath);
      if (isInside(runDir, candidate)) {
        const ext = extname(candidate) || ".bin";
        const destinationRel = `cases/${caseId}/image${ext}`;
        if (copyIfReadable(candidate, join(packDir, destinationRel))) {
          imageRel = destinationRel;
        } else {
          warnings.push(
            `Generated image for case "${caseId}" was not found at ${candidate}`,
          );
        }
      } else {
        warnings.push(
          `Generated image path for case "${caseId}" points outside the run directory: ${localPath}`,
        );
      }
    }

    let referenceRel: string | null = null;
    if (snapshotCase.referenceImage) {
      const fixtureName = basename(snapshotCase.referenceImage);
      const fixtureCandidates = [
        join(runDir, "inputs", "fixtures", caseId, fixtureName),
        join(runDir, "inputs", "fixtures", fixtureName),
      ];
      const fixtureSource = fixtureCandidates.find(
        (candidate) => existsSync(candidate) && statSync(candidate).isFile(),
      );
      if (fixtureSource) {
        const ext = extname(fixtureSource) || ".bin";
        const destinationRel = `cases/${caseId}/reference${ext}`;
        mkdirSync(dirname(join(packDir, destinationRel)), { recursive: true });
        copyFileSync(fixtureSource, join(packDir, destinationRel));
        referenceRel = destinationRel;
      } else {
        warnings.push(
          `Reference fixture for case "${caseId}" was not found in the run input snapshot (${snapshotCase.referenceImage})`,
        );
      }
    }

    const manualReview = review
      ? {
          status: "reviewed" as const,
          verdict: review.verdict,
          reviewer: review.reviewer,
          reviewedAt: review.reviewedAt,
        }
      : {
          status: "pending" as const,
          verdict: null,
          reviewer: null,
          reviewedAt: null,
        };

    caseEntries.push({
      caseId,
      title: result.title,
      category: result.category,
      targeted: result.targeted,
      automatedPassed: result.passed,
      failureReasons: [...result.failureReasons],
      latencyMs: result.latencyMs,
      generatedImageUrl: result.image?.url ?? result.message?.imageUrl ?? null,
      generatedImageLocalPath: result.image?.localPath ?? null,
      manualReview,
      files: {
        case: caseRel,
        result: resultRel,
        review: reviewRel,
        image: imageRel,
        reference: referenceRel,
      },
    });
  }

  const manifest: ProofPackManifest = {
    schemaVersion: 1,
    kind: "thumbcraft-eval-proof-pack",
    runId,
    generatedAt,
    tool: { name: TOOL_NAME, version: TOOL_VERSION },
    run: {
      status: metadata.status,
      createdAt: metadata.createdAt,
      finishedAt: metadata.finishedAt,
      durationMs: metadata.durationMs,
      apiBaseUrl: metadata.api.baseUrl,
      authMode: metadata.api.authMode,
    },
    dataset: {
      name: metadata.dataset.name,
      title: metadata.dataset.title,
      caseCount: metadata.dataset.caseCount,
    },
    automated: { ...summary.automated },
    manualReview: {
      total: summary.manualReview.total,
      reviewed: summary.manualReview.reviewed,
      passed: summary.manualReview.passed,
      failed: summary.manualReview.failed,
      pending: summary.manualReview.pending,
    },
    files: {
      readme: "README.md",
      manifest: "manifest.json",
      run: "run.json",
      summaryJson: "summary.json",
      summaryMarkdown: "summary.md",
      reviews: reviews ? "reviews.json" : null,
    },
    warnings,
    cases: caseEntries,
  };

  writeJson(join(packDir, "manifest.json"), manifest);
  writeFileSync(
    join(packDir, "README.md"),
    renderProofPackReadme(manifest, summary, reviews),
    "utf8",
  );

  const modifiedAt = new Date(nowMs);
  const entries: ZipEntry[] = collectFiles(packDir).map((file) => ({
    path: file.relativePath,
    data: readFileSync(file.absolutePath),
    modifiedAt,
  }));
  writeZipFile(zipPath, entries);

  return {
    runId,
    packName,
    packDir,
    zipPath,
    manifestPath: join(packDir, "manifest.json"),
    readmePath: join(packDir, "README.md"),
    caseCount: caseEntries.length,
    zipBytes: statSync(zipPath).size,
    manifest,
  };
}
