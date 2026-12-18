/** The fake admin app attackers are sent to. It runs in its own locked-down container (phase 5). */
export const SERVICE_NAME = "trap";
export const DEFAULT_PORT = 3001;

export { buildTrapApp, type TrapAppOptions } from "./app.js";
export { MAX_TARPIT_MS, readTrapConfig, tarpitDelay, type TrapConfig } from "./config.js";
export { fakeAnswer, fakeOrders, fakeUsers } from "./fake-admin.js";
export { TrapLog } from "./trap-log.js";
export { start, type RunningTrap } from "./main.js";
