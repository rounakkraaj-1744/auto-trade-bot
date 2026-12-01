import { createHmac, randomUUID } from "node:crypto";
import axios from "axios";
import { config } from "../config/index.js";

const BASE_URL = "https://api.coindcx.com";
let submittedOrdersThisRun = 0;

export interface CoinDcxBalance {
  currency: string;
  balance: number;
  locked_balance: number;
}

function credentials() {
  if (!config.coindcxApiKey || !config.coindcxApiSecret) {
    throw new Error("Set COINDCX_API_KEY and COINDCX_API_KEY_SECRET in trading-bot/.env");
  }
  return { key: config.coindcxApiKey, secret: config.coindcxApiSecret };
}

function sign(body: Record<string, unknown>, secret: string) {
  return createHmac("sha256", secret).update(JSON.stringify(body)).digest("hex");
}

export async function signedPost<T>(endpoint: string, payload: Record<string, unknown>): Promise<T> {
  const { key, secret } = credentials();
  const body = { ...payload, timestamp: Date.now() };
  const response = await axios.post<T>(`${BASE_URL}${endpoint}`, body, {
    headers: {
      "Content-Type": "application/json",
      "X-AUTH-APIKEY": key,
      "X-AUTH-SIGNATURE": sign(body, secret),
    },
    timeout: 15000,
  });
  return response.data;
}

export async function getBalances(): Promise<CoinDcxBalance[]> {
  return signedPost<CoinDcxBalance[]>("/exchange/v1/users/balances", {});
}

export interface CreateSpotOrder {
  side: "buy" | "sell";
  market: string;
  quantity: number;
  type?: "market_order" | "limit_order";
  price?: number;
  clientOrderId?: string;
}

export interface SpotMarketDetails {
  coindcx_name: string;
  target_currency_precision: number;
  min_quantity: number;
  max_quantity: number;
  max_quantity_market?: number;
  min_market_orders_qty?: number;
  min_notional?: number;
  step?: number;
  status: string;
  order_types: string[];
}

let marketDetailsCache: SpotMarketDetails[] | undefined;

export async function getMarketDetails(): Promise<SpotMarketDetails[]> {
  if (marketDetailsCache) return marketDetailsCache;
  const response = await axios.get<SpotMarketDetails[]>(`${BASE_URL}/exchange/v1/markets_details`, { timeout: 15000 });
  if (!Array.isArray(response.data)) throw new Error("Invalid CoinDCX market details response");
  marketDetailsCache = response.data;
  return marketDetailsCache;
}

export function exchangeMarketSymbol(pair: string): string {
  return pair.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function roundQuantity(quantity: number, precision: number, step?: number): number {
  const factor = 10 ** precision;
  const stepped = step && step > 0 ? Math.floor(quantity / step) * step : quantity;
  return Math.floor((stepped + Number.EPSILON) * factor) / factor;
}

export async function createSpotOrder(order: CreateSpotOrder): Promise<unknown> {
  if (!config.liveTrading)
    throw new Error("Live order placement is disabled. Set LIVE_TRADING=true to enable it.")
    ;
  if (!Number.isFinite(order.quantity) || order.quantity <= 0)
    throw new Error("Order quantity must be positive and finite");

  const orderType = order.type ?? "market_order";

  if (orderType === "limit_order" && (!Number.isFinite(order.price) || (order.price ?? 0) <= 0)) {
    throw new Error("A positive price is required for a limit order");
  }

  const orderLimit = Number(process.env.LIVE_ORDERS_PER_RUN_LIMIT ?? "0");

  if (!Number.isInteger(orderLimit) || orderLimit < 1) {
    throw new Error("Live order placement requires a positive LIVE_ORDERS_PER_RUN_LIMIT as an explicit per-run order cap");
  }

  if (submittedOrdersThisRun >= orderLimit) {
    throw new Error(`Live order limit reached (${orderLimit} order${orderLimit === 1 ? "" : "s"} this run)`);
  }

  const market = exchangeMarketSymbol(order.market);
  const details = (await getMarketDetails()).find(item => exchangeMarketSymbol(item.coindcx_name) === market);

  if (!details || details.status !== "active")
    throw new Error(`CoinDCX market ${market} is unavailable or inactive`);

  if (!details.order_types.includes(orderType))
    throw new Error(`${orderType} is not enabled for ${market}`);

  const quantity = roundQuantity(order.quantity, details.target_currency_precision, details.step);
  const minimumQuantity = Math.max(details.min_quantity, 10 ** -details.target_currency_precision);

  if (quantity < minimumQuantity)
    throw new Error(`Order quantity ${quantity} is below ${market}'s minimum ${minimumQuantity}`);

  const maximumQuantity = orderType === "market_order" ? details.max_quantity_market ?? details.max_quantity : details.max_quantity;

  if (quantity > maximumQuantity)
    throw new Error(`Order quantity ${quantity} exceeds ${market}'s maximum ${maximumQuantity}`);

  const body: Record<string, unknown> = {
    side: order.side,
    order_type: orderType,
    market: order.market,
    total_quantity: quantity,
    client_order_id: order.clientOrderId ?? randomUUID().replaceAll("-", ""),
  };

  if (orderType === "limit_order")
    body.price_per_unit = order.price;

  submittedOrdersThisRun++;

  try {
    return await signedPost("/exchange/v1/orders/create", body);
  } catch (error) {
    submittedOrdersThisRun--;
    throw error;
  }
}