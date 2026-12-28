import {
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  EvalDatasetError,
  parseDatasetManifest,
  parseEvalCase,
} from "./schema.js";
import type { EvalCase, LoadedDataset } from "./types.js";

function isInside(root: string, candidate: string, allowEqual: boolean): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  if (rel === "") return allowEqual;
  return !rel.startsWith("..") && !isAbsolute(rel);
}

export function resolveReferenceFixturePath(
  dataset: Pick<LoadedDataset, "rootDir">,
  evalCase: Pick<EvalCase, "id" | "referenceImage">,
): string | null {
  if (!evalCase.referenceImage) return null;

  const absolute = resolve(dataset.rootDir, evalCase.referenceImage);
  if (!isInside(dataset.rootDir, absolute, false)) {
    throw new EvalDatasetError(
      `Case "${evalCase.id}" referenceImage must stay inside the dataset directory: ${evalCase.referenceImage}`,
    );
  }
  if (!existsSync(absolute) || !statSync(absolute).isFile()) {
    throw new EvalDatasetError(
      `Case "${evalCase.id}" referenceImage not found: ${absolute}`,
    );
  }
  return absolute;
}

export function loadDataset(datasetPath: string): LoadedDataset {
  const manifestPath = resolve(datasetPath);
  if (!existsSync(manifestPath) || !statSync(manifestPath).isFile()) {
    throw new EvalDatasetError(`Dataset manifest not found: ${manifestPath}`);
  }

  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new EvalDatasetError(
      `Could not parse dataset manifest ${manifestPath}: ${detail}`,
    );
  }

  const manifest = parseDatasetManifest(rawManifest, manifestPath);
  const rootDir = dirname(manifestPath);
  const casesDir = resolve(rootDir, manifest.casesDir);

  if (!isInside(rootDir, casesDir, true)) {
    throw new EvalDatasetError(
      `Dataset casesDir must stay inside the dataset directory: ${manifest.casesDir}`,
    );
  }
  if (!existsSync(casesDir) || !statSync(casesDir).isDirectory()) {
    throw new EvalDatasetError(`Dataset cases directory not found: ${casesDir}`);
  }

  const caseFileNames = readdirSync(casesDir)
    .filter((name) => name.endsWith(".json"))
    .sort();

  if (caseFileNames.length === 0) {
    throw new EvalDatasetError(`No case JSON files found in ${casesDir}`);
  }

  const cases: EvalCase[] = [];
  const caseFiles = new Map<string, string>();
  for (const fileName of caseFileNames) {
    const filePath = join(casesDir, fileName);
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(filePath, "utf8"));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new EvalDatasetError(
        `Could not parse eval case ${filePath}: ${detail}`,
      );
    }

    const parsed = parseEvalCase(raw, filePath);
    if (caseFiles.has(parsed.id)) {
      throw new EvalDatasetError(
        `Duplicate eval case id "${parsed.id}" in ${fileName} (already defined in ${caseFiles.get(parsed.id)})`,
      );
    }
    resolveReferenceFixturePath({ rootDir }, parsed);
    cases.push(parsed);
    caseFiles.set(parsed.id, filePath);
  }

  const dataset: LoadedDataset = {
    manifest,
    manifestPath,
    rootDir,
    cases,
    caseFiles,
  };

  // Validate dependency links and cycles up-front for the whole dataset.
  createExecutionPlan(dataset.cases);
  return dataset;
}

export interface ExecutionPlan {
  ordered: EvalCase[];
  targetedIds: Set<string>;
  ancestorsByCase: Map<string, string[]>;
  childrenByCase: Map<string, string[]>;
}

function indexCases(cases: EvalCase[]): Map<string, EvalCase> {
  const byId = new Map<string, EvalCase>();
  for (const evalCase of cases) {
    if (byId.has(evalCase.id)) {
      throw new EvalDatasetError(`Duplicate eval case id "${evalCase.id}"`);
    }
    byId.set(evalCase.id, evalCase);
  }
  for (const evalCase of cases) {
    if (evalCase.continueFrom !== undefined) {
      if (evalCase.continueFrom === evalCase.id) {
        throw new EvalDatasetError(
          `Case "${evalCase.id}" cannot continue from itself`,
        );
      }
      if (!byId.has(evalCase.continueFrom)) {
        throw new EvalDatasetError(
          `Case "${evalCase.id}" continues from unknown case "${evalCase.continueFrom}"`,
        );
      }
    }
  }
  return byId;
}

function assertAcyclic(byId: Map<string, EvalCase>): void {
  const state = new Map<string, "visiting" | "done">();
  const visit = (id: string, trail: string[]) => {
    const current = state.get(id);
    if (current === "done") return;
    if (current === "visiting") {
      const cycleStart = trail.indexOf(id);
      const cycle = [...trail.slice(Math.max(0, cycleStart)), id].join(" -> ");
      throw new EvalDatasetError(`Cycle detected in continueFrom: ${cycle}`);
    }
    state.set(id, "visiting");
    const parent = byId.get(id)?.continueFrom;
    if (parent) visit(parent, [...trail, id]);
    state.set(id, "done");
  };

  for (const id of byId.keys()) {
    visit(id, []);
  }
}

export function createExecutionPlan(
  cases: EvalCase[],
  selectedCaseIds?: string[],
): ExecutionPlan {
  const byId = indexCases(cases);
  assertAcyclic(byId);

  const selected = selectedCaseIds ? [...new Set(selectedCaseIds)] : [...byId.keys()];
  const unknown = selected.filter((id) => !byId.has(id));
  if (unknown.length > 0) {
    throw new EvalDatasetError(`Unknown case id(s): ${unknown.join(", ")}`);
  }

  const closure = new Set<string>();
  const ancestorsByCase = new Map<string, string[]>();
  for (const id of selected) {
    const ancestors: string[] = [];
    let cursor = byId.get(id)?.continueFrom;
    while (cursor) {
      ancestors.unshift(cursor);
      closure.add(cursor);
      cursor = byId.get(cursor)?.continueFrom;
    }
    ancestorsByCase.set(id, ancestors);
    closure.add(id);
  }

  // Newly discovered ancestor cases also need an entry in ancestorsByCase.
  for (const id of closure) {
    if (ancestorsByCase.has(id)) continue;
    const ancestors: string[] = [];
    let cursor = byId.get(id)?.continueFrom;
    while (cursor) {
      ancestors.unshift(cursor);
      cursor = byId.get(cursor)?.continueFrom;
    }
    ancestorsByCase.set(id, ancestors);
  }

  const nodes = cases.filter((evalCase) => closure.has(evalCase.id));
  const orderIndex = new Map(nodes.map((evalCase, index) => [evalCase.id, index]));
  const indegree = new Map<string, number>();
  const childrenByCase = new Map<string, string[]>();

  for (const evalCase of nodes) {
    indegree.set(evalCase.id, 0);
    childrenByCase.set(evalCase.id, []);
  }
  for (const evalCase of nodes) {
    if (evalCase.continueFrom && closure.has(evalCase.continueFrom)) {
      indegree.set(evalCase.id, (indegree.get(evalCase.id) ?? 0) + 1);
      childrenByCase.get(evalCase.continueFrom)?.push(evalCase.id);
    }
  }

  const ordered: EvalCase[] = [];
  const remaining = new Set(nodes.map((evalCase) => evalCase.id));
  while (remaining.size > 0) {
    const ready = [...remaining]
      .filter((id) => (indegree.get(id) ?? 0) === 0)
      .sort((a, b) => (orderIndex.get(a) ?? 0) - (orderIndex.get(b) ?? 0));
    if (ready.length === 0) {
      throw new EvalDatasetError("Cycle detected while ordering eval cases");
    }
    const nextId = ready[0]!;
    remaining.delete(nextId);
    ordered.push(byId.get(nextId)!);
    for (const childId of childrenByCase.get(nextId) ?? []) {
      indegree.set(childId, (indegree.get(childId) ?? 1) - 1);
    }
  }

  return {
    ordered,
    targetedIds: new Set(selected),
    ancestorsByCase,
    childrenByCase,
  };
}
