import { createHmac } from "node:crypto";
import io from "socket.io-client";
import { config } from "../config/index.js";

const SOCKET_URL = "wss://stream-spot.coindcx.com";
const PRIVATE_CHANNEL = "coindcx";

export interface PrivateAccountEvents {
  onBalance: (data: unknown) => void;
  onOrder: (data: unknown) => void;
  onTrade: (data: unknown) => void;
  onStatus: (status: string) => void;
}

export function connectPrivateAccount(events: PrivateAccountEvents): SocketIOClient.Socket {
  if (!config.coindcxApiKey || !config.coindcxApiSecret) {
    throw new Error("Set COINDCX_API_KEY and COINDCX_API_KEY_SECRET in trading-bot/.env");
  }
  const body = JSON.stringify({ channel: PRIVATE_CHANNEL });
  const authSignature = createHmac("sha256", config.coindcxApiSecret).update(body).digest("hex");
  const socket = io(SOCKET_URL, {
    transports: ["websocket"],
    reconnection: true,
    reconnectionAttempts: 0,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 5000,
  });
  socket.on("connect", () => {
    socket.emit("join", { channelName: PRIVATE_CHANNEL, authSignature, apiKey: config.coindcxApiKey });
    events.onStatus("CONNECTED · JOINING PRIVATE CHANNEL");
  });
  socket.on("disconnect", () => events.onStatus("RECONNECTING"));
  socket.on("connect_error", (error: Error) => {
    const message = error?.message ?? String(error);
    console.error("CoinDCX private socket connection failed:", message);
    events.onStatus(`RECONNECTING · ${message}`);
  });
  socket.on("error", (error: Error) => console.error("CoinDCX private socket error:", error?.message ?? error));
  socket.on("balance-update", (response: { data?: unknown }) => { events.onStatus("AUTHENTICATED · PRIVATE CHANNEL ACTIVE"); events.onBalance(response?.data ?? response); });
  socket.on("order-update", (response: { data?: unknown }) => { events.onStatus("AUTHENTICATED · PRIVATE CHANNEL ACTIVE"); events.onOrder(response?.data ?? response); });
  socket.on("trade-update", (response: { data?: unknown }) => { events.onStatus("AUTHENTICATED · PRIVATE CHANNEL ACTIVE"); events.onTrade(response?.data ?? response); });
  return socket;
}
