import type { Candle } from "../exchange/coindcx.js";
import { calculateIndicators } from "../indicators/technical.js";
import { config } from "../config/index.js";
import type { IndicatorConfig } from "../indicators/technical.js";

export type Signal = "BUY" | "SELL" | "HOLD";

export function getSignal(candles15m: Candle[], candles1h: Candle[], index: number, hasPosition: boolean, settings: IndicatorConfig & { rsiMin: number; rsiMax: number } = config): Signal {
    if (index < Math.max(settings.slowEMA + 1, settings.rsiPeriod + 1) || index >= candles15m.length)
        return "HOLD";

    const current = candles15m[index];
    if (!current) {
        return "HOLD";
    }

    const hourly = candles1h.filter(c => c.time + 60 * 60_000 <= current.time);

    if (hourly.length < settings.slowEMA + 1) 
        return "HOLD";

    const shortIndicators = calculateIndicators(
        candles15m.slice(0, index + 1), settings
    );

    const longIndicators = calculateIndicators(hourly, settings);
    const fast = shortIndicators.emaFast;
    const slow = shortIndicators.emaSlow;
    const rsi = shortIndicators.rsi.at(-1);

    if ( fast.length < 2 || slow.length < 2 || rsi === undefined)
        return "HOLD";

    const bullishCross = fast.at(-2)! <= slow.at(-2)! && fast.at(-1)! > slow.at(-1)!;
    const bearishCross = fast.at(-2)! >= slow.at(-2)! && fast.at(-1)! < slow.at(-1)!;
    const hourlyFast = longIndicators.emaFast;
    const hourlySlow = longIndicators.emaSlow;
    const hourlyBullish = hourlyFast.length > 0 && hourlySlow.length > 0 && hourlyFast.at(-1)! > hourlySlow.at(-1)!;

    if (hasPosition && bearishCross)
        return "SELL";

    if ( !hasPosition && bullishCross && hourlyBullish && rsi >= settings.rsiMin && rsi <= settings.rsiMax )
        return "BUY";

    return "HOLD";
}
