/** The traffic generator: real-looking rushes and attacks against the demo shop. */
export { TRAFFIC_PATTERNS, isTrafficPattern, type TrafficPattern } from "@night-watch/shared";
export { RateLimiter, RequestBudget, Semaphore } from "./limiter.js";
export { DEFAULT_TARGET, parseOptions, type TrafficOptions } from "./options.js";
export { AddressPool, planWave, requestCount, type WavePlan } from "./patterns.js";
export { createRng, deriveSeed } from "./rng.js";
export { decideBudget, planRun, prepareRun, runTraffic, type PreparedRun } from "./run.js";
export { runWave, type WaveResult } from "./runner.js";
export { planSchedule } from "./schedule.js";
export { createPinnedFetch, isLoopbackAddress, resolveTarget } from "./target.js";
export { DEFAULT_TRUTH_DIR, TRUTH_FILE, appendTruth } from "./truth.js";
