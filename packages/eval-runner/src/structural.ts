import type { EvalCaseResult } from "./types.js";

export function inferStructuralPassed(result: EvalCaseResult): boolean {
  if (typeof result.structuralPassed === "boolean") {
    return result.structuralPassed;
  }
  if (result.validation.length > 0) {
    return result.error === null && result.validation.every((check) => check.pass);
  }
  // Legacy results before structuralPassed existed.
  return result.passed;
}

export function applyOverallPass(
  result: EvalCaseResult,
  judgePipelineEnabled: boolean,
): void {
  const structural = inferStructuralPassed(result);
  result.structuralPassed = structural;

  if (!judgePipelineEnabled) {
    result.passed = structural;
    return;
  }

  const judge = result.judge;
  if (!judge || judge.status === "skipped") {
    result.passed = structural;
    return;
  }
  if (judge.status === "not_run") {
    result.passed = structural;
    return;
  }

  result.passed = structural && judge.passed;
  if (!structural) {
    return;
  }
  if (!judge.passed && judge.failureReasons.length > 0) {
    const existing = new Set(result.failureReasons);
    for (const reason of judge.failureReasons) {
      if (!existing.has(reason)) {
        result.failureReasons.push(reason);
        existing.add(reason);
      }
    }
  }
}