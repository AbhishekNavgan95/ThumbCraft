import type { LatencyStats } from "./types.js";

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  if (sorted.length === 1) return round1(sorted[0]!);
  const rank = (p / 100) * (sorted.length - 1);
  const lower = Math.floor(rank);
  const upper = Math.ceil(rank);
  const lowerValue = sorted[lower]!;
  const upperValue = sorted[upper]!;
  const interpolated =
    lower === upper
      ? lowerValue
      : lowerValue + (upperValue - lowerValue) * (rank - lower);
  return round1(interpolated);
}

export function computeLatencyStats(
  values: Array<number | null | undefined>,
): LatencyStats {
  const finite = values.filter(
    (value): value is number =>
      typeof value === "number" && Number.isFinite(value),
  );
  if (finite.length === 0) {
    return {
      count: 0,
      minMs: null,
      maxMs: null,
      avgMs: null,
      p50Ms: null,
      p90Ms: null,
      p95Ms: null,
    };
  }
  const sorted = [...finite].sort((a, b) => a - b);
  const sum = sorted.reduce((total, value) => total + value, 0);
  return {
    count: sorted.length,
    minMs: round1(sorted[0]!),
    maxMs: round1(sorted[sorted.length - 1]!),
    avgMs: round1(sum / sorted.length),
    p50Ms: percentile(sorted, 50),
    p90Ms: percentile(sorted, 90),
    p95Ms: percentile(sorted, 95),
  };
}
