import dotenv from "dotenv"
dotenv.config({ quiet: true })

function number(name: string, fallback: number): number {
  const raw = process.env[name];

  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }

  const value = Number(raw);

  if (!Number.isFinite(value)) {
    throw new Error(`Invalid numeric environment variable ${name}: ${raw}`);
  }

  return value;
}

function inferQuoteCurrency(): string {
  const pairs = (process.env.TRADING_PAIRS ?? "BTCUSDT").split(",").map(pair => pair.trim().toUpperCase());
  const quoteSuffixes = ["USDT", "INR", "BTC", "ETH"];
  for (const pair of pairs) {
    const quote = quoteSuffixes.find(suffix => pair.endsWith(suffix));
    if (quote) return quote;
  }
  return "USDT";
}

const quoteCurrency = process.env.QUOTE_CURRENCY ?? inferQuoteCurrency();

export const config = {
  capital: number("INITIAL_CAPITAL", 1000),

  pairs: (process.env.TRADING_PAIRS ?? "BTCUSDT,ETHUSDT,SOLUSDT,XRPUSDT,BNBUSDT,AVAXUSDT,LINKUSDT").split(",").map(x => x.trim()),

  quote: quoteCurrency,
  currencySymbol: process.env.CURRENCY_SYMBOL ?? (quoteCurrency === "INR" ? "₹" : "$"),
  fastSMA: number("FAST_SMA_WINDOW", 5),
  slowSMA: number("SLOW_SMA_WINDOW", 20),
  paperTradeAmount: number("PAPER_TRADE_AMOUNT", 100),
  refreshInterval: number("DASHBOARD_REFRESH_MS", 50),
  coindcxApiKey: process.env.COINDCX_API_KEY ?? "",
  coindcxApiSecret: process.env.COINDCX_API_KEY_SECRET ?? "",
  liveTrading: process.env.LIVE_TRADING === "true",

  fastEMA: number("FAST_EMA_PERIOD", 9),
  slowEMA: number("SLOW_EMA_PERIOD", 21),

  rsiPeriod: number("RSI_PERIOD", 14),
  rsiMin: number("RSI_MIN", 50),
  rsiMax: number("RSI_MAX", 68),

  riskPerTrade: number("RISK_PER_TRADE", 0.005),
  maxPositionPercent: number("MAX_POSITION_PERCENT", 0.30),
  maxConcurrentPositions: number("MAX_CONCURRENT_POSITIONS", 2),

  stopLossPercent: number("STOP_LOSS_PERCENT", 0.015),
  takeProfitPercent: number("TAKE_PROFIT_PERCENT", 0.03),

  dailyLossLimit: number("DAILY_LOSS_LIMIT", 100),

  paperTrading: process.env.PAPER_TRADING !== "false",

  feePercent: number("PAPER_FEE_PERCENT", 0.002),
  slippagePercent: number("PAPER_SLIPPAGE_PERCENT", 0.001),

  pollInterval: number("POLL_INTERVAL_MS", 60000),

  candleTimeframe: process.env.CANDLE_TIMEFRAME ?? "15m",
  trendTimeframe: process.env.TREND_TIMEFRAME ?? "1h",

  historicalDays: number("HISTORICAL_DATA_DAYS", 180),

  databasePath: process.env.DATABASE_PATH ?? "./data/trading.db",

  logLevel: process.env.LOG_LEVEL ?? "info",
};

export function validateConfig() {
  const positive = [
    ["INITIAL_CAPITAL", config.capital],
    ["FAST_EMA_PERIOD", config.fastEMA],
    ["SLOW_EMA_PERIOD", config.slowEMA],
    ["RSI_PERIOD", config.rsiPeriod],
    ["MAX_CONCURRENT_POSITIONS", config.maxConcurrentPositions],
    ["STOP_LOSS_PERCENT", config.stopLossPercent],
    ["TAKE_PROFIT_PERCENT", config.takeProfitPercent],
    ["DAILY_LOSS_LIMIT", config.dailyLossLimit],
    ["POLL_INTERVAL_MS", config.pollInterval],
  ] as const;

  for (const [name, value] of positive) {
    if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be greater than zero`);
  }

  if (!Number.isInteger(config.fastSMA) || !Number.isInteger(config.slowSMA) || config.fastSMA < 1 || config.slowSMA <= config.fastSMA) {
    throw new Error("FAST_SMA_WINDOW and SLOW_SMA_WINDOW must be integers with FAST_SMA_WINDOW < SLOW_SMA_WINDOW");
  }
  if (config.paperTradeAmount <= 0 || config.refreshInterval <= 0) {
    throw new Error("PAPER_TRADE_AMOUNT and DASHBOARD_REFRESH_MS must be greater than zero");
  }

  if (!Number.isInteger(config.fastEMA) || !Number.isInteger(config.slowEMA) || config.fastEMA >= config.slowEMA) {
    throw new Error("FAST_EMA_PERIOD and SLOW_EMA_PERIOD must be integers with FAST_EMA_PERIOD < SLOW_EMA_PERIOD");
  }

  if (!Number.isInteger(config.rsiPeriod)) 
    throw new Error("RSI_PERIOD must be an integer");

  if (!Number.isInteger(config.maxConcurrentPositions)) 
    throw new Error("MAX_CONCURRENT_POSITIONS must be an integer");

  if (!Number.isInteger(config.rsiPeriod)) throw new Error("RSI_PERIOD must be an integer");

  if (config.riskPerTrade <= 0 || config.riskPerTrade > 1) 
    throw new Error("RISK_PER_TRADE must be in (0, 1]");

  if (config.maxPositionPercent <= 0 || config.maxPositionPercent > 1) 
    throw new Error("MAX_POSITION_PERCENT must be in (0, 1]");

  if (config.feePercent < 0 || config.slippagePercent < 0 || config.slippagePercent >= 1) 
    throw new Error("Fees and slippage cannot be negative");

  if (!Number.isFinite(config.feePercent) || !Number.isFinite(config.slippagePercent)) 
    throw new Error("Fees and slippage must be finite");

  if (!Number.isInteger(config.historicalDays) || config.historicalDays < 1 || config.historicalDays > 365) 
    throw new Error("HISTORICAL_DATA_DAYS must be an integer between 1 and 365");

  if (config.rsiMin < 0 || config.rsiMax > 100 || config.rsiMin > config.rsiMax) 
    throw new Error("RSI_MIN and RSI_MAX must satisfy 0 <= min <= max <= 100");

  if (!config.pairs.length || config.pairs.some(pair => !pair)) 
    throw new Error("TRADING_PAIRS cannot be empty");

  const allowedPairs = new Set(["BTCINR", "ETHINR", "BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT", "BNBUSDT", "AVAXUSDT", "LINKUSDT"]);
  if (config.pairs.some(pair => !allowedPairs.has(pair.toUpperCase()))) throw new Error("TRADING_PAIRS contains unsupported symbols");

  if (config.candleTimeframe !== "15m" || config.trendTimeframe !== "1h") {
    throw new Error("This strategy currently requires CANDLE_TIMEFRAME=15m and TREND_TIMEFRAME=1h");
  }
}
