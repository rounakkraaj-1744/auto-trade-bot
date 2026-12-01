import React, { useEffect, useState } from "react";
import { Box, render, Text, useApp, useInput, useStdout } from "ink";
import chalk from "chalk";
import { getPaperDashboardSnapshot, runPaperTradingLoop, subscribePaperDashboard, type DashboardSnapshot } from "../../backend/src/paper/loop.js";

const blank = getPaperDashboardSnapshot();

function money(value: number, snapshot: DashboardSnapshot) {
  const decimals = Math.abs(value) >= 1 ? 2 : 6;
  return `${snapshot.currencySymbol}${value.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}`;
}

function coloredPnl(value: number, snapshot: DashboardSnapshot) {
  const text = money(value, snapshot);
  return value > 0 ? chalk.green(text) : value < 0 ? chalk.red(text) : chalk.gray(text);
}

function GridTable({ headers, rows, widths }: { headers: string[]; rows: string[][]; widths: number[] }) {
  const total = widths.reduce((sum, width) => sum + width, 0);
  const renderRow = (cells: string[], header = false, key?: string) => (
    <Box key={key} flexDirection="row">
      {cells.map((cell, index) => (
        <Box key={index} width={`${widths[index] / total * 100}%`} flexShrink={1}>
          <Text wrap="truncate" bold={header && index === 0} color={header ? "gray" : undefined}>{cell}</Text>
        </Box>
      ))}
    </Box>
  );

  return <Box flexDirection="column">
    {renderRow(headers.map(header => header.toUpperCase()), true)}
    {rows.map((row, index) => renderRow(row, false, `row-${index}`))}
  </Box>;
}

function Panel({ title, children, color = "cyan", width }: { title: string; children: React.ReactNode; color?: string; width?: number | string }) {
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={color} paddingX={1} paddingY={0} flexGrow={1} width={width}>
      <Text color={color} bold>{title}</Text>
      {children}
    </Box>
  );
}

function Metric({ label, value, detail, valueColor }: { label: string; value: string; detail?: string; valueColor?: string }) {
  return <Box flexDirection="column" flexGrow={1} paddingX={1}>
    <Text color="gray">{label.toUpperCase()}</Text>
    <Text bold color={valueColor}>{value}</Text>
    {detail ? <Text dimColor>{detail}</Text> : null}
  </Box>;
}

function sparkline(values: number[], width = 40) {
  if (values.length < 2) return chalk.gray("Waiting for equity history…");
  const data = values.slice(-width);
  const min = Math.min(...data);
  const max = Math.max(...data);
  const levels = "▁▂▃▄▅▆▇█";
  return data.map(value => levels[Math.round((value - min) / (max - min || 1) * (levels.length - 1))]).join("");
}

function App({ interactive }: { interactive: boolean }) {
  const [snapshot, setSnapshot] = useState(blank);
  const { exit } = useApp();
  const { stdout } = useStdout();
  useEffect(() => subscribePaperDashboard(setSnapshot), []);
  useInput((input, key) => {
    if (input.toLowerCase() === "q" || (key.ctrl && input === "c")) {
      process.kill(process.pid, "SIGINT");
      exit();
    }
  }, { isActive: interactive });

  const compact = ((stdout as NodeJS.WriteStream).columns ?? 120) < 112;
  const statusColor = snapshot.marketStatus.includes("LIVE") ? "green" : "yellow";
  const statusLabel = snapshot.marketStatus.includes("LIVE") ? "● STREAMING" : "◌ CONNECTING";
  const marketRows = snapshot.markets.map(item => [
    chalk.bold(item.symbol),
    item.price === undefined ? chalk.gray("waiting") : money(item.price, snapshot),
    item.direction === "UP" ? chalk.green("▲") : item.direction === "DOWN" ? chalk.red("▼") : chalk.gray("·"),
    item.fastSma === undefined ? "—" : money(item.fastSma, snapshot),
    item.slowSma === undefined ? "—" : money(item.slowSma, snapshot),
    item.signal === "BUY" ? chalk.green.bold("BUY") : item.signal === "SELL" ? chalk.red.bold("SELL") : item.signal === "WAITING DATA" ? chalk.yellow("WARMUP") : chalk.gray(item.signal),
    item.orderStatus === "—" ? chalk.gray("—") : item.orderStatus,
  ]);
  const positionRows = snapshot.positions.map(position => [
    chalk.bold(position.symbol), position.quantity.toFixed(6), money(position.entryPrice, snapshot), money(position.currentPrice, snapshot), coloredPnl(position.pnl, snapshot), `${position.pnlPercent >= 0 ? "+" : ""}${position.pnlPercent.toFixed(2)}%`,
  ]);
  if (!positionRows.length) positionRows.push([chalk.gray("No open positions"), "", "", "", "", ""]);
  const tradeRows = snapshot.trades.slice(0, 5).map(trade => [
    trade.coin, trade.closedAt.slice(5, 16), money(trade.entryPrice, snapshot), money(trade.exitPrice, snapshot), coloredPnl(trade.realizedPnL, snapshot),
  ]);
  if (!tradeRows.length) tradeRows.push(["No completed trades yet", "", "", "", ""]);
  const balanceRows = snapshot.balances.slice(0, 4).map(item => [item.currency, item.balance.toLocaleString("en-US", { maximumFractionDigits: 6 }), item.locked_balance.toLocaleString("en-US", { maximumFractionDigits: 6 })]);
  if (!balanceRows.length) balanceRows.push([snapshot.accountStatus.includes("OK") ? "No balance rows" : "Waiting for API", "—", "—"]);
  const eventRows = snapshot.events.slice(0, 5).map(event => [event.time, event.level === "ERROR" ? chalk.red(event.level) : event.level === "WARN" ? chalk.yellow(event.level) : event.level === "TRADE" ? chalk.magenta(event.level) : chalk.gray(event.level), event.message]);
  if (!eventRows.length) eventRows.push(["—", chalk.gray("INFO"), "Terminal ready · waiting for market data"]);

  return <Box flexDirection="column" paddingX={1}>
    <Box justifyContent="space-between" borderStyle="double" borderColor="cyan" paddingX={1}>
      <Box flexDirection="column">
        <Text bold color="cyan">◈ COINDCX <Text color="white">PAPERTRADER</Text></Text>
        <Text dimColor>{snapshot.strategy} strategy  ·  {snapshot.markets.length} markets  ·  SQLite persistence</Text>
      </Box>
      <Box flexDirection="column" alignItems="flex-end">
        <Text color={snapshot.mode === "PAPER" ? "yellow" : "red"} bold>● {snapshot.mode} MODE</Text>
        <Text color={statusColor}>{statusLabel}  <Text dimColor>·</Text>  {snapshot.marketStatus}</Text>
      </Box>
    </Box>

    <Box marginTop={1} flexWrap="wrap">
      <Metric label="Portfolio value" value={money(snapshot.portfolioValue, snapshot)} detail={`Available ${money(snapshot.availableBalance, snapshot)}`} />
      <Metric label="Total P&L" value={money(snapshot.realizedPnL + snapshot.unrealizedPnL, snapshot)} detail={`Realized ${money(snapshot.realizedPnL, snapshot)} · Open ${money(snapshot.unrealizedPnL, snapshot)}`} valueColor={snapshot.realizedPnL + snapshot.unrealizedPnL >= 0 ? "green" : "red"} />
      <Metric label="Win rate" value={`${snapshot.winRate.toFixed(1)}%`} detail={`${snapshot.wins}W · ${snapshot.losses}L · ${snapshot.breakeven}BE`} valueColor="cyan" />
      <Metric label="Activity" value={`${snapshot.totalTrades} closed`} detail={`${snapshot.openPositions} open positions`} valueColor="white" />
    </Box>

    <Box marginTop={1} flexDirection={compact ? "column" : "row"}>
      <Panel title="MARKET WATCH · SMA CROSSOVER" color="cyan">
        <GridTable headers={["Market", "Price", "Move", "Fast SMA", "Slow SMA", "Signal", "Order"]} rows={marketRows} widths={[15, 16, 8, 16, 16, 13, 16]} />
      </Panel>
      <Panel title="EXCHANGE BALANCES" color="blue" width={compact ? undefined : 34}>
        <GridTable headers={["Asset", "Available", "Locked"]} rows={balanceRows} widths={[24, 38, 28]} />
        <Text dimColor>REST {snapshot.accountStatus} · Socket {snapshot.privateSocketStatus}</Text>
      </Panel>
    </Box>

    <Box marginTop={1} flexDirection={compact ? "column" : "row"}>
      <Panel title={`OPEN POSITIONS · ${snapshot.openPositions}`} color="green">
        <GridTable headers={["Market", "Qty", "Entry", "Last", "P&L", "Return"]} rows={positionRows} widths={[18, 15, 18, 18, 18, 13]} />
      </Panel>
      <Panel title="PORTFOLIO & RISK" color="yellow" width={compact ? undefined : 34}>
        <Text>Invested       <Text bold>{money(snapshot.invested, snapshot)}</Text></Text>
        <Text>Market value   <Text bold>{money(snapshot.marketValue, snapshot)}</Text></Text>
        <Text>Available      <Text bold>{money(snapshot.availableBalance, snapshot)}</Text></Text>
        <Text>Exposure       <Text bold>{snapshot.portfolioValue ? (snapshot.invested / snapshot.portfolioValue * 100).toFixed(1) : "0.0"}%</Text></Text>
        <Text>Trades         <Text bold>{snapshot.totalTrades} closed</Text></Text>
        <Text dimColor>{sparkline(snapshot.equity)}</Text>
      </Panel>
    </Box>

    <Box marginTop={1} flexDirection={compact ? "column" : "row"}>
      <Panel title="RECENT TRADES" color="magenta">
        <GridTable headers={["Market", "Closed", "Entry", "Exit", "Realized P&L"]} rows={tradeRows} widths={[17, 17, 22, 22, 22]} />
      </Panel>
      <Panel title="LIVE EVENTS" color="gray" width={compact ? undefined : 48}>
        <GridTable headers={["Time", "Type", "Event"]} rows={eventRows} widths={[22, 18, 60]} />
        {snapshot.marketError ? <Text color="red">Market: {snapshot.marketError.slice(0, 100)}</Text> : null}
      </Panel>
    </Box>

  </Box>;
}

export async function startTerminalUi() {
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const app = render(<App interactive={interactive} />, {
    exitOnCtrlC: interactive,
    stdout: process.stdout,
    alternateScreen: interactive,
    maxFps: 60,
    patchConsole: false,
  });
  void runPaperTradingLoop().catch(error => {
    process.stderr.write(`\nTerminal startup failed: ${error instanceof Error ? error.message : String(error)}\n`);
    app.unmount();
    process.exitCode = 1;
  });
}
