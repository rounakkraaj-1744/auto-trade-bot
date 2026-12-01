import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { config } from "../config/index";

fs.mkdirSync(path.dirname(path.resolve(config.databasePath)), { recursive: true });

export const db = new Database(
    path.resolve(config.databasePath)
);

db.exec("PRAGMA journal_mode = WAL");
db.exec("PRAGMA foreign_keys = ON");
db.exec("PRAGMA busy_timeout = 5000");

db.exec(`
  CREATE TABLE IF NOT EXISTS sma_paper_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    balance REAL NOT NULL,
    realized_pnl REAL NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sma_paper_positions (
    coin TEXT PRIMARY KEY,
    entry_price REAL NOT NULL,
    quantity REAL NOT NULL,
    invested_amount REAL NOT NULL,
    opened_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sma_paper_trades (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    coin TEXT NOT NULL,
    entry_price REAL NOT NULL,
    exit_price REAL NOT NULL,
    quantity REAL NOT NULL,
    invested_amount REAL NOT NULL,
    sale_proceeds REAL NOT NULL,
    realized_pnl REAL NOT NULL,
    opened_at TEXT NOT NULL,
    closed_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS coindcx_balances (
    currency TEXT PRIMARY KEY,
    balance REAL NOT NULL,
    locked_balance REAL NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS coindcx_order_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_key TEXT NOT NULL UNIQUE,
    order_id TEXT,
    market TEXT,
    side TEXT,
    status TEXT,
    payload_json TEXT NOT NULL,
    received_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS coindcx_trade_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_key TEXT NOT NULL UNIQUE,
    order_id TEXT,
    market TEXT,
    price REAL,
    quantity REAL,
    payload_json TEXT NOT NULL,
    received_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS coindcx_live_positions (
    coin TEXT PRIMARY KEY,
    entry_price REAL NOT NULL,
    quantity REAL NOT NULL,
    invested_amount REAL NOT NULL,
    opened_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS coindcx_live_trades (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    coin TEXT NOT NULL,
    entry_price REAL NOT NULL,
    exit_price REAL NOT NULL,
    quantity REAL NOT NULL,
    invested_amount REAL NOT NULL,
    sale_proceeds REAL NOT NULL,
    realized_pnl REAL NOT NULL,
    opened_at TEXT NOT NULL,
    closed_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS coindcx_live_positions (
    coin TEXT PRIMARY KEY,
    entry_price REAL NOT NULL,
    quantity REAL NOT NULL,
    invested_amount REAL NOT NULL,
    opened_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS coindcx_live_trades (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    coin TEXT NOT NULL,
    entry_price REAL NOT NULL,
    exit_price REAL NOT NULL,
    quantity REAL NOT NULL,
    invested_amount REAL NOT NULL,
    sale_proceeds REAL NOT NULL,
    realized_pnl REAL NOT NULL,
    opened_at TEXT NOT NULL,
    closed_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS candles (
    symbol TEXT NOT NULL,
    timeframe TEXT NOT NULL,
    timestamp INTEGER NOT NULL,
    open REAL NOT NULL,
    high REAL NOT NULL,
    low REAL NOT NULL,
    close REAL NOT NULL,
    volume REAL NOT NULL,
    PRIMARY KEY (symbol, timeframe, timestamp)
  );

  CREATE TABLE IF NOT EXISTS backtest_runs (
    id TEXT PRIMARY KEY,
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    initial_capital REAL NOT NULL DEFAULT 5000,
    final_equity REAL,
    total_return REAL,
    max_drawdown REAL,
    sharpe_ratio REAL,
    win_rate REAL,
    profit_factor REAL,
    total_trades INTEGER,
    config_json TEXT NOT NULL,
    status TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS backtest_metrics (
    run_id TEXT PRIMARY KEY,
    sharpe_ratio REAL NOT NULL,
    win_rate REAL NOT NULL,
    profit_factor REAL NOT NULL,
    FOREIGN KEY(run_id) REFERENCES backtest_runs(id)
  );

  CREATE TABLE IF NOT EXISTS trades (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT,
    symbol TEXT NOT NULL,
    side TEXT NOT NULL,
    entry_time INTEGER NOT NULL,
    exit_time INTEGER,
    entry_price REAL NOT NULL,
    exit_price REAL,
    quantity REAL NOT NULL,
    entry_fee REAL NOT NULL,
    exit_fee REAL,
    pnl REAL,
    exit_reason TEXT,
    FOREIGN KEY(run_id) REFERENCES backtest_runs(id)
  );

  CREATE TABLE IF NOT EXISTS portfolio_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT,
    timestamp INTEGER NOT NULL,
    cash REAL NOT NULL,
    equity REAL NOT NULL,
    realized_pnl REAL NOT NULL,
    unrealized_pnl REAL NOT NULL,
    FOREIGN KEY(run_id) REFERENCES backtest_runs(id)
  );

  CREATE INDEX IF NOT EXISTS idx_candles_lookup
  ON candles(symbol, timeframe, timestamp);

  CREATE INDEX IF NOT EXISTS idx_trades_run
  ON trades(run_id);

  CREATE TABLE IF NOT EXISTS paper_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    cash REAL NOT NULL,
    realized_pnl REAL NOT NULL,
    initial_capital REAL NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS paper_positions (
    symbol TEXT PRIMARY KEY,
    quantity REAL NOT NULL,
    entry_price REAL NOT NULL,
    entry_fee REAL NOT NULL,
    stop_loss REAL NOT NULL,
    take_profit REAL NOT NULL,
    entry_time INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS paper_daily_pnl (
    day TEXT PRIMARY KEY,
    pnl REAL NOT NULL,
    halted INTEGER NOT NULL DEFAULT 0,
    start_equity REAL
  );

  CREATE TABLE IF NOT EXISTS paper_equity (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    equity REAL NOT NULL
  );

  CREATE TABLE IF NOT EXISTS paper_cursors (
    symbol TEXT PRIMARY KEY,
    last_processed INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS paper_config (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    config_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS paper_trades (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    symbol TEXT NOT NULL,
    side TEXT NOT NULL,
    entry_time INTEGER NOT NULL,
    exit_time INTEGER NOT NULL,
    entry_price REAL NOT NULL,
    exit_price REAL NOT NULL,
    quantity REAL NOT NULL,
    entry_fee REAL NOT NULL,
    exit_fee REAL NOT NULL,
    pnl REAL NOT NULL,
    exit_reason TEXT NOT NULL,
    UNIQUE(symbol, entry_time)
  );
`);

const paperStateColumns = db.prepare("PRAGMA table_info(paper_state)").all() as Array<{ name: string }>;
if (!paperStateColumns.some(column => column.name === "initial_capital")) {
  db.exec("ALTER TABLE paper_state ADD COLUMN initial_capital REAL NOT NULL DEFAULT 5000");
}
const dailyPnlColumns = db.prepare("PRAGMA table_info(paper_daily_pnl)").all() as Array<{ name: string }>;
if (!dailyPnlColumns.some(column => column.name === "start_equity")) db.exec("ALTER TABLE paper_daily_pnl ADD COLUMN start_equity REAL");

console.log("SQLite init!!");
