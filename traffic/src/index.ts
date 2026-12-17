/** The traffic generator: real-looking rushes and attacks against the demo shop. */
export { TRAFFIC_PATTERNS, isTrafficPattern, type TrafficPattern } from "@night-watch/shared";
export { RateLimiter, RequestBudget, Semaphore } from "./limiter.js";
export { isLocalTarget, parseOptions, type TrafficOptions } from "./options.js";
export { planWave, requestCount, type WavePlan } from "./patterns.js";
export { createRng, deriveSeed } from "./rng.js";
export { planRun, runTraffic } from "./run.js";
export { runWave, type WaveResult } from "./runner.js";
export { planSchedule } from "./schedule.js";
export { TRUTH_FILE, appendTruth } from "./truth.js";
