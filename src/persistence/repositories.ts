import { db } from "./db";

interface BacktestTrade {
    symbol: string;
    entryTime: number;
    exitTime: number;
    entryPrice: number;
    exitPrice: number;
    quantity: number;
    pnl: number;
    reason: string;
}

interface BacktestResult {
    initialCapital: number;
    finalEquity: number;
    totalReturn: number;
    maxDrawdown: number;
    totalTrades: number;
    metrics: { sharpeRatio: number; winRate: number; profitFactor: number };
    trades: BacktestTrade[];
    tradeFees: Map<string, { entryFee: number; exitFee: number }>;
    equityCurve: Array<{ time: number; cash: number; equity: number; realizedPnL: number; unrealizedPnL: number }>;
}

export function saveBacktest(id: string, config: object, result: BacktestResult) {
    const save = db.transaction(() => {
        db.prepare(`
            INSERT INTO backtest_runs (
                id,
                started_at,
                finished_at,
                initial_capital,
                final_equity,
                total_return,
                max_drawdown,
                total_trades,
                config_json,
                status
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            id,
            Date.now(),
            Date.now(),
            result.initialCapital,
            result.finalEquity,
            result.totalReturn,
            result.maxDrawdown,
            result.totalTrades,
            JSON.stringify(config),
            "COMPLETED"
        );

        db.prepare("INSERT INTO backtest_metrics (run_id, sharpe_ratio, win_rate, profit_factor) VALUES (?, ?, ?, ?)").run(id, result.metrics.sharpeRatio, result.metrics.winRate, Number.isFinite(result.metrics.profitFactor) ? result.metrics.profitFactor : 1e308);

        const insertTrade = db.prepare(`
            INSERT INTO trades (
                run_id,
                symbol,
                side,
                entry_time,
                exit_time,
                entry_price,
                exit_price,
                quantity,
                entry_fee,
                exit_fee,
                pnl,
                exit_reason
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);

        for (const [index, trade] of result.trades.entries()) {
            const tradeIndex = index + 1;
            const fees = result.tradeFees.get(`${trade.symbol}:${trade.entryTime}:${tradeIndex}`);
            if (!fees) throw new Error(`Missing execution fee details for trade ${trade.symbol} at ${trade.entryTime}`);
            const entryFee = fees.entryFee;
            const exitFee = fees.exitFee;

            insertTrade.run(
                id,
                trade.symbol,
                "BUY",
                trade.entryTime,
                trade.exitTime,
                trade.entryPrice,
                trade.exitPrice,
                trade.quantity,
                entryFee,
                exitFee,
                trade.pnl,
                trade.reason
            );
        }

        const snapshot = db.prepare(`
            INSERT INTO portfolio_snapshots (
                run_id,
                timestamp,
                cash,
                equity,
                realized_pnl,
                unrealized_pnl
            ) VALUES (?, ?, ?, ?, ?, ?)
        `);

        for (const point of result.equityCurve) {
            snapshot.run(id, point.time, point.cash, point.equity, point.realizedPnL, point.unrealizedPnL);
        }
    });

    save();
}

export interface PaperState {
    initialCapital: number;
    configJson: string | null;
    cash: number;
    realizedPnL: number;
    positions: Array<{ symbol: string; quantity: number; entryPrice: number; entryFee: number; stopLoss: number; takeProfit: number; entryTime: number }>;
    dailyPnL: Array<{ day: string; pnl: number; halted: boolean }>;
    dailyStarts: Array<{ day: string; equity: number }>;
    lastEquity: number;
    cursors: Array<{ symbol: string; time: number }>;
    trades: Array<{ symbol: string; entryTime: number; exitTime: number; entryPrice: number; exitPrice: number; quantity: number; entryFee: number; exitFee: number; pnl: number; reason: string }>;
}

export function loadPaperState(initialCapital: number): PaperState {
    const row = db.prepare("SELECT cash, realized_pnl, initial_capital FROM paper_state WHERE id = 1").get() as { cash: number; realized_pnl: number; initial_capital: number } | null;
    return {
        initialCapital: row?.initial_capital ?? initialCapital,
        configJson: (db.prepare("SELECT config_json FROM paper_config WHERE id=1").get() as { config_json: string } | null)?.config_json ?? null,
        cash: row?.cash ?? initialCapital,
        realizedPnL: row?.realized_pnl ?? 0,
        positions: db.prepare("SELECT symbol, quantity, entry_price AS entryPrice, entry_fee AS entryFee, stop_loss AS stopLoss, take_profit AS takeProfit, entry_time AS entryTime FROM paper_positions").all() as PaperState["positions"],
        dailyPnL: (db.prepare("SELECT day, pnl, halted FROM paper_daily_pnl").all() as Array<{ day: string; pnl: number; halted: number }>).map(row => ({ day: row.day, pnl: row.pnl, halted: row.halted === 1 })),
        dailyStarts: db.prepare("SELECT day, start_equity AS equity FROM paper_daily_pnl WHERE start_equity IS NOT NULL").all() as PaperState["dailyStarts"],
        lastEquity: (db.prepare("SELECT equity FROM paper_equity WHERE id=1").get() as { equity: number } | null)?.equity ?? initialCapital,
        cursors: (db.prepare("SELECT symbol, last_processed AS time FROM paper_cursors").all() as PaperState["cursors"]),
        trades: db.prepare("SELECT symbol, entry_time AS entryTime, exit_time AS exitTime, entry_price AS entryPrice, exit_price AS exitPrice, quantity, entry_fee AS entryFee, exit_fee AS exitFee, pnl, exit_reason AS reason FROM paper_trades ORDER BY entry_time").all() as PaperState["trades"],
    };
}

export function savePaperState(state: PaperState, currentConfig: object) {
    const save = db.transaction(() => {
        db.prepare("INSERT INTO paper_state (id, cash, realized_pnl, initial_capital, updated_at) VALUES (1, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET cash=excluded.cash, realized_pnl=excluded.realized_pnl, initial_capital=excluded.initial_capital, updated_at=excluded.updated_at").run(state.cash, state.realizedPnL, state.initialCapital, Date.now());
        db.prepare("INSERT INTO paper_config (id, config_json, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET config_json=excluded.config_json, updated_at=excluded.updated_at").run(JSON.stringify(currentConfig), Date.now());
        db.prepare("INSERT INTO paper_equity (id, equity) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET equity=excluded.equity").run(state.lastEquity);
        db.exec("DELETE FROM paper_positions; DELETE FROM paper_daily_pnl;");
        db.exec("DELETE FROM paper_cursors;");

        const position = db.prepare("INSERT INTO paper_positions (symbol, quantity, entry_price, entry_fee, stop_loss, take_profit, entry_time) VALUES (?, ?, ?, ?, ?, ?, ?)");
        
        for (const p of state.positions) 
            position.run(p.symbol, p.quantity, p.entryPrice, p.entryFee, p.stopLoss, p.takeProfit, p.entryTime);

        const daily = db.prepare("INSERT INTO paper_daily_pnl (day, pnl, halted, start_equity) VALUES (?, ?, ?, ?)");

        for (const row of state.dailyPnL) 
            daily.run(row.day, row.pnl, row.halted ? 1 : 0, state.dailyStarts.find(start => start.day === row.day)?.equity ?? null);

        const cursor = db.prepare("INSERT INTO paper_cursors (symbol, last_processed) VALUES (?, ?)");

        for (const row of state.cursors) 
            cursor.run(row.symbol, row.time);
        const trade = db.prepare("INSERT OR IGNORE INTO paper_trades (symbol, side, entry_time, exit_time, entry_price, exit_price, quantity, entry_fee, exit_fee, pnl, exit_reason) VALUES (?, 'BUY', ?, ?, ?, ?, ?, ?, ?, ?, ?)");
        for (const row of state.trades) trade.run(row.symbol, row.entryTime, row.exitTime, row.entryPrice, row.exitPrice, row.quantity, row.entryFee, row.exitFee, row.pnl, row.reason);
    });
    save();
}
