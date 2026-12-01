import { describe, expect, test } from "bun:test";
import { getSignal } from "./ema-rsi.js";
import type { Candle } from "../exchange/coindcx.js";

function candle(time: number, close: number): Candle {
  return { time, open: close, high: close, low: close, close, volume: 1 };
}

describe("getSignal", () => {
  test("does not use an unfinished hourly candle", () => {
    const candles15m = Array.from({ length: 80 }, (_, index) => candle(index * 15 * 60_000, 100));
    const candles1h = Array.from({ length: 40 }, (_, index) => candle(index * 60 * 60_000, 100));
    const unfinished = candle(40 * 60 * 60_000, 100_000);
    expect(getSignal(candles15m, [...candles1h, unfinished], candles15m.length - 1, false)).toBe("HOLD");
  });
});
