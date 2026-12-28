import { describe, expect, it } from "vitest";
import { computeLatencyStats } from "./stats.js";

describe("computeLatencyStats", () => {
  it("returns null stats for empty or non-finite input", () => {
    expect(computeLatencyStats([])).toEqual({
      count: 0,
      minMs: null,
      maxMs: null,
      avgMs: null,
      p50Ms: null,
      p90Ms: null,
      p95Ms: null,
    });
    expect(computeLatencyStats([null, undefined, Number.NaN, Infinity])).toEqual(
      computeLatencyStats([]),
    );
  });

  it("computes min, max, average and percentiles for one value", () => {
    expect(computeLatencyStats([123.456])).toEqual({
      count: 1,
      minMs: 123.5,
      maxMs: 123.5,
      avgMs: 123.5,
      p50Ms: 123.5,
      p90Ms: 123.5,
      p95Ms: 123.5,
    });
  });

  it("interpolates percentiles on sorted values", () => {
    const stats = computeLatencyStats([50, null, 10, 40, 20, 30]);
    expect(stats.count).toBe(5);
    expect(stats.minMs).toBe(10);
    expect(stats.maxMs).toBe(50);
    expect(stats.avgMs).toBe(30);
    expect(stats.p50Ms).toBe(30);
    // rank = 0.9 * 4 = 3.6 -> 40 + (50-40)*0.6
    expect(stats.p90Ms).toBe(46);
    // rank = 0.95 * 4 = 3.8 -> 40 + (50-40)*0.8
    expect(stats.p95Ms).toBe(48);
  });

  it("does not mutate the provided array and rounds to one decimal", () => {
    const input = [1.11, 2.22, 3.33];
    const copy = [...input];
    const stats = computeLatencyStats(input);
    expect(input).toEqual(copy);
    expect(stats.minMs).toBe(1.1);
    expect(stats.avgMs).toBe(2.2);
    expect(stats.maxMs).toBe(3.3);
  });
});
