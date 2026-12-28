import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { createExecutionPlan, loadDataset } from "./dataset.js";
import { buildProofPack } from "./proof-pack.js";
import {
  ensureRunDirectory,
  RunStoreError,
  saveRunSummary,
  snapshotRunInputs,
  writeCaseResult,
  writeJsonFile,
  writeRunMetadata,
} from "./store.js";
import { recordManualReview } from "./review.js";
import {
  makeCase,
  makeCaseResult,
  makePng,
  makeTempDir,
  removeDir,
  writeTestDataset,
} from "./test/helpers.js";
import type {
  EvalCaseResult,
  RunMetadata,
  RunSummary,
} from "./types.js";

const tempDirs: string[] = [];

function tempDir(prefix?: string): string {
  const dir = makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) removeDir(tempDirs.pop()!);
});

interface ZipEntry {
  path: string;
  data: Buffer;
}

function parseZip(buffer: Buffer): ZipEntry[] {
  const endOffset = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  expect(endOffset).toBeGreaterThanOrEqual(0);
  const entryCount = buffer.readUInt16LE(endOffset + 10);
  const centralOffset = buffer.readUInt32LE(endOffset + 16);
  const entries: ZipEntry[] = [];
  let offset = centralOffset;
  for (let index = 0; index < entryCount; index += 1) {
    expect(buffer.readUInt32LE(offset)).toBe(0x02014b50);
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString("utf8", offset + 46, offset + 46 + nameLength);
    expect(buffer.readUInt32LE(localOffset)).toBe(0x04034b50);
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart =
      localOffset + 30 + localNameLength + localExtraLength;
    const compressed = buffer.subarray(dataStart, dataStart + compressedSize);
    const data = method === 0 ? Buffer.from(compressed) : inflateRawSync(compressed);
    entries.push({ path: name, data });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function makeMetadata(params: {
  runId: string;
  datasetName: string;
  datasetTitle: string | null;
  caseCount: number;
  selectedCaseIds: string[];
  executedCaseIds: string[];
}): RunMetadata {
  return {
    schemaVersion: 1,
    kind: "thumbcraft-eval-run",
    runId: params.runId,
    createdAt: "2026-01-02T03:00:00.000Z",
    finishedAt: "2026-01-02T03:05:00.000Z",
    durationMs: 300_000,
    status: "completed_with_failures",
    error: null,
    tool: { name: "@thumbcraft/eval-runner", version: "0.1.0" },
    environment: { node: process.version, platform: process.platform },
    dataset: {
      schemaVersion: 1,
      name: params.datasetName,
      title: params.datasetTitle,
      caseCount: params.caseCount,
      selectedCaseIds: params.selectedCaseIds,
      executedCaseIds: params.executedCaseIds,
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
  };
}

describe("buildProofPack", () => {
  it("builds a complete proof pack with reviewed and pending cases plus a zip", () => {
    const root = tempDir("eval-pack-");
    const datasetRoot = join(root, "dataset");
    const fixtureDir = join(datasetRoot, "fixtures");
    mkdirSync(fixtureDir, { recursive: true });
    const referencePng = makePng(640, 360, 96);
    writeFileSync(join(fixtureDir, "ref.png"), referencePng);

    writeTestDataset(datasetRoot, [
      makeCase("case-a", {
        title: "First Case",
        category: "text-disabled",
        prompt: "A product photo without text",
        preferences: { includeText: "No", mood: "cinematic" },
        referenceImage: "fixtures/ref.png",
      }),
      makeCase("case-b", {
        title: "Second Case",
        category: "style-range",
        prompt: "An anime style scene",
      }),
    ]);

    const dataset = loadDataset(join(datasetRoot, "dataset.json"));
    const plan = createExecutionPlan(dataset.cases);
    const runId = "run-pack-1";
    const resultsDir = join(root, "results");
    const packsDir = join(root, "packs");
    const runDir = ensureRunDirectory(resultsDir, runId);
    snapshotRunInputs({ runDir, dataset, plan, runId });

    const imagePng = makePng(1024, 576, 128);
    writeFileSync(join(runDir, "images", "case-a.png"), imagePng);

    const baseA = makeCaseResult(runId, "case-a");
    const resultA: EvalCaseResult = {
      ...baseA,
      title: "First Case",
      category: "text-disabled",
      latencyMs: 1234,
      image: {
        ...baseA.image!,
        url: "https://cdn.example/generated/case-a.png",
        localPath: "images/case-a.png",
        bytes: imagePng.length,
        sha256: "b".repeat(64),
      },
    };
    const baseB = makeCaseResult(runId, "case-b");
    const resultB: EvalCaseResult = {
      ...baseB,
      title: "Second Case",
      category: "style-range",
      passed: false,
      structuralPassed: false,
      failureReasons: ["image_download: download failed"],
      latencyMs: null,
      image: null,
      message: null,
    };

    const metadata = makeMetadata({
      runId,
      datasetName: dataset.manifest.name,
      datasetTitle: dataset.manifest.title ?? null,
      caseCount: dataset.cases.length,
      selectedCaseIds: ["case-a", "case-b"],
      executedCaseIds: ["case-a", "case-b"],
    });
    writeRunMetadata(resultsDir, metadata);
    writeCaseResult(resultsDir, resultA);
    writeCaseResult(resultsDir, resultB);
    saveRunSummary({
      resultsDir,
      metadata,
      results: [resultA, resultB],
      reviews: null,
      generatedAt: "2026-01-02T03:05:00.000Z",
    });

    const recorded = recordManualReview({
      resultsDir,
      runId,
      caseId: "case-a",
      now: new Date("2026-01-02T04:00:00.000Z"),
      input: {
        reviewer: "Alice",
        verdict: "pass",
        dimensions: {
          promptAdherence: { score: 5, notes: "Matches brief" },
          composition: 4,
          visualQuality: 4,
          textAccuracy: "na",
          faceEmphasis: "na",
          overallSuitability: 4,
        },
        notes: "Looks good",
      },
    });

    const pack = buildProofPack({
      resultsDir,
      packsDir,
      now: () => Date.parse("2026-01-03T00:00:00.000Z"),
    });

    expect(pack.runId).toBe(runId);
    expect(pack.packName).toBe(`thumbcraft-eval-${runId}`);
    expect(pack.packDir).toBe(join(packsDir, `thumbcraft-eval-${runId}`));
    expect(pack.zipPath).toBe(join(packsDir, `thumbcraft-eval-${runId}.zip`));
    expect(pack.caseCount).toBe(2);
    expect(pack.zipBytes).toBeGreaterThan(0);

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
    ]) {
      expect(existsSync(join(pack.packDir, relative)), relative).toBe(true);
    }

    const { manifest } = pack;
    expect(manifest).toMatchObject({
      schemaVersion: 1,
      kind: "thumbcraft-eval-proof-pack",
      runId,
      generatedAt: "2026-01-03T00:00:00.000Z",
      run: {
        status: "completed_with_failures",
        createdAt: metadata.createdAt,
        finishedAt: metadata.finishedAt,
        durationMs: metadata.durationMs,
        apiBaseUrl: "http://localhost:3000",
        authMode: "token",
      },
      dataset: {
        name: dataset.manifest.name,
        title: dataset.manifest.title,
        caseCount: 2,
      },
      automated: {
        total: 2,
        passed: 1,
        failed: 1,
        passRate: 0.5,
        executedTotal: 2,
        prerequisites: 0,
      },
      manualReview: { total: 2, reviewed: 1, passed: 1, failed: 0, pending: 1 },
      files: {
        readme: "README.md",
        manifest: "manifest.json",
        run: "run.json",
        summaryJson: "summary.json",
        summaryMarkdown: "summary.md",
        reviews: "reviews.json",
      },
      warnings: [],
    });
    expect(manifest.cases).toHaveLength(2);
    expect(manifest.cases[0]).toMatchObject({
      caseId: "case-a",
      title: "First Case",
      category: "text-disabled",
      targeted: true,
      automatedPassed: true,
      failureReasons: [],
      latencyMs: 1234,
      generatedImageUrl: "https://cdn.example/generated/case-a.png",
      generatedImageLocalPath: "images/case-a.png",
      manualReview: {
        status: "reviewed",
        verdict: "pass",
        reviewer: "Alice",
        reviewedAt: "2026-01-02T04:00:00.000Z",
      },
      files: {
        case: "cases/case-a/case.json",
        result: "cases/case-a/result.json",
        review: "cases/case-a/review.json",
        image: "cases/case-a/image.png",
        reference: "cases/case-a/reference.png",
      },
    });
    expect(manifest.cases[1]).toMatchObject({
      caseId: "case-b",
      automatedPassed: false,
      failureReasons: ["image_download: download failed"],
      latencyMs: null,
      generatedImageUrl: null,
      manualReview: {
        status: "pending",
        verdict: null,
        reviewer: null,
        reviewedAt: null,
      },
      files: {
        image: null,
        reference: null,
      },
    });

    expect(readJson(join(pack.packDir, "run.json"))).toEqual({
      ...metadata,
      dataset: { ...metadata.dataset },
    });
    expect(readJson(join(pack.packDir, "summary.json"))).toEqual(recorded.summary);
    expect(readJson(join(pack.packDir, "reviews.json"))).toEqual(recorded.reviewsFile);
    expect(
      readFileSync(join(pack.packDir, "cases", "case-a", "case.json"), "utf8"),
    ).toBe(
      readFileSync(join(runDir, "inputs", "cases", "case-a.json"), "utf8"),
    );
    expect(readJson(join(pack.packDir, "cases", "case-a", "result.json"))).toEqual(
      resultA,
    );
    expect(readJson(join(pack.packDir, "cases", "case-a", "review.json"))).toEqual({
      status: "reviewed",
      ...recorded.review,
    });
    expect(readJson(join(pack.packDir, "cases", "case-b", "review.json"))).toEqual({
      status: "pending",
      caseId: "case-b",
      note: "Not manually reviewed yet.",
    });
    expect(
      readFileSync(join(pack.packDir, "cases", "case-a", "image.png")).equals(
        imagePng,
      ),
    ).toBe(true);
    expect(
      readFileSync(
        join(pack.packDir, "cases", "case-a", "reference.png"),
      ).equals(referencePng),
    ).toBe(true);

    const readme = readFileSync(join(pack.packDir, "README.md"), "utf8");
    expect(readme).toContain(`Thumbcraft Eval Proof Pack — ${runId}`);
    expect(readme).toContain("does not measure prompt adherence");
    expect(readme).toContain("Manual review is separate");
    expect(readme).toContain("Alice");
    expect(readme).toContain("Looks good");
    expect(readme).toContain("image_download: download failed");
    expect(readme).toContain(`pnpm eval:pack ${runId}`);
    expect(readme).not.toContain("Pack warnings");

    const summaryMarkdown = readFileSync(join(pack.packDir, "summary.md"), "utf8");
    expect(summaryMarkdown).toContain(`# Thumbcraft Golden Eval Summary - ${runId}`);

    const zipEntries = parseZip(readFileSync(pack.zipPath));
    const zipPaths = zipEntries.map((entry) => entry.path).sort();
    expect(zipPaths).toEqual(
      [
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
      ].sort(),
    );
    expect(
      zipEntries.find((entry) => entry.path === "cases/case-a/image.png")?.data.equals(
        imagePng,
      ),
    ).toBe(true);
    expect(
      zipEntries.find((entry) => entry.path === "manifest.json")?.data.toString("utf8"),
    ).toBe(readFileSync(join(pack.packDir, "manifest.json"), "utf8"));
  });

  it("omits reviews.json, records pending reviews, and warns about missing or unsafe files", () => {
    const root = tempDir("eval-pack-warn-");
    const datasetRoot = join(root, "dataset");
    const fixtureDir = join(datasetRoot, "fixtures");
    mkdirSync(fixtureDir, { recursive: true });
    writeFileSync(join(fixtureDir, "ref.png"), makePng(640, 360, 96));

    writeTestDataset(datasetRoot, [
      makeCase("case-outside", {
        referenceImage: "fixtures/ref.png",
      }),
      makeCase("case-missing"),
    ]);
    const dataset = loadDataset(join(datasetRoot, "dataset.json"));
    const plan = createExecutionPlan(dataset.cases);
    const runId = "run-pack-warnings";
    const resultsDir = join(root, "results");
    const packsDir = join(root, "packs");
    const runDir = ensureRunDirectory(resultsDir, runId);
    snapshotRunInputs({ runDir, dataset, plan, runId });

    // Simulate missing fixture snapshot and images that are absent or outside the run dir.
    rmSync(join(runDir, "inputs", "fixtures", "case-outside"), {
      recursive: true,
      force: true,
    });
    writeFileSync(join(resultsDir, "outside.png"), makePng(1024, 576));
    const outsideResult = makeCaseResult(runId, "case-outside");
    outsideResult.image = {
      ...outsideResult.image!,
      localPath: "../outside.png",
    };
    const missingResult = makeCaseResult(runId, "case-missing");
    missingResult.image = {
      ...missingResult.image!,
      localPath: "images/missing.png",
    };
    const results = [outsideResult, missingResult];

    const metadata = makeMetadata({
      runId,
      datasetName: dataset.manifest.name,
      datasetTitle: dataset.manifest.title ?? null,
      caseCount: 2,
      selectedCaseIds: ["case-outside", "case-missing"],
      executedCaseIds: ["case-outside", "case-missing"],
    });
    writeRunMetadata(resultsDir, metadata);
    for (const result of results) writeCaseResult(resultsDir, result);
    saveRunSummary({
      resultsDir,
      metadata,
      results,
      reviews: null,
      generatedAt: "2026-01-02T03:05:00.000Z",
    });

    const pack = buildProofPack({
      resultsDir,
      packsDir,
      now: () => Date.parse("2026-01-03T00:00:00.000Z"),
    });

    expect(pack.manifest.files.reviews).toBeNull();
    expect(existsSync(join(pack.packDir, "reviews.json"))).toBe(false);
    expect(pack.manifest.warnings).toEqual([
      'Generated image path for case "case-outside" points outside the run directory: ../outside.png',
      'Reference fixture for case "case-outside" was not found in the run input snapshot (fixtures/ref.png)',
      `Generated image for case "case-missing" was not found at ${join(runDir, "images", "missing.png")}`,
    ]);
    expect(pack.manifest.cases[0]?.files).toMatchObject({
      image: null,
      reference: null,
    });
    expect(pack.manifest.cases[1]?.files).toMatchObject({
      image: null,
      reference: null,
    });
    expect(existsSync(join(pack.packDir, "outside.png"))).toBe(false);
    const readme = readFileSync(join(pack.packDir, "README.md"), "utf8");
    expect(readme).toContain("## Pack warnings");
    expect(readme).toContain("points outside the run directory");
    const zipPaths = parseZip(readFileSync(pack.zipPath)).map((entry) => entry.path);
    expect(
      zipPaths.some(
        (path) => path === "outside.png" || path.endsWith("/outside.png"),
      ),
    ).toBe(false);
    expect(zipPaths.some((path) => path.includes("reviews.json"))).toBe(false);
  });

  it("fails clearly when a run or its input snapshots are missing", () => {
    const resultsDir = tempDir("eval-pack-missing-");
    const packsDir = join(resultsDir, "packs");
    expect(() => buildProofPack({ resultsDir, packsDir })).toThrow(RunStoreError);
    expect(() => buildProofPack({ resultsDir, packsDir })).toThrow(
      /No stored eval runs found/,
    );

    const runId = "run-no-inputs";
    ensureRunDirectory(resultsDir, runId);
    const metadata = makeMetadata({
      runId,
      datasetName: "test-dataset",
      datasetTitle: "Test Dataset",
      caseCount: 1,
      selectedCaseIds: ["case-a"],
      executedCaseIds: ["case-a"],
    });
    writeRunMetadata(resultsDir, metadata);
    writeCaseResult(resultsDir, makeCaseResult(runId, "case-a"));
    const summary: RunSummary = saveRunSummary({
      resultsDir,
      metadata,
      results: [makeCaseResult(runId, "case-a")],
      reviews: null,
      generatedAt: "2026-01-02T03:05:00.000Z",
    });
    expect(summary.automated.total).toBe(1);
    writeJsonFile(join(resultsDir, runId, "summary.json"), summary);

    expect(() => buildProofPack({ resultsDir, packsDir, runId })).toThrow(
      RunStoreError,
    );
    expect(() => buildProofPack({ resultsDir, packsDir, runId })).toThrow(
      /Missing input snapshot for case "case-a"/,
    );
  });
});
