import { describe, expect, test } from "bun:test";
import { calculateMetrics } from "./metrics.js";

describe("calculateMetrics", () => {
  test("returns finite neutral metrics for a flat equity curve", () => {
    const metrics = calculateMetrics(1000, 1000, [], [{ time: 0, equity: 1000 }, { time: 900_000, equity: 1000 }]);
    expect(metrics.netProfit).toBe(0);
    expect(metrics.returnPercent).toBe(0);
    expect(metrics.sharpeRatio).toBe(0);
    expect(metrics.winRate).toBe(0);
  });
});
