import { EMA, RSI } from "technicalindicators";
import type { Candle } from "../exchange/coindcx.js";

export interface Indicators {
  emaFast: number[];
  emaSlow: number[];
  rsi: number[];
}

export interface IndicatorConfig {
  fastEMA: number;
  slowEMA: number;
  rsiPeriod: number;
}

const defaultIndicatorConfig: IndicatorConfig = { fastEMA: 9, slowEMA: 21, rsiPeriod: 14 };

export function calculateIndicators(candles: Candle[], config: IndicatorConfig = defaultIndicatorConfig): Indicators {
  const closes = candles.map(c => c.close);

  return {
    emaFast: EMA.calculate({
      period: config.fastEMA,
      values: closes,
    }),
    emaSlow: EMA.calculate({
      period: config.slowEMA,
      values: closes,
    }),
    rsi: RSI.calculate({
      period: config.rsiPeriod,
      values: closes,
    }),
  };
}
