import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { JUDGE_RUBRIC_VERSION } from "./judge-rubric.js";

export interface PromptFingerprint {
  schemaVersion: 1;
  generationBaseSha256: string;
  preferenceCatalogVersion: number;
  judgeRubricVersion: number;
  combinedSha256: string;
}

const GENERATION_BASE_REL = join(
  "apps",
  "generation-worker",
  "src",
  "prompts",
  "generation-base.ts",
);

const PREFERENCE_CATALOG_REL = join(
  "apps",
  "generation-worker",
  "src",
  "prompts",
  "preference-catalog.ts",
);

function readRepoFile(repoRoot: string, relativePath: string): string {
  const absolute = join(repoRoot, relativePath);
  if (!existsSync(absolute)) {
    throw new Error(`Prompt fingerprint source not found: ${absolute}`);
  }
  return readFileSync(absolute, "utf8");
}

export function readPreferenceCatalogVersion(repoRoot: string): number {
  const source = readRepoFile(repoRoot, PREFERENCE_CATALOG_REL);
  const match = /export const PREFERENCE_CATALOG_VERSION\s*=\s*(\d+)/.exec(source);
  if (!match) {
    throw new Error(
      `Could not parse PREFERENCE_CATALOG_VERSION from ${PREFERENCE_CATALOG_REL}`,
    );
  }
  return Number(match[1]);
}

export function computePromptFingerprint(repoRoot: string): PromptFingerprint {
  const generationBase = readRepoFile(repoRoot, GENERATION_BASE_REL);
  const generationBaseSha256 = createHash("sha256")
    .update(generationBase)
    .digest("hex");
  const preferenceCatalogVersion = readPreferenceCatalogVersion(repoRoot);
  const combinedSha256 = createHash("sha256")
    .update(generationBaseSha256)
    .update("\n")
    .update(String(preferenceCatalogVersion))
    .update("\n")
    .update(String(JUDGE_RUBRIC_VERSION))
  .digest("hex");

  return {
    schemaVersion: 1,
    generationBaseSha256,
    preferenceCatalogVersion,
    judgeRubricVersion: JUDGE_RUBRIC_VERSION,
    combinedSha256,
  };
}