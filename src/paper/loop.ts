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

function restoreAccount() {
  const saved = db.prepare("SELECT balance, realized_pnl FROM sma_paper_state WHERE id=1").get() as { balance: number; realized_pnl: number } | null;
  balance = saved?.balance ?? config.capital;
  realizedPnL = saved?.realized_pnl ?? 0;
  const rows = db.prepare("SELECT coin, entry_price AS entryPrice, quantity, invested_amount AS investedAmount, opened_at AS openedAt FROM sma_paper_positions").all() as Array<Position & { coin: string }>;
  for (const row of rows) positions.set(row.coin, { entryPrice: row.entryPrice, quantity: row.quantity, investedAmount: row.investedAmount, openedAt: row.openedAt });
  trades.push(...(db.prepare("SELECT coin, entry_price AS entryPrice, exit_price AS exitPrice, quantity, invested_amount AS investedAmount, sale_proceeds AS saleProceeds, realized_pnl AS realizedPnL, opened_at AS openedAt, closed_at AS closedAt FROM sma_paper_trades ORDER BY id").all() as Trade[]));
  for (const trade of trades) executionStatus.set(trade.coin, "SELL EXECUTED");
  for (const coin of positions.keys()) executionStatus.set(coin, "POSITION RESTORED");
  if (!saved) persistAccount();
  accountBalances = db.prepare("SELECT currency, balance, locked_balance FROM coindcx_balances ORDER BY currency").all() as typeof accountBalances;
  accountConnectionStatus = "BALANCE API OK";
  accountError = "";
  const liveRows = db.prepare("SELECT coin, entry_price AS entryPrice, quantity, invested_amount AS investedAmount, opened_at AS openedAt FROM coindcx_live_positions").all() as Array<Position & { coin: string }>;
  for (const row of liveRows) livePositions.set(row.coin, { entryPrice: row.entryPrice, quantity: row.quantity, investedAmount: row.investedAmount, openedAt: row.openedAt });
  liveTrades.push(...(db.prepare("SELECT coin, entry_price AS entryPrice, exit_price AS exitPrice, quantity, invested_amount AS investedAmount, sale_proceeds AS saleProceeds, realized_pnl AS realizedPnL, opened_at AS openedAt, closed_at AS closedAt FROM coindcx_live_trades ORDER BY id").all() as Trade[]));
  console.log(`Restored ${trades.length} completed trades and ${positions.size} open positions from SQLite.`);
}

function saveBalances(data: unknown) {
  if (!Array.isArray(data)) return;
  const rows = data.map(item => item && typeof item === "object" ? item as Record<string, unknown> : null).filter((item): item is Record<string, unknown> => item !== null).map(item => ({ currency: String(item.currency_short_name ?? item.currency ?? "").toUpperCase(), balance: Number(item.balance), locked: Number(item.locked_balance ?? 0) })).filter(item => item.currency && Number.isFinite(item.balance) && Number.isFinite(item.locked));
  if (rows.length) {
    const transaction = db.transaction(() => {
      const upsert = db.prepare("INSERT INTO coindcx_balances (currency,balance,locked_balance,updated_at) VALUES (?,?,?,?) ON CONFLICT(currency) DO UPDATE SET balance=excluded.balance,locked_balance=excluded.locked_balance,updated_at=excluded.updated_at");
      for (const row of rows) upsert.run(row.currency, row.balance, row.locked, Date.now());
    });
    transaction();
  }
  accountBalances = db.prepare("SELECT currency, balance, locked_balance FROM coindcx_balances ORDER BY currency").all() as typeof accountBalances;
}

function saveAccountEvent(kind: "order" | "trade", data: unknown) {
  const events = Array.isArray(data) ? data : [data];
  const transaction = db.transaction(() => {
    for (const item of events) {
      if (!item || typeof item !== "object") continue;
      const event = item as Record<string, unknown>;
      const payload = JSON.stringify(event);
      const key = String(event.id ?? event.t ?? event.client_order_id ?? `${Date.now()}-${Math.random()}`);
      if (kind === "order") {
        db.prepare("INSERT OR IGNORE INTO coindcx_order_events (event_key,order_id,market,side,status,payload_json,received_at) VALUES (?,?,?,?,?,?,?)").run(key, String(event.id ?? ""), String(event.market ?? ""), String(event.side ?? ""), String(event.status ?? ""), payload, Date.now());
      } else {
        db.prepare("INSERT OR IGNORE INTO coindcx_trade_events (event_key,order_id,market,price,quantity,payload_json,received_at) VALUES (?,?,?,?,?,?,?)").run(key, String(event.o ?? event.order_id ?? ""), String(event.s ?? event.market ?? ""), Number(event.p ?? event.price) || null, Number(event.q ?? event.quantity) || null, payload, Date.now());
      }
    }
  });
  transaction();
  if (kind === "order") reconcileLiveOrders(events);
}

function reconcileLiveOrders(events: unknown[]) {
  for (const value of events) {
    if (!value || typeof value !== "object") continue;
    const event = value as Record<string, unknown>;
    const market = exchangeMarketSymbol(String(event.market ?? ""));
    const coin = coins.find(symbol => exchangeMarketSymbol(symbol) === market);
    const status = String(event.status ?? "").toLowerCase();
    const pending = coin ? livePending.get(coin) : undefined;
    if (!coin || !pending || !["filled", "partially_filled", "rejected", "cancelled"].includes(status)) continue;
    const updateOrderId = String(event.id ?? "");
    const updateClientId = String(event.client_order_id ?? "");
    if ((pending.orderId && updateOrderId && pending.orderId !== updateOrderId) || (updateClientId && pending.clientOrderId !== updateClientId)) continue;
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
        transaction(); livePositions.set(coin, position);
      } else if (current) {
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
          transaction(); liveTrades.push(trade); livePositions.delete(coin);
        } else {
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
  if (history.length > config.slowSMA) history.shift();
  priceHistory.set(coin, history);
  if (history.length < config.slowSMA) { signals.set(coin, "WAITING DATA"); return; }
  const nextFast = history.slice(-config.fastSMA).reduce((sum, value) => sum + value, 0) / config.fastSMA;
  const nextSlow = history.reduce((sum, value) => sum + value, 0) / config.slowSMA;
  const previousFast = fastSma.get(coin); const previousSlow = slowSma.get(coin);
  fastSma.set(coin, nextFast); slowSma.set(coin, nextSlow);
  if (previousFast === undefined || previousSlow === undefined) { signals.set(coin, "HOLD"); return; }
  if (previousFast <= previousSlow && nextFast > nextSlow) signals.set(coin, "BUY");
  else if (previousFast >= previousSlow && nextFast < nextSlow) signals.set(coin, "SELL");
  else if (!signals.has(coin)) signals.set(coin, "HOLD");
}

function executeTrade(coin: string, signal: Signal, price: number, time: string) {
  if (signal !== "BUY" && signal !== "SELL") return;
  if (lastTriggeredSignal.get(coin) === signal) return;
  lastTriggeredSignal.set(coin, signal);
  if (pendingOrders.has(coin)) return;
  if (config.liveTrading) {
    if (livePending.has(coin)) return;
    if (pendingOrders.has(coin)) return;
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
    try { transaction(); } catch (error) { executionStatus.set(coin, `BUY BLOCKED: SQLITE ERROR`); console.error("Could not save paper BUY to SQLite:", error); return; }
    balance = nextBalance;
    positions.set(coin, { entryPrice: price, quantity, investedAmount: config.paperTradeAmount, openedAt: time });
    executionStatus.set(coin, "BUY EXECUTED");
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
    try { transaction(); } catch (error) { executionStatus.set(coin, "SELL BLOCKED: SQLITE ERROR"); console.error("Could not save paper SELL to SQLite:", error); return; }
    balance = nextBalance; realizedPnL = nextRealizedPnL;
    trades.push({ coin, entryPrice: position.entryPrice, exitPrice: price, quantity: position.quantity, investedAmount: position.investedAmount, saleProceeds: proceeds, realizedPnL: pnl, openedAt: position.openedAt, closedAt: time });
    positions.delete(coin); executionStatus.set(coin, "SELL EXECUTED");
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
    console.error(`CoinDCX live ${signal.toLowerCase()} failed for ${coin}:`, error instanceof Error ? error.message : error);
  } finally {
    pendingOrders.delete(coin);
    render();
  }
}

function normalize(value: unknown) { return String(value).toUpperCase().replace(/[^A-Z0-9]/g, ""); }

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
}

async function pollPublicTicker() {
  try {
    const response = await axios.get<Array<{ market?: string; last_price?: string | number }>>("https://api.coindcx.com/exchange/ticker", { timeout: 10_000 });
    if (!Array.isArray(response.data)) throw new Error("Unexpected ticker response format");
    const selected = new Set(coins.map(exchangeMarketSymbol));
    const pricesByMarket: Record<string, number> = {};
    for (const row of response.data) {
      const market = exchangeMarketSymbol(row.market ?? "");
      const price = Number(row.last_price);
      if (selected.has(market) && Number.isFinite(price) && price > 0) pricesByMarket[market] = price;
    }
    if (Object.keys(pricesByMarket).length) handlePrices({ data: { prices: pricesByMarket } });
    else if (!coins.every(coin => prices.has(coin))) marketError = `No ticker rows found for ${coins.join(", ")}`;
  } catch (error) {
    marketError = error instanceof Error ? error.message : String(error);
  }
}

function formatPrice(price: number | undefined): string {
  if (price === undefined) return "—";
  const decimals = price >= 1 ? 2 : price >= 0.01 ? 4 : price >= 0.0001 ? 6 : 8;
  return `${config.currencySymbol}${price.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}`;
}

function color(text: string, code: number) { return `\u001b[${code}m${text}\u001b[0m`; }
function pad(text: string, width: number, align: "left" | "right" | "center" = "left") {
  const clean = text.replace(/\u001b\[[0-9;]*m/g, "");
  const spaces = Math.max(0, width - clean.length);
  if (align === "right") return " ".repeat(spaces) + text;
  if (align === "center") return " ".repeat(Math.floor(spaces / 2)) + text + " ".repeat(Math.ceil(spaces / 2));
  return text + " ".repeat(spaces);
}

function table(title: string, headers: string[], rows: string[][], widths: number[]) {
  const rule = `┌${widths.map(width => "─".repeat(width + 2)).join("┬")}┐`;
  const mid = `├${widths.map(width => "─".repeat(width + 2)).join("┼")}┤`;
  const end = `└${widths.map(width => "─".repeat(width + 2)).join("┴")}┘`;
  const rowLine = (row: string[]) => `│ ${row.map((cell, index) => pad(cell, widths[index] ?? 0, index === 0 ? "center" : "right")).join(" │ ")} │`;
  return [color(title, 1), rule, rowLine(headers), mid, ...rows.map(rowLine), end].join("\n");
}

function pnlColor(value: number) { return color(formatPrice(value), value >= 0 ? 32 : 31); }

function dashboard(): string {
  const portfolioPositions = config.liveTrading ? livePositions : positions;
  const portfolioTrades = config.liveTrading ? liveTrades : trades;
  const quoteBalance = accountBalances.find(row => row.currency === config.quote)?.balance ?? 0;
  const open = [...portfolioPositions.entries()];
  const invested = open.reduce((sum, [, p]) => sum + p.investedAmount, 0);
  const marketValue = open.reduce((sum, [coin, p]) => sum + p.quantity * (prices.get(coin) ?? p.entryPrice), 0);
  const unrealized = open.reduce((sum, [coin, p]) => sum + ((prices.get(coin) ?? p.entryPrice) - p.entryPrice) * p.quantity, 0);
  const portfolio = (config.liveTrading ? quoteBalance : balance) + marketValue;
  const accountRows = [
    [formatPrice(config.liveTrading ? quoteBalance : config.capital), formatPrice(config.liveTrading ? quoteBalance : balance), formatPrice(invested), formatPrice(marketValue)],
    [pnlColor(portfolioTrades.reduce((sum, trade) => sum + trade.realizedPnL, 0)), pnlColor(unrealized), color(formatPrice(portfolio), 36), color(String(open.length), 36)],
  ];
  const marketRows = coins.map(coin => {
    const price = prices.get(coin); const direction = directions.get(coin) ?? "NEW"; const signal = signals.get(coin) ?? "WAITING DATA";
    const priceText = price === undefined ? "WAITING" : direction === "UP" ? color(formatPrice(price), 32) : direction === "DOWN" ? color(formatPrice(price), 31) : direction === "NEW" ? color(formatPrice(price), 36) : formatPrice(price);
    const move = direction === "UP" ? color("▲ UP", 32) : direction === "DOWN" ? color("▼ DOWN", 31) : direction === "NEW" ? color("● NEW", 36) : "— SAME";
    const signalText = signal === "BUY" ? color(signal, 32) : signal === "SELL" ? color(signal, 31) : signal === "WAITING DATA" ? color(signal, 33) : signal;
    const status = executionStatus.get(coin) ?? "—";
    const statusText = status.includes("BLOCKED") ? color(status, 31) : status.includes("EXECUTED") ? color(status, 32) : ["POSITION ALREADY OPEN", "POSITION RESTORED"].includes(status) ? color(status, 36) : status;
    return [coin, priceText, move, formatPrice(fastSma.get(coin)), formatPrice(slowSma.get(coin)), signalText, statusText, updatedAt.get(coin) ?? "—"];
  });
  const completed = portfolioTrades.length;
  const wins = portfolioTrades.filter(t => t.realizedPnL > 0); const losses = portfolioTrades.filter(t => t.realizedPnL < 0);
  const breakeven = completed - wins.length - losses.length;
  const grossProfit = wins.reduce((sum, t) => sum + t.realizedPnL, 0);
  const grossLoss = losses.reduce((sum, t) => sum + Math.abs(t.realizedPnL), 0);
  const net = portfolioTrades.reduce((sum, t) => sum + t.realizedPnL, 0);
  const averageWin = wins.length ? grossProfit / wins.length : 0;
  const averageLoss = losses.length ? losses.reduce((sum, t) => sum + t.realizedPnL, 0) / losses.length : 0;
  const pnls = portfolioTrades.map(t => t.realizedPnL);
  const performanceRows = [
    [String(completed), color(String(wins.length), 32), color(String(losses.length), 31), color(`${(completed ? wins.length / completed * 100 : 0).toFixed(2)}%`, 36)],
    [color(formatPrice(grossProfit), 32), color(formatPrice(grossLoss), 31), color(formatPrice(averageWin), 32), color(formatPrice(averageLoss), 31)],
    [String(breakeven), pnlColor(net), pnls.length ? pnlColor(Math.max(...pnls)) : "—", pnls.length ? pnlColor(Math.min(...pnls)) : "—"],
  ];
  const historyRows = portfolioTrades.slice(-HISTORY_LIMIT).reverse().map(t => [t.coin, formatPrice(t.entryPrice), formatPrice(t.exitPrice), t.quantity.toFixed(8), formatPrice(t.investedAmount), pnlColor(t.realizedPnL), t.openedAt, t.closedAt]);
  if (!historyRows.length) historyRows.push(["—", "—", "—", "—", "—", color("NO COMPLETED TRADES", 33), "—", "—"]);
  const width = Math.max(96, (process.stdout.columns ?? 120) - 2);
  const border = (title: string, content: string) => `${color(`╭─ ${title} `, 36)}${color("─".repeat(Math.max(1, width - title.length - 5)), 36)}\n${content}\n${color("─".repeat(width), 36)}`;
  const accountValues = [
    [formatPrice(config.liveTrading ? quoteBalance : config.capital), formatPrice(config.liveTrading ? quoteBalance : balance), formatPrice(invested), formatPrice(marketValue)],
    [pnlColor(portfolioTrades.reduce((sum, trade) => sum + trade.realizedPnL, 0)), pnlColor(unrealized), color(formatPrice(portfolio), 36), color(String(open.length), 36)],
  ];
  const account = table("", ["STARTING BALANCE", "AVAILABLE BALANCE", "INVESTED", "MARKET VALUE"], accountValues, [20, 20, 20, 20]) + "\n" + table("", ["REALIZED P&L", "UNREALIZED P&L", "PORTFOLIO VALUE", "OPEN POSITIONS"], [[pnlColor(portfolioTrades.reduce((sum, trade) => sum + trade.realizedPnL, 0)), pnlColor(unrealized), color(formatPrice(portfolio), 36), color(String(open.length), 36)]], [20, 20, 20, 20]);
  const mode = config.liveTrading ? "LIVE" : "PAPER";
  const market = table("", ["COIN", `PRICE (${config.quote})`, "MOVEMENT", `FAST SMA (${config.fastSMA})`, `SLOW SMA (${config.slowSMA})`, `${mode} SIGNAL`, "ORDER STATUS", "LAST UPDATE"], marketRows, [8, 16, 12, 16, 16, 15, 28, 12]);
  const performance = table("", ["COMPLETED TRADES", "WINNING TRADES", "LOSING TRADES", "WIN RATE"], [performanceRows[0]!], [20, 20, 20, 20]) + "\n" + table("", ["GROSS PROFIT", "GROSS LOSS", "AVERAGE WIN", "AVERAGE LOSS"], [performanceRows[1]!], [20, 20, 20, 20]) + "\n" + table("", ["BREAKEVEN TRADES", "NET REALIZED P&L", "BEST TRADE", "WORST TRADE"], [performanceRows[2]!], [20, 20, 20, 20]);
  const history = table(`Completed trades: ${completed} | Showing latest ${Math.min(HISTORY_LIMIT, completed)}`, ["COIN", "ENTRY PRICE", "EXIT PRICE", "QUANTITY", "INVESTED", "REALIZED P&L", "OPENED AT", "CLOSED AT"], historyRows, [8, 16, 16, 14, 14, 16, 20, 20]);
  const footer = `Market socket: ${connectionStatus} | Account: ${accountConnectionStatus} | Mode: ${mode} | SMA: ${config.fastSMA}/${config.slowSMA} | CTRL+C to exit`;
  const exchangeAccount = accountBalances.slice(0, 8).map(item => [item.currency, item.balance.toString(), item.locked_balance.toString()]);
  if (!exchangeAccount.length) exchangeAccount.push([accountConnectionStatus.includes("OK") ? "No balance rows returned" : "Waiting for authenticated balance data", "—", "—"]);
  const exchangeTable = table(`Balance API · ${accountConnectionStatus} | Private socket · ${privateSocketStatus}`, ["CURRENCY", "AVAILABLE", "LOCKED"], exchangeAccount, [34, 20, 20]);
  const diagnostics = [marketError ? `Market data detail: ${marketError}` : "", accountError ? `Balance API detail: ${accountError}` : ""].filter(Boolean).join(" | ");
  return [border(`${mode} ACCOUNT`, account), border("COINDCX EXCHANGE BALANCES", exchangeTable), border(`COINDCX MARKET + ${mode} STRATEGY`, market), color(footer, connectionStatus === "LIVE" ? 32 : 33), diagnostics ? color(diagnostics, 31) : "", border(`${mode} TRADING PERFORMANCE`, performance), border(`${mode} TRADE HISTORY · ${completed} completed`, history), ""].join("\n");
}

function render() {
  if (!process.stdout.isTTY) { console.log(dashboard()); return; }
  process.stdout.write("\u001b[?1049h\u001b[?25l\u001b[H\u001b[2J" + dashboard());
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
  if (process.stdout.isTTY) process.stdout.write("\u001b[?25h\u001b[?1049l");
  console.log("\nApplication stopped.");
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
  socket.on("connect", () => { connectionStatus = "LIVE · SUBSCRIBING"; socket?.emit("join", { channelName: PRICES_CHANNEL }); render(); });
  socket.on("disconnect", () => { connectionStatus = "RECONNECTING"; render(); });
  socket.on("connect_error", (error: Error) => { connectionStatus = "RECONNECTING"; marketError = error?.message ?? String(error); console.error("CoinDCX market socket connection failed:", marketError); render(); });
  socket.on("error", (error: Error) => console.error("CoinDCX market socket error:", error?.message ?? error));
  socket.on(PRICES_EVENT, handlePrices);
  if (config.coindcxApiKey && config.coindcxApiSecret) {
    accountConnectionStatus = "CONNECTING";
    privateSocket = connectPrivateAccount({
      onBalance: data => { try { saveBalances(data); render(); } catch (error) { console.error("Balance update persistence failed:", error); } },
      onOrder: data => { try { saveAccountEvent("order", data); render(); } catch (error) { console.error("Order update persistence failed:", error); } },
      onTrade: data => { try { saveAccountEvent("trade", data); render(); } catch (error) { console.error("Trade update persistence failed:", error); } },
      onStatus: status => { privateSocketStatus = status; render(); },
    });
    const refreshBalances = () => void getBalances().then(saveBalances).then(render).catch(error => { accountConnectionStatus = "AUTH ERROR"; accountError = error instanceof Error ? error.message : String(error); console.error("CoinDCX balance request failed:", accountError); render(); });
    refreshBalances();
    accountRetryTimer = setInterval(refreshBalances, 60_000);
  } else {
    accountConnectionStatus = "NO API CREDENTIALS";
  }
  refreshTimer = setInterval(render, config.refreshInterval);
  heartbeatTimer = setInterval(() => {
    if (socket?.connected) socket.emit("ping", { data: "Ping message" });
    if (privateSocket?.connected) privateSocket.emit("ping", { data: "Ping message" });
  }, 25_000);
  marketFallbackTimer = setInterval(() => {
    if (!socket?.connected || !prices.size || Date.now() - lastPriceReceivedAt > 5000) void pollPublicTicker().then(render);
  }, 3000);
  render();
  socket.connect();
  await new Promise<never>(() => {});
  throw new Error("Paper trading loop stopped unexpectedly");
}
