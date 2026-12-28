import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { computePromptFingerprint } from "./prompt-fingerprint.js";

describe("computePromptFingerprint", () => {
  it("returns stable hashes for the monorepo prompt sources", () => {
    const repoRoot = resolve(import.meta.dirname, "..", "..", "..");
    const first = computePromptFingerprint(repoRoot);
    const second = computePromptFingerprint(repoRoot);
    expect(first).toEqual(second);
    expect(first.generationBaseSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(first.preferenceCatalogVersion).toBeGreaterThanOrEqual(1);
    expect(first.combinedSha256).toMatch(/^[a-f0-9]{64}$/);
  });
});