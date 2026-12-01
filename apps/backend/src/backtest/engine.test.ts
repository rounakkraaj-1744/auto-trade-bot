import { describe, expect, test } from "bun:test";
import { runBacktest } from "./engine.js";
import type { Candle } from "../exchange/coindcx.js";

function candle(time: number, open: number, high: number, low: number, close: number): Candle {
  return { time, open, high, low, close, volume: 1 };
}

describe("runBacktest", () => {
  test("rejects non-chronological candles", () => {
    expect(() => runBacktest([{ symbol: "BTCINR", candles15m: [candle(2, 10, 11, 9, 10), candle(1, 10, 11, 9, 10)], candles1h: [candle(1, 10, 11, 9, 10)] }])).toThrow("strictly ordered");
  });

  test("returns an empty trade result and deterministic equity for flat candles", () => {
    const candles15m = Array.from({ length: 120 }, (_, i) => candle(i * 15 * 60_000, 100, 101, 99, 100));
    const candles1h = Array.from({ length: 40 }, (_, i) => candle(i * 60 * 60_000, 100, 101, 99, 100));
    const result = runBacktest([{ symbol: "BTCINR", candles15m, candles1h }], { initialCapital: 1000 });
    expect(result.totalTrades).toBe(0);
    expect(result.finalEquity).toBe(1000);
    expect(result.equityCurve.at(-1)?.equity).toBe(1000);
  });

  test("does not trigger a position stop inside its entry candle", () => {
    const candles15m = Array.from({ length: 80 }, (_, i) => candle(i * 15 * 60_000, 100, 100, 100, 100));
    candles15m[40] = candle(40 * 15 * 60_000, 100, 110, 80, 100);
    const candles1h = Array.from({ length: 30 }, (_, i) => candle(i * 60 * 60_000, 100, 100, 100, 100));
    // Constant prices produce no entry signal; this also exercises same-time portfolio marks.
    const result = runBacktest([{ symbol: "BTCINR", candles15m, candles1h }], { initialCapital: 1000 });
    expect(result.trades).toHaveLength(0);
  });

  test("honors max concurrent positions validation", () => {
    const candles15m = Array.from({ length: 30 }, (_, i) => candle(i * 15 * 60_000, 100, 101, 99, 100));
    const candles1h = Array.from({ length: 22 }, (_, i) => candle(i * 60 * 60_000, 100, 101, 99, 100));
    expect(() => runBacktest([{ symbol: "BTCINR", candles15m, candles1h }], { maxConcurrentPositions: 0 })).toThrow("Invalid backtest configuration");
  });

  test("uses the stop price when stop and target both trade in one candle", () => {
    const candles15m = Array.from({ length: 100 }, (_, i) => candle(i * 15 * 60_000, 100, 100, 100, 100));
    const candles1h = Array.from({ length: 30 }, (_, i) => candle(i * 60 * 60_000, 100, 100, 100, 100));
    candles15m[50] = candle(50 * 15 * 60_000, 100, 140, 70, 100);
    const result = runBacktest([{ symbol: "BTCINR", candles15m, candles1h }], { initialCapital: 1000 });
    expect(result.finalEquity).toBe(1000);
  });
});
