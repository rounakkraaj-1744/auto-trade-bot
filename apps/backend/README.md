# trading-bot

To install dependencies:

```bash
bun install
```

To run:

```bash
bun run index.ts
```

With no command, the app starts paper trading and keeps running until stopped with `Ctrl+C`. The paper trader follows the Python reference: it listens to CoinDCX's one-second public price feed, computes SMA crossovers over incoming price updates (default windows 5 and 20), simulates fixed-size buys/sells, and renders a live terminal dashboard. Its local paper trades do not place exchange orders. If `COINDCX_API_KEY` and `COINDCX_API_KEY_SECRET` are set, it also loads and streams real account balances and persists balance, order, and trade events in SQLite. Set `DATABASE_PATH` to choose the SQLite database file. Configure symbols with `TRADING_PAIRS`, initial virtual balance with `INITIAL_CAPITAL` (default `1000`), fixed allocation with `PAPER_TRADE_AMOUNT` (default `100`), and SMA windows with `FAST_SMA_WINDOW` / `SLOW_SMA_WINDOW`.

The SMA signal loop submits CoinDCX spot market orders when `LIVE_TRADING=true`; otherwise it only records paper trades. Live orders also require a positive `LIVE_ORDERS_PER_RUN_LIMIT`, which caps total submitted orders for that process. The default is zero, so live orders remain blocked unless both settings are deliberately changed. Buys use `PAPER_TRADE_AMOUNT` as the quote-currency budget and sells close only bot-tracked live positions; fills from the authenticated private order stream update the separate live SQLite portfolio. Confirm your API key has the required trading permission and market minimums before enabling live mode.

Available commands:

```bash
bun run index.ts paper
bun run index.ts download --days 180
bun run index.ts backtest
bun run index.ts report
bun run index.ts status
bun run index.ts export trades.csv
```

The Python reference uses `trading/coins_list.txt`; the TS live trader defaults to the corresponding quote pairs `BTCUSDT,ETHUSDT,SOLUSDT,XRPUSDT,BNBUSDT,AVAXUSDT,LINKUSDT`. Configure `QUOTE_CURRENCY` and `CURRENCY_SYMBOL` if using a different quote denomination. To reset its paper account, clear `sma_paper_state`, `sma_paper_positions`, and `sma_paper_trades` in the configured database. Live fills are tracked separately in `coindcx_live_positions` and `coindcx_live_trades`.

`WEBHOOK_URL` is currently unused by the bot. CoinDCX account balance and order updates use its authenticated private Socket.IO stream; the webhook URL may belong to a separate notification service, but this repository has no integration configured for it.

Run checks with:

```bash
bun run typecheck
bun run test
```

Historical download and backtesting support BTCINR and ETHINR and use closed 15 minute candles with closed 1 hour trend confirmation. `download --days N` stores public market candles locally; `backtest` runs against stored candles. `report` includes stored backtest metrics, and `export <file.csv>` exports backtest and candle-paper trades. Live SMA paper trading instead uses the symbols listed above from the incoming ticker stream.
