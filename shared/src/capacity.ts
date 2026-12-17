/**
 * Traffic caps and the request-log retention sized from them. The traffic generator enforces the
 * caps; the demo shop's default retention must hold a whole night at the hard cap, so Sentinel never
 * loses a segment it hasn't read yet.
 */

/** Default global requests per second of the traffic generator. */
export const TRAFFIC_DEFAULT_MAX_RPS = 50;
/** The highest `--max-rps` the traffic generator accepts. */
export const TRAFFIC_HARD_MAX_RPS = 100;
/** The longest night the retention is sized for. */
export const NIGHT_HOURS = 6;
/**
 * Bytes budgeted per request-log line. Lines from the traffic generator are 300-400 bytes (paths are
 * short); 512 leaves headroom. A request with a very long path can be up to about 2.5 KiB.
 */
export const LOG_LINE_BUDGET_BYTES = 512;

/** Request-log bytes a night at `rps` produces. */
export function nightLogBytes(rps = TRAFFIC_HARD_MAX_RPS, hours = NIGHT_HOURS): number {
  return rps * hours * 60 * 60 * LOG_LINE_BUDGET_BYTES;
}

/** Default request-log segment size and how many segments the demo shop keeps. */
export const DEFAULT_LOG_SEGMENT_BYTES = 64 * 1024 * 1024;
export const DEFAULT_LOG_SEGMENTS_KEPT = Math.ceil(nightLogBytes() / DEFAULT_LOG_SEGMENT_BYTES) + 4;
