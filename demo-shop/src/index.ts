/**
 * The QuillPrint test copy, the demo store the agents guard: server-rendered pages and a JSON API on fake data, a
 * JSON request log, an internal limits API and a public mode for running behind Caddy.
 */
export const SERVICE_NAME = "demo-shop";
export const DEFAULT_PORT = 3000;

export { buildShopApp, type ShopAppDeps } from "./app.js";
export { readConfig, type ShopConfig } from "./config.js";
export { DecoyKeyStore } from "./decoy-keys.js";
export { buildInternalApp } from "./internal.js";
export { TrapProxy } from "./trap-proxy.js";
export { LimitStore } from "./limits.js";
export { PublicMode } from "./public-mode.js";
export { RequestLogWriter, type LogFs, type LogHealth } from "./request-log.js";
export { newBootId, startShop, type RunningShop } from "./server.js";
export { UserStore } from "./users.js";
