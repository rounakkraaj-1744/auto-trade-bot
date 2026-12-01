import io from "socket.io-client";
import axios from "axios";
import { config } from "../config/index.js";
import { db } from "../persistence/db.js";
import { connectPrivateAccount } from "../exchange/private-socket.js";
import { createSpotOrder, exchangeMarketSymbol, getBalances } from "../exchange/account.js";

const SOCKET_URL = "wss://stream-spot.coindcx.com";
const PRICES_CHANNEL = "currentPrices@spot@1s";
const PRICES_EVENT = "currentPrices@spot#update";
const HISTORY_LIMIT = 10;

type Signal = "BUY" | "SELL" | "HOLD" | "WAITING DATA";
type Direction = "NEW" | "UP" | "DOWN" | "SAME";
interface Position { entryPrice: number; quantity: number; investedAmount: number; openedAt: string }
interface Trade { coin: string; entryPrice: number; exitPrice: number; quantity: number; investedAmount: number; saleProceeds: number; realizedPnL: number; openedAt: string; closedAt: string }

export interface DashboardSnapshot {
  mode: "PAPER" | "LIVE";
  quote: string;
  currencySymbol: string;
  strategy: string;
  marketStatus: string;
  accountStatus: string;
  privateSocketStatus: string;
  marketError: string;
  accountError: string;
  initialBalance: number;
  availableBalance: number;
  invested: number;
  marketValue: number;
  portfolioValue: number;
  realizedPnL: number;
  unrealizedPnL: number;
  openPositions: number;
  totalTrades: number;
  wins: number;
  losses: number;
  breakeven: number;
  winRate: number;
  grossProfit: number;
  grossLoss: number;
  averageWin: number;
  averageLoss: number;
  bestTrade: number;
  worstTrade: number;
  markets: Array<{ symbol: string; price?: number; direction: Direction; fastSma?: number; slowSma?: number; signal: Signal; orderStatus: string; updatedAt: string }>;
  positions: Array<{ symbol: string; quantity: number; entryPrice: number; currentPrice: number; invested: number; marketValue: number; pnl: number; pnlPercent: number; openedAt: string }>;
  trades: Trade[];
  balances: Array<{ currency: string; balance: number; locked_balance: number }>;
  equity: number[];
  events: Array<{ time: string; level: "INFO" | "WARN" | "ERROR" | "TRADE"; message: string }>;
}

const snapshotListeners = new Set<(snapshot: DashboardSnapshot) => void>();
const events: DashboardSnapshot["events"] = [];
function addEvent(level: DashboardSnapshot["events"][number]["level"], message: string) {
  events.unshift({ time: new Date().toLocaleTimeString("en-GB", { hour12: false }), level, message });
  events.splice(30);
}

const coins = [...new Set(config.pairs.map(pair => pair.trim().toUpperCase()).filter(Boolean))];
const prices = new Map<string, number>();
const directions = new Map<string, Direction>();
const updatedAt = new Map<string, string>();
const priceHistory = new Map<string, number[]>();
const fastSma = new Map<string, number>();
const slowSma = new Map<string, number>();
const signals = new Map<string, Signal>();
const lastTriggeredSignal = new Map<string, Signal>();
const executionStatus = new Map<string, string>();
const pendingOrders = new Set<string>();
const positions = new Map<string, Position>();
const trades: Trade[] = [];
const livePositions = new Map<string, Position>();
const liveTrades: Trade[] = [];
const livePending = new Map<string, { side: "buy" | "sell"; quantity: number; appliedQuantity: number; price: number; submittedAt: string; orderId?: string; clientOrderId: string }>();
let balance = config.capital;
let realizedPnL = 0;
let connectionStatus = "CONNECTING";
let accountConnectionStatus = "DISABLED";
let privateSocketStatus = "NOT CONNECTED";
let accountError = "";
let marketError = "";
let lastPriceReceivedAt = 0;
let accountBalances: Array<{ currency: string; balance: number; locked_balance: number }> = [];
let socket: SocketIOClient.Socket | undefined;
let privateSocket: SocketIOClient.Socket | undefined;
let shuttingDown = false;
let tickerPollInFlight = false;

function restoreAccount() {
  const saved = db.prepare("SELECT balance, realized_pnl FROM sma_paper_state WHERE id=1").get() as { balance: number; realized_pnl: number } | null;
  balance = saved?.balance ?? config.capital;
  realizedPnL = saved?.realized_pnl ?? 0;

  const rows = db.prepare("SELECT coin, entry_price AS entryPrice, quantity, invested_amount AS investedAmount, opened_at AS openedAt FROM sma_paper_positions").all() as Array<Position & { coin: string }>;

  for (const row of rows)
    positions.set(row.coin, {
      entryPrice: row.entryPrice,
      quantity: row.quantity,
      investedAmount: row.investedAmount,
      openedAt: row.openedAt
    });

  trades.push(...(db.prepare("SELECT coin, entry_price AS entryPrice, exit_price AS exitPrice, quantity, invested_amount AS investedAmount, sale_proceeds AS saleProceeds, realized_pnl AS realizedPnL, opened_at AS openedAt, closed_at AS closedAt FROM sma_paper_trades ORDER BY id").all() as Trade[]));

  for (const trade of trades)
    executionStatus.set(trade.coin, "SELL EXECUTED");

  for (const coin of positions.keys())
    executionStatus.set(coin, "POSITION RESTORED");

  if (!saved)
    persistAccount();

  accountBalances = db.prepare("SELECT currency, balance, locked_balance FROM coindcx_balances ORDER BY currency").all() as typeof accountBalances;
  accountConnectionStatus = "BALANCE API OK";
  accountError = "";

  const liveRows = db.prepare("SELECT coin, entry_price AS entryPrice, quantity, invested_amount AS investedAmount, opened_at AS openedAt FROM coindcx_live_positions").all() as Array<Position & { coin: string }>;

  for (const row of liveRows)
    livePositions.set(row.coin, {
      entryPrice: row.entryPrice,
      quantity: row.quantity,
      investedAmount: row.investedAmount,
      openedAt: row.openedAt
    });

  liveTrades.push(...(db.prepare("SELECT coin, entry_price AS entryPrice, exit_price AS exitPrice, quantity, invested_amount AS investedAmount, sale_proceeds AS saleProceeds, realized_pnl AS realizedPnL, opened_at AS openedAt, closed_at AS closedAt FROM coindcx_live_trades ORDER BY id").all() as Trade[]));
  addEvent("INFO", `Restored ${trades.length} trades and ${positions.size} positions from SQLite`);
}

function saveBalances(data: unknown) {
  if (!Array.isArray(data))
    return;

  const rows = data.map(item => item && typeof item === "object" ? item as Record<string, unknown> : null).filter((item): item is Record<string, unknown> => item !== null).map(item => ({ currency: String(item.currency_short_name ?? item.currency ?? "").toUpperCase(), balance: Number(item.balance), locked: Number(item.locked_balance ?? 0) })).filter(item => item.currency && Number.isFinite(item.balance) && Number.isFinite(item.locked));

  if (rows.length) {
    const transaction = db.transaction(() => {
      const upsert = db.prepare("INSERT INTO coindcx_balances (currency,balance,locked_balance,updated_at) VALUES (?,?,?,?) ON CONFLICT(currency) DO UPDATE SET balance=excluded.balance,locked_balance=excluded.locked_balance,updated_at=excluded.updated_at");
      for (const row of rows)
        upsert.run(row.currency, row.balance, row.locked, Date.now());
    });

    transaction();
  }

  accountBalances = db.prepare("SELECT currency, balance, locked_balance FROM coindcx_balances ORDER BY currency").all() as typeof accountBalances;

  if (rows.length)
    addEvent("INFO", `Exchange balances refreshed · ${rows.length} currencies`);
}

function saveAccountEvent(kind: "order" | "trade", data: unknown) {
  const events = Array.isArray(data) ? data : [data];

  const transaction = db.transaction(() => {
    for (const item of events) {
      if (!item || typeof item !== "object")
        continue;

      const event = item as Record<string, unknown>;
      const payload = JSON.stringify(event);
      const key = String(event.id ?? event.t ?? event.client_order_id ?? `${Date.now()}-${Math.random()}`);

      if (kind === "order") {
        db.prepare("INSERT OR IGNORE INTO coindcx_order_events (event_key,order_id,market,side,status,payload_json,received_at) VALUES (?,?,?,?,?,?,?)").run(key, String(event.id ?? ""), String(event.market ?? ""), String(event.side ?? ""), String(event.status ?? ""), payload, Date.now());
      }
      else {
        db.prepare("INSERT OR IGNORE INTO coindcx_trade_events (event_key,order_id,market,price,quantity,payload_json,received_at) VALUES (?,?,?,?,?,?,?)").run(key, String(event.o ?? event.order_id ?? ""), String(event.s ?? event.market ?? ""), Number(event.p ?? event.price) || null, Number(event.q ?? event.quantity) || null, payload, Date.now());
      }
    }
  });

  transaction();

  if (kind === "order")
    reconcileLiveOrders(events);
}

function reconcileLiveOrders(events: unknown[]) {
  for (const value of events) {
    if (!value || typeof value !== "object")
      continue;

    const event = value as Record<string, unknown>;
    const market = exchangeMarketSymbol(String(event.market ?? ""));
    const coin = coins.find(symbol => exchangeMarketSymbol(symbol) === market);
    const status = String(event.status ?? "").toLowerCase();
    const pending = coin ? livePending.get(coin) : undefined;

    if (!coin || !pending || !["filled", "partially_filled", "rejected", "cancelled"].includes(status))
      continue;

    const updateOrderId = String(event.id ?? "");
    const updateClientId = String(event.client_order_id ?? "");

    if ((pending.orderId && updateOrderId && pending.orderId !== updateOrderId) || (updateClientId && pending.clientOrderId !== updateClientId))
      continue;

    const remaining = Number(event.remaining_quantity ?? pending.quantity);
    const cumulativeFilled = Math.max(0, pending.quantity - (Number.isFinite(remaining) ? remaining : pending.quantity));
    const filled = Math.max(0, cumulativeFilled - pending.appliedQuantity);
    const fillPrice = Number(event.avg_price ?? event.price_per_unit ?? pending.price);
    const current = livePositions.get(coin);

    if (filled > 0 && Number.isFinite(fillPrice) && fillPrice > 0) {
      if (pending.side === "buy") {
        const oldQuantity = current?.quantity ?? 0;
        const quantity = oldQuantity + filled;
        const investedAmount = (current?.investedAmount ?? 0) + filled * fillPrice;
        const openedAt = current?.openedAt ?? pending.submittedAt;
        const position = { entryPrice: investedAmount / quantity, quantity, investedAmount, openedAt };
        const transaction = db.transaction(() => db.prepare("INSERT INTO coindcx_live_positions (coin,entry_price,quantity,invested_amount,opened_at) VALUES (?,?,?,?,?) ON CONFLICT(coin) DO UPDATE SET entry_price=excluded.entry_price,quantity=excluded.quantity,invested_amount=excluded.invested_amount").run(coin, position.entryPrice, quantity, investedAmount, openedAt));
        transaction(); livePositions.set(coin, position); addEvent("TRADE", `LIVE buy filled · ${coin}`);
      }
      else if (current) {
        const sold = Math.min(current.quantity, filled);
        const proceeds = sold * fillPrice;
        const pnl = proceeds - sold * current.entryPrice;

        if (sold >= current.quantity - 1e-12) {
          const closedAt = new Date(Number(event.updated_at ?? Date.now())).toISOString().replace("T", " ").slice(0, 19);
          const trade: Trade = { coin, entryPrice: current.entryPrice, exitPrice: fillPrice, quantity: sold, investedAmount: sold * current.entryPrice, saleProceeds: proceeds, realizedPnL: pnl, openedAt: current.openedAt, closedAt };
          const transaction = db.transaction(() => {
            db.prepare("INSERT INTO coindcx_live_trades (coin,entry_price,exit_price,quantity,invested_amount,sale_proceeds,realized_pnl,opened_at,closed_at) VALUES (?,?,?,?,?,?,?,?,?)").run(coin, trade.entryPrice, trade.exitPrice, trade.quantity, trade.investedAmount, trade.saleProceeds, trade.realizedPnL, trade.openedAt, trade.closedAt);
            db.prepare("DELETE FROM coindcx_live_positions WHERE coin=?").run(coin);
          });
          transaction(); liveTrades.push(trade); livePositions.delete(coin); addEvent("TRADE", `LIVE sell filled · ${coin} · P&L ${pnl.toFixed(2)} ${config.quote}`);
        }
        else {
          const quantity = current.quantity - sold;
          const investedAmount = quantity * current.entryPrice;
          const transaction = db.transaction(() => db.prepare("UPDATE coindcx_live_positions SET quantity=?,invested_amount=? WHERE coin=?").run(quantity, investedAmount, coin));
          transaction(); livePositions.set(coin, { ...current, quantity, investedAmount });
        }
      }
      pending.appliedQuantity = cumulativeFilled;
    }
    if (["filled", "rejected", "cancelled"].includes(status)) {
      livePending.delete(coin);
      executionStatus.set(coin, `LIVE ${pending.side.toUpperCase()} ${status.toUpperCase()}`);
    }
  }
}

function persistAccount() {
  const transaction = db.transaction(() => {
    db.prepare("INSERT INTO sma_paper_state (id,balance,realized_pnl) VALUES (1,?,?) ON CONFLICT(id) DO UPDATE SET balance=excluded.balance, realized_pnl=excluded.realized_pnl").run(balance, realizedPnL);
  });

  transaction();
}

function updateStrategy(coin: string, price: number) {
  const history = priceHistory.get(coin) ?? [];
  history.push(price);

  if (history.length > config.slowSMA)
    history.shift();

  priceHistory.set(coin, history);

  if (history.length < config.slowSMA) {
    signals.set(coin, "WAITING DATA");
    return;
  }

  const nextFast = history.slice(-config.fastSMA).reduce((sum, value) => sum + value, 0) / config.fastSMA;
  const nextSlow = history.reduce((sum, value) => sum + value, 0) / config.slowSMA;
  const previousFast = fastSma.get(coin); const previousSlow = slowSma.get(coin);

  fastSma.set(coin, nextFast); slowSma.set(coin, nextSlow);

  if (previousFast === undefined || previousSlow === undefined) {
    signals.set(coin, "HOLD");
    return;
  }

  if (previousFast <= previousSlow && nextFast > nextSlow)
    signals.set(coin, "BUY");

  else if (previousFast >= previousSlow && nextFast < nextSlow)
    signals.set(coin, "SELL");

  else if (!signals.has(coin))
    signals.set(coin, "HOLD");
}

function executeTrade(coin: string, signal: Signal, price: number, time: string) {
  if (signal !== "BUY" && signal !== "SELL")
    return;

  if (lastTriggeredSignal.get(coin) === signal)
    return;

  lastTriggeredSignal.set(coin, signal);
  if (pendingOrders.has(coin))
    return;

  if (config.liveTrading) {
    if (livePending.has(coin))
      return;

    if (pendingOrders.has(coin))
      return;

    pendingOrders.add(coin);

    void executeLiveTrade(coin, signal, price, time);

    return;
  }
  if (signal === "BUY") {
    if (positions.has(coin)) { if (!new Set(["BUY EXECUTED", "SELL EXECUTED"]).has(executionStatus.get(coin) ?? "")) executionStatus.set(coin, "POSITION ALREADY OPEN"); return; }
    if (balance < config.paperTradeAmount) { executionStatus.set(coin, "BUY BLOCKED: LOW BALANCE"); return; }
    const quantity = config.paperTradeAmount / price;
    if (!Number.isFinite(quantity) || quantity <= 0) { executionStatus.set(coin, "BUY BLOCKED: INVALID QUANTITY"); return; }
    const nextBalance = balance - config.paperTradeAmount;
    const transaction = db.transaction(() => {
      db.prepare("INSERT INTO sma_paper_state (id,balance,realized_pnl) VALUES (1,?,?) ON CONFLICT(id) DO UPDATE SET balance=excluded.balance, realized_pnl=excluded.realized_pnl").run(nextBalance, realizedPnL);
      db.prepare("INSERT INTO sma_paper_positions (coin,entry_price,quantity,invested_amount,opened_at) VALUES (?,?,?,?,?)").run(coin, price, quantity, config.paperTradeAmount, time);
    });
    try { transaction(); } catch { executionStatus.set(coin, "BUY BLOCKED: SQLITE ERROR"); addEvent("ERROR", `Could not save paper BUY for ${coin} to SQLite`); return; }
    balance = nextBalance;
    positions.set(coin, { entryPrice: price, quantity, investedAmount: config.paperTradeAmount, openedAt: time });
    executionStatus.set(coin, "BUY EXECUTED");
    addEvent("TRADE", `Paper buy · ${coin} · ${config.currencySymbol}${config.paperTradeAmount.toFixed(2)}`);
  } else if (signal === "SELL") {
    const position = positions.get(coin);
    if (!position) { if (executionStatus.get(coin) !== "SELL EXECUTED") executionStatus.set(coin, "NO OPEN POSITION"); return; }
    const proceeds = position.quantity * price;
    const pnl = proceeds - position.investedAmount;
    const nextBalance = balance + proceeds;
    const nextRealizedPnL = realizedPnL + pnl;
    const transaction = db.transaction(() => {
      db.prepare("INSERT INTO sma_paper_trades (coin,entry_price,exit_price,quantity,invested_amount,sale_proceeds,realized_pnl,opened_at,closed_at) VALUES (?,?,?,?,?,?,?,?,?)").run(coin, position.entryPrice, price, position.quantity, position.investedAmount, proceeds, pnl, position.openedAt, time);
      db.prepare("DELETE FROM sma_paper_positions WHERE coin=?").run(coin);
      db.prepare("INSERT INTO sma_paper_state (id,balance,realized_pnl) VALUES (1,?,?) ON CONFLICT(id) DO UPDATE SET balance=excluded.balance, realized_pnl=excluded.realized_pnl").run(nextBalance, nextRealizedPnL);
    });
    try { transaction(); } catch { executionStatus.set(coin, "SELL BLOCKED: SQLITE ERROR"); addEvent("ERROR", `Could not save paper SELL for ${coin} to SQLite`); return; }
    balance = nextBalance; realizedPnL = nextRealizedPnL;
    trades.push({ coin, entryPrice: position.entryPrice, exitPrice: price, quantity: position.quantity, investedAmount: position.investedAmount, saleProceeds: proceeds, realizedPnL: pnl, openedAt: position.openedAt, closedAt: time });
    positions.delete(coin); executionStatus.set(coin, "SELL EXECUTED");
    addEvent("TRADE", `Paper sell · ${coin} · P&L ${pnl.toFixed(2)} ${config.quote}`);
  }
}

async function executeLiveTrade(coin: string, signal: Signal, price: number, time: string) {
  if (signal !== "BUY" && signal !== "SELL") return;
  const position = livePositions.get(coin);
  if (signal === "BUY" && position) { executionStatus.set(coin, "LIVE POSITION ALREADY OPEN"); return; }
  if (signal === "SELL" && !position) { executionStatus.set(coin, "LIVE NO BOT POSITION TO SELL"); return; }
  const quoteBalance = accountBalances.find(row => row.currency === config.quote)?.balance ?? 0;
  const buyAmount = Math.min(config.paperTradeAmount, quoteBalance);
  const requestedQuantity = signal === "BUY" ? buyAmount / price : position!.quantity;
  if (signal === "BUY" && buyAmount <= 0) { executionStatus.set(coin, "LIVE BUY BLOCKED: NO EXCHANGE BALANCE"); return; }
  if (!Number.isFinite(requestedQuantity) || requestedQuantity <= 0) { executionStatus.set(coin, "LIVE ORDER BLOCKED: INVALID QUANTITY"); return; }
  pendingOrders.add(coin);
  executionStatus.set(coin, `LIVE ${signal} SUBMITTING`);
  render();
  const clientOrderId = `${coin.toLowerCase()}-${Date.now()}`.slice(0, 36);
  try {
    const result = await createSpotOrder({ side: signal === "BUY" ? "buy" : "sell", market: exchangeMarketSymbol(coin), quantity: requestedQuantity, type: "market_order", clientOrderId });
    const response = Array.isArray(result) ? result[0] : result;
    const orderId = typeof response === "object" && response !== null ? String((response as Record<string, unknown>).id ?? "") : "";
    livePending.set(coin, { side: signal === "BUY" ? "buy" : "sell", quantity: requestedQuantity, appliedQuantity: 0, price, submittedAt: time, orderId, clientOrderId });
    const id = orderId || "accepted";
    executionStatus.set(coin, `LIVE ${signal} SENT ${id}`);
  } catch (error) {
    executionStatus.set(coin, `LIVE ${signal} FAILED`);
    addEvent("ERROR", `CoinDCX live ${signal.toLowerCase()} failed for ${coin}: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    pendingOrders.delete(coin);
    render();
  }
}

function normalize(value: unknown) {
  return String(value).trim().toUpperCase().replace(/^(?:I|B|KC)-/, "").replace(/[^A-Z0-9]/g, "");
}

function extractPrices(response: unknown): Record<string, unknown> {
  try {
    let parsed = typeof response === "string" ? JSON.parse(response) as unknown : response;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    let data: unknown = (parsed as Record<string, unknown>).data ?? parsed;
    if (typeof data === "string") data = JSON.parse(data) as unknown;
    if (!data || typeof data !== "object" || Array.isArray(data)) return {};
    const marketPrices = (data as Record<string, unknown>).prices;
    return marketPrices && typeof marketPrices === "object" && !Array.isArray(marketPrices) ? marketPrices as Record<string, unknown> : {};
  } catch { return {}; }
}

function handlePrices(response: unknown) {
  const symbolMap = new Map(coins.map(coin => [normalize(coin), coin]));
  const timestamp = new Date();
  const timeText = timestamp.toLocaleTimeString("en-GB", { hour12: false });
  const executedAt = timestamp.toISOString().replace("T", " ").slice(0, 19);
  for (const [symbol, rawPrice] of Object.entries(extractPrices(response))) {
    const coin = symbolMap.get(normalize(symbol));
    const price = Number(rawPrice);
    if (!coin || !Number.isFinite(price) || price <= 0) continue;
    const previous = prices.get(coin);
    directions.set(coin, previous === undefined ? "NEW" : price > previous ? "UP" : price < previous ? "DOWN" : "SAME");
    prices.set(coin, price); updatedAt.set(coin, timeText);
    lastPriceReceivedAt = Date.now();
    marketError = "";
    updateStrategy(coin, price);
    executeTrade(coin, signals.get(coin) ?? "HOLD", price, executedAt);
  }
  render();
}

async function pollPublicTicker() {
  if (tickerPollInFlight)
    return;

  tickerPollInFlight = true;
  try {
    const response = await axios.get<Array<{ market?: string; last_price?: string | number }>>("https://api.coindcx.com/exchange/ticker", { timeout: 10_000 });
    if (!Array.isArray(response.data)) throw new Error("Unexpected ticker response format");
    const selected = new Set(coins.map(normalize));
    const pricesByMarket: Record<string, number> = {};
    for (const row of response.data) {
      const market = normalize(row.market ?? "");
      const price = Number(row.last_price);
      if (selected.has(market) && Number.isFinite(price) && price > 0) {
        const coin = coins.find(symbol => normalize(symbol) === market);
        if (coin) pricesByMarket[coin] = price;
      }
    }
    if (Object.keys(pricesByMarket).length) handlePrices({ data: { prices: pricesByMarket } });
    else if (!coins.every(coin => prices.has(coin))) marketError = `No ticker rows found for ${coins.join(", ")}`;
  } catch (error) {
    marketError = error instanceof Error ? error.message : String(error);
  } finally {
    tickerPollInFlight = false;
  }
}

export function getPaperDashboardSnapshot(): DashboardSnapshot {
  const portfolioPositions = config.liveTrading ? livePositions : positions;
  const portfolioTrades = config.liveTrading ? liveTrades : trades;
  const quoteBalance = accountBalances.find(row => row.currency === config.quote)?.balance ?? 0;
  const open = [...portfolioPositions.entries()];
  const invested = open.reduce((sum, [, p]) => sum + p.investedAmount, 0);
  const marketValue = open.reduce((sum, [coin, p]) => sum + p.quantity * (prices.get(coin) ?? p.entryPrice), 0);
  const unrealized = open.reduce((sum, [coin, p]) => sum + ((prices.get(coin) ?? p.entryPrice) - p.entryPrice) * p.quantity, 0);
  const portfolio = (config.liveTrading ? quoteBalance : balance) + marketValue;
  const completed = portfolioTrades.length;
  const wins = portfolioTrades.filter(t => t.realizedPnL > 0); const losses = portfolioTrades.filter(t => t.realizedPnL < 0);
  const grossProfit = wins.reduce((sum, t) => sum + t.realizedPnL, 0);
  const grossLoss = losses.reduce((sum, t) => sum + Math.abs(t.realizedPnL), 0);
  const pnls = portfolioTrades.map(t => t.realizedPnL);
  return {
    mode: config.liveTrading ? "LIVE" : "PAPER", quote: config.quote, currencySymbol: config.currencySymbol,
    strategy: `SMA ${config.fastSMA}/${config.slowSMA}`, marketStatus: connectionStatus, accountStatus: accountConnectionStatus,
    privateSocketStatus, marketError, accountError, initialBalance: config.liveTrading ? quoteBalance : config.capital,
    availableBalance: config.liveTrading ? quoteBalance : balance, invested, marketValue, portfolioValue: portfolio,
    realizedPnL: portfolioTrades.reduce((sum, trade) => sum + trade.realizedPnL, 0), unrealizedPnL: unrealized,
    openPositions: open.length, totalTrades: completed, wins: wins.length, losses: losses.length, breakeven: completed - wins.length - losses.length,
    winRate: completed ? wins.length / completed * 100 : 0, grossProfit, grossLoss,
    averageWin: wins.length ? grossProfit / wins.length : 0,
    averageLoss: losses.length ? losses.reduce((sum, t) => sum + t.realizedPnL, 0) / losses.length : 0,
    bestTrade: pnls.length ? Math.max(...pnls) : 0, worstTrade: pnls.length ? Math.min(...pnls) : 0,
    markets: coins.map(symbol => ({ symbol, price: prices.get(symbol), direction: directions.get(symbol) ?? "NEW", fastSma: fastSma.get(symbol), slowSma: slowSma.get(symbol), signal: signals.get(symbol) ?? "WAITING DATA", orderStatus: executionStatus.get(symbol) ?? "—", updatedAt: updatedAt.get(symbol) ?? "—" })),
    positions: open.map(([symbol, position]) => {
      const currentPrice = prices.get(symbol) ?? position.entryPrice;
      const pnl = (currentPrice - position.entryPrice) * position.quantity;
      return { symbol, quantity: position.quantity, entryPrice: position.entryPrice, currentPrice, invested: position.investedAmount, marketValue: position.quantity * currentPrice, pnl, pnlPercent: position.investedAmount ? pnl / position.investedAmount * 100 : 0, openedAt: position.openedAt };
    }),
    trades: [...portfolioTrades].slice(-HISTORY_LIMIT).reverse(), balances: [...accountBalances].slice(0, 8),
    equity: [config.liveTrading ? quoteBalance : config.capital, ...portfolioTrades.map(t => t.realizedPnL)], events: [...events],
  };
}

function render() {
  const snapshot = getPaperDashboardSnapshot();
  for (const listener of snapshotListeners) listener(snapshot);
}

export function subscribePaperDashboard(listener: (snapshot: DashboardSnapshot) => void) {
  snapshotListeners.add(listener);
  listener(getPaperDashboardSnapshot());
  return () => { snapshotListeners.delete(listener); };
}

function cleanup() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(refreshTimer);
  clearInterval(heartbeatTimer);
  clearInterval(marketFallbackTimer);
  clearInterval(accountRetryTimer);
  socket?.disconnect();
  privateSocket?.disconnect();
}

let refreshTimer: ReturnType<typeof setInterval>;
let heartbeatTimer: ReturnType<typeof setInterval>;
let marketFallbackTimer: ReturnType<typeof setInterval>;
let accountRetryTimer: ReturnType<typeof setInterval>;

export async function runPaperTradingLoop(): Promise<never> {
  if (!config.paperTrading) throw new Error("Paper trading is disabled by PAPER_TRADING=false");
  if (!coins.length) throw new Error("TRADING_PAIRS is empty");
  if (config.capital <= 0 || config.paperTradeAmount <= 0 || config.paperTradeAmount > config.capital) throw new Error("PAPER_TRADE_AMOUNT must be positive and no greater than INITIAL_CAPITAL");
  restoreAccount();
  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);
  socket = io(SOCKET_URL, { transports: ["websocket"], reconnection: true, reconnectionAttempts: 0, reconnectionDelay: 1000, reconnectionDelayMax: 5000, autoConnect: false });
  socket.on("connect", () => { connectionStatus = "LIVE · SUBSCRIBING"; addEvent("INFO", "Market socket connected · subscribing"); socket?.emit("join", { channelName: PRICES_CHANNEL }); render(); });
  socket.on("disconnect", () => { connectionStatus = "RECONNECTING"; addEvent("WARN", "Market socket disconnected · reconnecting"); render(); });
  socket.on("connect_error", (error: Error) => { connectionStatus = "RECONNECTING"; marketError = error?.message ?? String(error); addEvent("ERROR", `Market connection · ${marketError}`); render(); });
  socket.on("error", (error: Error) => { marketError = error?.message ?? String(error); addEvent("ERROR", `Market socket · ${marketError}`); render(); });
  socket.on(PRICES_EVENT, handlePrices);
  if (config.coindcxApiKey && config.coindcxApiSecret) {
    accountConnectionStatus = "CONNECTING";
    privateSocket = connectPrivateAccount({
      onBalance: data => {
        try {
          saveBalances(data);
          render();
        } catch (error) {
          addEvent("ERROR", `Balance update persistence failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      },

      onOrder: data => { try { saveAccountEvent("order", data); render(); } catch (error) { addEvent("ERROR", `Order update persistence failed: ${error instanceof Error ? error.message : String(error)}`); render(); } },
      onTrade: data => { try { saveAccountEvent("trade", data); render(); } catch (error) { addEvent("ERROR", `Trade update persistence failed: ${error instanceof Error ? error.message : String(error)}`); render(); } },
      onStatus: status => { privateSocketStatus = status; render(); },
    });
    const refreshBalances = () => void getBalances().then(saveBalances).then(render).catch(error => {
      accountConnectionStatus = "AUTH ERROR";
      accountError = error instanceof Error ? error.message : String(error);
      if ((error as { response?: { status?: number } })?.response?.status === 401) {
        clearInterval(accountRetryTimer);
        accountConnectionStatus = "AUTH ERROR · CHECK API KEY";
      }
      render();
    });
    refreshBalances();
    accountRetryTimer = setInterval(refreshBalances, 60_000);
  } else {
    accountConnectionStatus = "NO API CREDENTIALS";
  }
  refreshTimer = setInterval(render, config.refreshInterval);

  heartbeatTimer = setInterval(() => {
    if (socket?.connected)
      socket.emit("ping", { data: "Ping message" });

    if (privateSocket?.connected)
      privateSocket.emit("ping", { data: "Ping message" });
  }, 25_000);

  marketFallbackTimer = setInterval(() => {
    if (!socket?.connected || !prices.size || Date.now() - lastPriceReceivedAt > 1500) void pollPublicTicker().then(render);
  }, 1000);

  render();

  socket.connect();

  await new Promise<never>(() => { });
  throw new Error("Paper trading loop stopped unexpectedly");
}
