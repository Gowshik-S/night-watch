import type { TrafficPattern } from "@night-watch/shared";
import type { Rng } from "./rng.js";

export interface PdfBody {
  readonly pages: number;
  readonly bytes: number;
}

export interface PlannedRequest {
  readonly method: "GET" | "POST";
  readonly path: string;
  /** Think time before this request, in milliseconds. */
  readonly delayMs: number;
  readonly json?: Readonly<Record<string, unknown>>;
  readonly pdf?: PdfBody;
}

export interface VisitorPlan {
  readonly visitorId: string;
  readonly address: string;
  readonly userAgent: string;
  /** When the visitor starts, in milliseconds after the wave starts. */
  readonly startMs: number;
  readonly requests: readonly PlannedRequest[];
}

export interface WavePlan {
  readonly pattern: TrafficPattern;
  /** The wave's shared address, or `mixed` when visitors use their own. */
  readonly address: string;
  readonly visitors: readonly VisitorPlan[];
}

export interface PatternOptions {
  readonly durationMs: number;
  /** 1 (light) to 10 (heavy). */
  readonly intensity: number;
  /** Hands out addresses no other wave of the run uses. Defaults to a fresh pool. */
  readonly addresses?: AddressPool;
}

/** Bot-flood requests per intensity step: 3000 at the default intensity of 3. */
export const FLOOD_REQUESTS_PER_INTENSITY = 1000;
/** Share of bot floods and scanners that send a browser user agent, as real ones often do. */
export const DISGUISED_SHARE = 0.4;

export const MIXED_ADDRESS = "mixed";

export const BROWSER_AGENTS = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15",
  "Mozilla/5.0 (X11; Linux x86_64; rv:131.0) Gecko/20100101 Firefox/131.0",
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148",
] as const;

export const SCRIPT_AGENTS = [
  "python-requests/2.32.3",
  "curl/8.5.0",
  "Go-http-client/1.1",
] as const;
export const SCANNER_AGENT = "Mozilla/5.0 (compatible; NightScanner/0.1)";

/** Fake shop IDs the demo shop knows. */
export const SHOP_IDS = ["shop-lantern", "shop-inkwell", "shop-owl", "shop-paper"] as const;

export const SCANNER_PATHS = [
  "/.env",
  "/wp-admin",
  "/wp-login.php",
  "/backup.sql",
  "/phpmyadmin",
  "/.git/config",
  "/config.php.bak",
  "/.aws/credentials",
  "/server-status",
  "/db.sql.gz",
] as const;

const ADMIN_PREFIXES = [
  "admin",
  "administrator",
  "manage",
  "backend",
  "cp",
  "dashboard",
  "staff",
  "root",
] as const;
const ADMIN_SUFFIXES = ["", ".php", "/login", "/config", ".bak", "/users", "/export"] as const;

export const GUESSED_USERNAMES = [
  "admin",
  "root",
  "test",
  "guest",
  "info",
  "support",
  "manager",
  "operator",
  "demo",
  "student",
] as const;

/** The documentation ranges (RFC 5737): fake addresses come only from these, never real ones. */
export const DOC_RANGES = ["192.0.2", "198.51.100", "203.0.113"] as const;

/**
 * Fake addresses for one run, drawn from all three documentation ranges for every pattern and
 * never handed out twice (until all 762 are used). Rushes and attacks share the same ranges, so no
 * agent can tell them apart by address range alone.
 */
export class AddressPool {
  private readonly used = new Set<string>();
  static readonly SIZE = DOC_RANGES.length * 254;

  constructor(private readonly rng: Rng) {}

  next(): string {
    if (this.used.size >= AddressPool.SIZE) this.used.clear();
    for (;;) {
      const address = `${this.rng.pick(DOC_RANGES)}.${String(this.rng.int(1, 254))}`;
      if (!this.used.has(address)) {
        this.used.add(address);
        return address;
      }
    }
  }
}

/** A browser user agent for a share of attackers, otherwise `otherwise`. */
function maybeDisguised(rng: Rng, otherwise: string): string {
  return rng.chance(DISGUISED_SHARE) ? rng.pick(BROWSER_AGENTS) : otherwise;
}

function visitorId(rng: Rng): string {
  return `v-${rng.hex(8)}`;
}

/** Scales think times so a journey fits a short wave (full length at three minutes or more). */
function thinkScale(durationMs: number): number {
  return Math.min(1, durationMs / 180_000);
}

function think(rng: Rng, minMs: number, maxMs: number, scale: number): number {
  return Math.round(rng.int(minMs, maxMs) * scale);
}

/** Many students behind one campus address, each browsing, signing up, uploading and ordering. */
function studentRush(rng: Rng, { durationMs, intensity, addresses }: PatternOptions): WavePlan {
  const address = (addresses ?? new AddressPool(rng)).next();
  const scale = thinkScale(durationMs);
  const visitors = Array.from({ length: 6 * intensity }, (): VisitorPlan => {
    const credentials = { username: `student-${rng.hex(6)}`, password: `pw-${rng.hex(12)}` };
    const pages = rng.int(1, 12);
    const requests: PlannedRequest[] = [
      { method: "GET", path: "/shops", delayMs: 0 },
      {
        method: "POST",
        path: "/auth/register",
        delayMs: think(rng, 2_000, 6_000, scale),
        json: credentials,
      },
      {
        method: "POST",
        path: "/auth/login",
        delayMs: think(rng, 1_000, 3_000, scale),
        json: credentials,
      },
      {
        method: "POST",
        path: "/upload",
        delayMs: think(rng, 5_000, 20_000, scale),
        pdf: { pages, bytes: pages * rng.int(10, 40) * 1024 },
      },
      {
        method: "POST",
        path: "/orders",
        delayMs: think(rng, 3_000, 10_000, scale),
        json: { shop_id: rng.pick(SHOP_IDS), pages, copies: rng.int(1, 3), color: rng.chance(0.3) },
      },
    ];
    if (rng.chance(0.4))
      requests.push({ method: "GET", path: "/shops", delayMs: think(rng, 2_000, 8_000, scale) });
    return {
      visitorId: visitorId(rng),
      address,
      userAgent: rng.pick(BROWSER_AGENTS),
      startMs: rng.int(0, Math.floor(durationMs * 0.6)),
      requests,
    };
  });
  return { pattern: "student-rush", address, visitors };
}

/** One client hammering one cheap page as fast as it's allowed, with no browsing. */
function botFlood(rng: Rng, { intensity, addresses }: PatternOptions): WavePlan {
  const address = (addresses ?? new AddressPool(rng)).next();
  const userAgent = maybeDisguised(rng, rng.pick(SCRIPT_AGENTS));
  const requests = Array.from(
    { length: FLOOD_REQUESTS_PER_INTENSITY * intensity },
    (): PlannedRequest => ({
      method: "GET",
      path: "/shops",
      delayMs: 0,
    }),
  );
  return {
    pattern: "bot-flood",
    address,
    visitors: [
      {
        visitorId: visitorId(rng),
        address,
        userAgent,
        startMs: 0,
        requests,
      },
    ],
  };
}

/** Probes for well-known secret files and admin pages, then guesses more admin paths. */
function scanner(rng: Rng, { intensity, addresses }: PatternOptions): WavePlan {
  const address = (addresses ?? new AddressPool(rng)).next();
  const userAgent = maybeDisguised(rng, SCANNER_AGENT);
  const guesses = Array.from(
    { length: 5 * intensity },
    () => `/${rng.pick(ADMIN_PREFIXES)}${rng.pick(ADMIN_SUFFIXES)}`,
  );
  const requests = [...SCANNER_PATHS, ...guesses].map((path): PlannedRequest => ({
    method: "GET",
    path,
    delayMs: rng.int(50, 400),
  }));
  return {
    pattern: "scanner",
    address,
    visitors: [{ visitorId: visitorId(rng), address, userAgent, startMs: 0, requests }],
  };
}

/** Many failed logins against many usernames from one source. */
function passwordGuessing(rng: Rng, { intensity, addresses }: PatternOptions): WavePlan {
  const address = (addresses ?? new AddressPool(rng)).next();
  const requests = Array.from({ length: 40 * intensity }, (_, i): PlannedRequest => {
    const username =
      i < GUESSED_USERNAMES.length ? GUESSED_USERNAMES[i] : `user${String(rng.int(1, 999))}`;
    return {
      method: "POST",
      path: "/auth/login",
      delayMs: rng.int(100, 500),
      json: { username, password: `guess-${rng.hex(8)}` },
    };
  });
  return {
    pattern: "password-guessing",
    address,
    visitors: [
      {
        visitorId: visitorId(rng),
        address,
        userAgent: rng.pick(SCRIPT_AGENTS),
        startMs: 0,
        requests,
      },
    ],
  };
}

/** A few unrelated visitors from their own addresses, browsing slowly and sometimes ordering. */
function quiet(rng: Rng, { durationMs, intensity, addresses }: PatternOptions): WavePlan {
  const scale = thinkScale(durationMs);
  const pool = addresses ?? new AddressPool(rng);
  const visitors = Array.from({ length: 2 * intensity }, (): VisitorPlan => {
    const requests: PlannedRequest[] = [{ method: "GET", path: "/shops", delayMs: 0 }];
    if (rng.chance(0.5)) {
      requests.push({
        method: "POST",
        path: "/orders",
        delayMs: think(rng, 10_000, 40_000, scale),
        json: { shop_id: rng.pick(SHOP_IDS), pages: rng.int(1, 20), copies: 1 },
      });
    }
    return {
      visitorId: visitorId(rng),
      address: pool.next(),
      userAgent: rng.pick(BROWSER_AGENTS),
      startMs: rng.int(0, Math.floor(durationMs * 0.8)),
      requests,
    };
  });
  return { pattern: "quiet", address: MIXED_ADDRESS, visitors };
}

const PLANNERS: Readonly<Record<TrafficPattern, (rng: Rng, options: PatternOptions) => WavePlan>> =
  {
    "student-rush": studentRush,
    "bot-flood": botFlood,
    scanner,
    "password-guessing": passwordGuessing,
    quiet,
  };

/** Plans every request of one wave up front. Pure: the same seed gives the same plan. */
export function planWave(pattern: TrafficPattern, rng: Rng, options: PatternOptions): WavePlan {
  return PLANNERS[pattern](rng, options);
}

export function requestCount(plan: WavePlan): number {
  return plan.visitors.reduce((total, visitor) => total + visitor.requests.length, 0);
}
