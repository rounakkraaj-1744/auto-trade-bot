import axios from "axios";
import { db } from "../persistence/db";

const BASE_URL = "https://api.coindcx.com";

export interface Candle {
    time: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
}

function normalizeCandle(value: unknown): Candle | null {
    if (!value || typeof value !== "object") 
        return null;

    const record = value as Record<string, unknown>;
    const candle = {
        time: Number(record.time),
        open: Number(record.open),
        high: Number(record.high),
        low: Number(record.low),
        close: Number(record.close),
        volume: Number(record.volume),
    };

    if (![candle.time, candle.open, candle.high, candle.low, candle.close, candle.volume].every(Number.isFinite)) 
        return null;

    if (candle.open <= 0 || candle.close <= 0 || candle.low <= 0 || candle.high < Math.max(candle.open, candle.close) || candle.low > Math.min(candle.open, candle.close) || candle.volume < 0) 
        return null;

    return candle;
}

export const MARKETS = {
    BTCINR: "I-BTC_INR",
    ETHINR: "I-ETH_INR",
} as const;

const insert = db.prepare(`
  INSERT INTO candles
  (symbol, timeframe, timestamp, open, high, low, close, volume)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(symbol, timeframe, timestamp) DO UPDATE SET
    open = excluded.open,
    high = excluded.high,
    low = excluded.low,
    close = excluded.close,
    volume = excluded.volume
`);

export async function downloadHistory( symbol: keyof typeof MARKETS, interval: "15m" | "1h", from: number, to: number, log = true) {
    const pair = MARKETS[symbol];
    const intervalMs = interval === "15m" ? 15 * 60_000 : 60 * 60_000;

    let cursor = from;
    let total = 0;

    while (cursor < to) {
        const pageEnd = Math.min(
            to,
            cursor + intervalMs * 999
        );

        const requestStartedAt = performance.now();
        let data: unknown;

        try {
            const response = await axios.get(
                `${BASE_URL}/market_data/candles`,
                {
                    params: {
                        pair,
                        interval,
                        startTime: cursor,
                        endTime: pageEnd,
                        limit: 1000,
                    },
                    timeout: 15000,
                }
            );
            data = response.data;
            console.info(`${symbol} ${interval}: API request completed in ` +`${(performance.now() - requestStartedAt).toFixed(1)} ms`);
        } catch (error) {
            console.error(`${symbol} ${interval}: API request failed after ` + `${(performance.now() - requestStartedAt).toFixed(1)} ms`);
            throw error;
        }

        if (!Array.isArray(data)) {
            throw new Error(`Invalid candle response for ${symbol}`);
        }

        const candles = data
            .map(normalizeCandle)
            .filter((c): c is Candle => c !== null && c.time >= from && c.time < to)
            .sort((a, b) => a.time - b.time);

        const transaction = db.transaction(() => {
            for (const c of candles) {
                insert.run(
                    symbol,
                    interval,
                    c.time,
                    c.open,
                    c.high,
                    c.low,
                    c.close,
                    c.volume
                );
            }
        });

        transaction();

        total += candles.length;

        if (log) {
            console.log(`${symbol} ${interval}: downloaded ${candles.length} candles`);
        }

        if (candles.length === 0) {
            if (cursor + intervalMs < to) {
                throw new Error(`CoinDCX returned no candles before requested range ended for ${symbol} ${interval}`);
            }
            break;
        }

        const lastCandle = candles.at(-1);

        if (!lastCandle) {
            break;
        }

        const nextCursor = lastCandle.time + intervalMs;

        if (nextCursor <= cursor) {
            throw new Error("Historical pagination did not advance");
        }

        cursor = nextCursor;

        await new Promise(resolve => setTimeout(resolve, 300));
    }

    return total;
}

export function loadCandles( symbol: string, interval: string ): Candle[] {
    return db.prepare(`
    SELECT
      timestamp AS time,
      open, high, low, close, volume
    FROM candles
    WHERE symbol = ? AND timeframe = ?
    ORDER BY timestamp ASC
  `).all(symbol, interval) as Candle[];
}