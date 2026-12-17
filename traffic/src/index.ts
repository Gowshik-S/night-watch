/** Traffic patterns the traffic script will send to the demo shop (phase 2). */
export const TRAFFIC_PATTERNS = [
  "student-rush",
  "bot-flood",
  "scanner",
  "password-guessing",
  "quiet",
] as const;

export type TrafficPattern = (typeof TRAFFIC_PATTERNS)[number];

export function isTrafficPattern(value: string): value is TrafficPattern {
  return (TRAFFIC_PATTERNS as readonly string[]).includes(value);
}
