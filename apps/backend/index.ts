import { downloadHistory, loadCandles } from "./src/exchange/coindcx.js";
import { runBacktest } from "./src/backtest/engine.js";
import { calculateMetrics } from "./src/backtest/metrics.js";
import { saveBacktest } from "./src/persistence/repositories.js";
import { db } from "./src/persistence/db.js";
import { randomUUID } from "node:crypto";
import { runPaperTradingLoop } from "./src/paper/loop.js";
import { config, validateConfig } from "./src/config/index.js";

const symbols = [...new Set(config.pairs.map(pair => pair.toUpperCase()))];
const supportedSymbols = new Set(["BTCINR", "ETHINR"]);

async function main() {
    const command = process.argv[2] ?? "paper";
    validateConfig();

    if (command === "paper") {
        await runPaperTradingLoop();
        return;
    }

    if (symbols.some(symbol => !supportedSymbols.has(symbol))) {
        throw new Error("Candle history and backtests currently support BTCINR and ETHINR; live paper trading supports the configured CoinDCX quote pairs");
    }
    const typedSymbols = symbols as Array<"BTCINR" | "ETHINR">;

    if (command === "download") {
        const daysArg = process.argv.indexOf("--days");
        const days = daysArg >= 0
            ? Number(process.argv[daysArg + 1])
            : config.historicalDays;

        if (!Number.isInteger(days) || days < 1 || days > 365) {
            throw new Error("Days must be between 1 and 365");
        }

        const to = Date.now();
        const from = to - days * 86400_000;

        for (const symbol of typedSymbols) {
            await downloadHistory(symbol, "15m", from, to);
            await downloadHistory(symbol, "1h", from, to);
        }

        return;
    }

    if (command === "backtest") {
        const markets = typedSymbols.map(symbol => ({
            symbol,
            candles15m: loadCandles(symbol, "15m"),
            candles1h: loadCandles(symbol, "1h"),
        }));

        for (const market of markets) {
            if (market.candles15m.length < 200 ||
                market.candles1h.length < 50) {
                throw new Error(
                    `Insufficient historical data for ${market.symbol}`
                );
            }
        }

        const backtestConfig = {
            initialCapital: config.capital,
            riskPerTrade: config.riskPerTrade,
            maxPositionPercent: config.maxPositionPercent,
            stopLossPercent: config.stopLossPercent,
            takeProfitPercent: config.takeProfitPercent,
            feePercent: config.feePercent,
            slippagePercent: config.slippagePercent,
            dailyLossLimit: config.dailyLossLimit,
            maxConcurrentPositions: config.maxConcurrentPositions,
            fastEMA: config.fastEMA,
            slowEMA: config.slowEMA,
            rsiPeriod: config.rsiPeriod,
            rsiMin: config.rsiMin,
            rsiMax: config.rsiMax,
        };

        const result = runBacktest(markets, backtestConfig);

        const metrics = calculateMetrics(
            result.initialCapital,
            result.finalEquity,
            result.trades,
            result.equityCurve
        );

        const id = randomUUID();

        saveBacktest(id, backtestConfig, { ...result, metrics });

        console.log("\nBACKTEST REPORT");
        console.table(metrics);
        console.log("Run ID:", id);

        return;
    }

    if (command === "report") {
        const rows = db.prepare(`
      SELECT
        id,
        initial_capital,
        final_equity,
        total_return,
        max_drawdown,
        total_trades,
        status,
        backtest_metrics.sharpe_ratio,
        backtest_metrics.win_rate,
        backtest_metrics.profit_factor
      FROM backtest_runs
      LEFT JOIN backtest_metrics ON backtest_metrics.run_id = backtest_runs.id
      ORDER BY started_at DESC
      LIMIT 10
    `).all();

        console.table(rows);
        return;
    }

    if (command === "status") {
        const runs = db.prepare(`
      SELECT COUNT(*) AS total_runs
      FROM backtest_runs
    `).get();

        console.log("Database status:", runs);
        const paper = db.prepare("SELECT cash, realized_pnl, initial_capital, updated_at FROM paper_state WHERE id=1").get();
        const positionCount = db.prepare("SELECT COUNT(*) AS open_positions FROM paper_positions").get();
        console.log("Paper account:", paper ?? { status: "not initialized", initialCapital: config.capital });
        console.log("Paper positions:", positionCount ?? { open_positions: 0 });
        return;
    }

    if (command === "export") {
        const output = process.argv[3];
        if (!output) throw new Error("Usage: bun run index.ts export <file.csv>");
        const rows = db.prepare("SELECT run_id, symbol, side, entry_time, exit_time, entry_price, exit_price, quantity, entry_fee, exit_fee, pnl, exit_reason FROM (SELECT run_id, symbol, side, entry_time, exit_time, entry_price, exit_price, quantity, entry_fee, exit_fee, pnl, exit_reason FROM trades UNION ALL SELECT NULL AS run_id, symbol, side, entry_time, exit_time, entry_price, exit_price, quantity, entry_fee, exit_fee, pnl, exit_reason FROM paper_trades) ORDER BY entry_time ASC").all() as Array<Record<string, unknown>>;
        const keys = ["run_id", "symbol", "side", "entry_time", "exit_time", "entry_price", "exit_price", "quantity", "entry_fee", "exit_fee", "pnl", "exit_reason"];
        const csv = [keys.join(","), ...rows.map(row => keys.map(key => {
            const value = row[key];
            const text = value === null || value === undefined ? "" : String(value);
            return `"${text.replaceAll('"', '""')}"`;
        }).join(","))].join("\n");
        await Bun.write(output, `${csv}\n`);
        console.log(`Exported ${rows.length} trades to ${output}`);
        return;
    }

    console.log(`
        CoinDCX PaperTrader

        Commands:
        download --days 180
        backtest
        report
        status
        export <file.csv>
        paper
    `);
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
