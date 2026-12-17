/** The demo print shop the agents guard: fake data, a JSON request log and an internal limits API. */
export const SERVICE_NAME = "demo-shop";
export const DEFAULT_PORT = 3000;

export { buildShopApp, type ShopAppDeps } from "./app.js";
export { readConfig, type ShopConfig } from "./config.js";
export { DecoyKeyStore } from "./decoy-keys.js";
export { buildInternalApp } from "./internal.js";
export { TrapProxy } from "./trap-proxy.js";
export { LimitStore } from "./limits.js";
export { RequestLogWriter, type LogFs, type LogHealth } from "./request-log.js";
export { newBootId, startShop, type RunningShop } from "./server.js";
export { UserStore } from "./users.js";
