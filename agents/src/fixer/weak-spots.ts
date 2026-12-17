/**
 * The demo shop's known weak spots: real, documented gaps an attack can reveal (see
 * docs/06-phase-fixer-judge.md, "Known weak spots in the demo shop"). The Fixer only works on these.
 */
export const WEAK_SPOT_IDS = ["login_lockout", "register_limit", "upload_quota"] as const;
export type WeakSpotId = (typeof WEAK_SPOT_IDS)[number];

export interface WeakSpot {
  readonly id: WeakSpotId;
  readonly title: string;
  readonly endpoint: string;
  readonly description: string;
  /** Files a fix most likely touches, relative to the repository root. */
  readonly files: readonly string[];
  /** What the fix must achieve, in plain words for Tirion's task file. */
  readonly goal: string;
}

export const WEAK_SPOTS: Readonly<Record<WeakSpotId, WeakSpot>> = {
  login_lockout: {
    id: "login_lockout",
    title: "no failed-login lockout on /auth/login",
    endpoint: "/auth/login",
    description:
      "POST /auth/login answers every guess with 401 for as long as the caller keeps trying. There is no per-account or per-visitor limit on failed logins, so password guessing never slows down.",
    files: ["demo-shop/src/routes.ts", "demo-shop/src/users.ts", "demo-shop/src/app.test.ts"],
    goal: "After a small number of failed logins for one account (or from one visitor) within a short window, further attempts get 429 (with retry-after) until the window passes. A correct login from a normal user who mistyped once or twice must still work, and successful logins never count.",
  },
  register_limit: {
    id: "register_limit",
    title: "no per-visitor limit on /auth/register",
    endpoint: "/auth/register",
    description:
      "POST /auth/register creates an account for every request. One visitor can create accounts without limit (the store only drops the oldest when full).",
    files: ["demo-shop/src/routes.ts", "demo-shop/src/users.ts", "demo-shop/src/app.test.ts"],
    goal: "One visitor may create only a few accounts within a window; more get 429 (with retry-after). Many different visitors each registering once (a class signing up together) must all still succeed.",
  },
  upload_quota: {
    id: "upload_quota",
    title: "no per-visitor upload quota on /upload",
    endpoint: "/upload",
    description:
      "POST /upload accepts files right up to the size limit, as often as a visitor sends them. Only a global concurrency cap exists, so one visitor can keep the expensive processing busy all night.",
    files: ["demo-shop/src/routes.ts", "demo-shop/src/config.ts", "demo-shop/src/app.test.ts"],
    goal: "Each visitor gets an upload quota (count and/or bytes) per window; uploads past it get 429 (with retry-after) before the body is processed. A student uploading a handful of files must still succeed.",
  },
};

/** The weak spot an incident points at, from the Commander's fix request. */
export function weakSpotFor(weakness: string, endpoint: string | null): WeakSpot | undefined {
  if (weakness === "password_guessing") return WEAK_SPOTS.login_lockout;
  if (weakness !== "unlimited_endpoint_flood") return undefined;
  if (endpoint === "/auth/register") return WEAK_SPOTS.register_limit;
  if (endpoint === "/upload") return WEAK_SPOTS.upload_quota;
  if (endpoint === "/auth/login") return WEAK_SPOTS.login_lockout;
  return undefined;
}
