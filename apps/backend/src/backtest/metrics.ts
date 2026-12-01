import type { Trade } from "./types.js";

export function calculateMetrics( initialCapital: number, finalEquity: number, trades: Trade[], equityCurve: { time: number; equity: number }[]) {
  const wins = trades.filter(t => t.pnl > 0);
  const losses = trades.filter(t => t.pnl < 0);

  const grossProfit = wins.reduce(
    (sum, t) => sum + t.pnl, 0
  );

  const grossLoss = Math.abs(
    losses.reduce((sum, t) => sum + t.pnl, 0)
  );

  const returns = equityCurve.slice(1).map(
    (point, index) => {
      const previous = equityCurve[index]?.equity;

      return previous !== undefined && previous > 0 ? point.equity / previous - 1 : 0;
    }
  );

  const mean = returns.length ? returns.reduce((a, b) => a + b, 0) / returns.length : 0;
  const variance = returns.length > 1 ? returns.reduce( (sum, value) => sum + (value - mean) ** 2, 0) / (returns.length - 1) : 0;
  const stdDev = Math.sqrt(variance);
  const intervalsPerYear = equityCurve.length > 1 ? (365 * 24 * 60 * 60 * 1000) / ((equityCurve[equityCurve.length - 1]!.time - equityCurve[0]!.time) / (equityCurve.length - 1)) : 96 * 365;
  const annualizationFactor = Math.sqrt(Math.max(1, intervalsPerYear));
  const sharpeRatio = stdDev > 0 ? mean / stdDev * annualizationFactor : 0;
  const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? Infinity : 0;

  return {
    netProfit: finalEquity - initialCapital,
    returnPercent: (finalEquity / initialCapital - 1) * 100,
    totalTrades: trades.length,
    winningTrades: wins.length,
    losingTrades: losses.length,
    winRate: trades.length ? wins.length / trades.length * 100 : 0,
    profitFactor,
    sharpeRatio,
    averageWin: wins.length ? grossProfit / wins.length : 0,
    averageLoss: losses.length ? grossLoss / losses.length : 0,
  };
}