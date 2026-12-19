import { createHash, randomBytes, randomInt } from "node:crypto";
import { readFileSync } from "node:fs";
import { buildFakePdf, type RequestLogLine } from "@night-watch/shared";
import type { IncidentSignals } from "../sentinel/signals.js";
import type { WeakSpot } from "./weak-spots.js";

/** Statuses that mean "the shop refused this visitor" (a limit, a lockout, a quota). */
export const REFUSED_STATUSES: readonly number[] = [403, 413, 423, 429];

export type ReplayBody =
  | { readonly kind: "none" }
  | { readonly kind: "login"; readonly username: string; readonly correct: boolean }
  | { readonly kind: "register"; readonly username: string }
  | { readonly kind: "pdf"; readonly bytes: number }
  | { readonly kind: "order" };

/** Who a replayed request claims to come from. */
export interface Identity {
  readonly visitorId: string;
  readonly address: string;
  readonly userAgent: string;
}

export interface ReplayRequest extends Identity {
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly body: ReplayBody;
  /** The recorded status, when the request comes from a recording. */
  readonly recordedStatus?: number;
}

export interface ReplayResponse {
  readonly request: ReplayRequest;
  readonly status: number;
}

const clamp = (n: number, min: number, max: number): number => Math.min(Math.max(n, min), max);

/** A short, stable account name for a visitor (the shop allows 3-32 of a-z 0-9 _ . -). */
export function usernameFor(visitorId: string): string {
  return `u-${createHash("sha256").update(visitorId).digest("hex").slice(0, 12)}`;
}

/** A throwaway per-visitor passphrase for replayed fake accounts (derived, never a real one). */
function passphraseFor(username: string, correct: boolean): string {
  const salt = correct ? "replay-ok" : "replay-guess";
  return createHash("sha256").update(`${salt}:${username}`).digest("hex").slice(0, 24);
}

/** Documentation address ranges (RFC 5737): never a real visitor's address. */
const TEST_NETS = ["192.0.2", "198.51.100", "203.0.113"] as const;

const BROWSERS: readonly ((a: number, b: number) => string)[] = [
  (a, b) =>
    `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${String(a)}.0.${String(b)}.0 Safari/537.36`,
  (a, b) =>
    `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_${String(b % 8)}) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/${String(a - 110)}.0 Safari/605.1.15`,
  (a) => `Mozilla/5.0 (X11; Linux x86_64; rv:${String(a)}.0) Gecko/20100101 Firefox/${String(a)}.0`,
  (a, b) =>
    `Mozilla/5.0 (Linux; Android 14; Pixel ${String(6 + (b % 3))}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${String(a)}.0.0.0 Mobile Safari/537.36`,
];

/**
 * A fresh random visitor for one Judge run: visitor id, documentation-range address and a browser
 * user agent, none of them constant or taken from a recording Tirion can read, so a fix cannot
 * special-case the replay.
 */
export function randomIdentity(): Identity {
  const browser = BROWSERS[randomInt(BROWSERS.length)] ?? BROWSERS[0];
  return {
    visitorId: `v-${randomBytes(6).toString("hex")}`,
    address: `${TEST_NETS[randomInt(TEST_NETS.length)] ?? TEST_NETS[0]}.${String(randomInt(1, 255))}`,
    userAgent: browser?.(randomInt(118, 132), randomInt(1000, 7000)) ?? "",
  };
}

/** The attack's two visitors: the attacker and (for the login lockout) the victim. */
export interface AttackIdentities {
  readonly attacker: Identity;
  readonly victim: Identity;
}

/**
 * The incident's attack, replayed from its recorded numbers (never from attacker-typed strings):
 * the same kind of request, from one visitor, as many times as the incident counted (20 to 120).
 * The setup requests (the victim's own account) come first. Every run gets new random identities
 * unless `ids` gives them.
 */
export function attackPlan(
  spot: WeakSpot,
  signals: IncidentSignals,
  ids?: AttackIdentities,
): {
  setup: ReplayRequest[];
  attack: ReplayRequest[];
} {
  const { attacker, victim } = ids ?? { attacker: randomIdentity(), victim: randomIdentity() };
  const victimName = usernameFor(victim.visitorId);
  switch (spot.id) {
    case "login_lockout": {
      const count = clamp(signals.failed_logins || signals.login_attempts, 20, 120);
      return {
        setup: [
          {
            ...victim,
            method: "POST",
            path: "/auth/register",
            body: { kind: "register", username: victimName },
          },
        ],
        attack: Array.from({ length: count }, () => ({
          ...attacker,
          method: "POST" as const,
          path: "/auth/login",
          body: { kind: "login" as const, username: victimName, correct: false },
        })),
      };
    }
    case "register_limit": {
      const count = clamp(signals.path_mix.account || signals.requests, 20, 120);
      return {
        setup: [],
        attack: Array.from({ length: count }, (_, i) => ({
          ...attacker,
          method: "POST" as const,
          path: "/auth/register",
          body: {
            kind: "register" as const,
            username: usernameFor(`${attacker.visitorId}:${String(i)}`),
          },
        })),
      };
    }
    case "upload_quota": {
      const count = clamp(signals.path_mix.upload || signals.requests, 20, 120);
      const average = signals.requests > 0 ? signals.req_bytes / signals.requests : 0;
      const bytes = clamp(Math.round(average), 1024, 256 * 1024);
      return {
        setup: [],
        attack: Array.from({ length: count }, () => ({
          ...attacker,
          method: "POST" as const,
          path: "/upload",
          body: { kind: "pdf" as const, bytes },
        })),
      };
    }
  }
}

/** The attack counts as stopped when the shop refuses the attacker by the end of the replay. */
export function attackStopped(responses: readonly ReplayResponse[]): {
  stopped: boolean;
  summary: string;
} {
  const refused = responses.filter((r) => REFUSED_STATUSES.includes(r.status)).length;
  const last = responses.at(-1);
  const stopped = last !== undefined && REFUSED_STATUSES.includes(last.status);
  const firstRefused = responses.findIndex((r) => REFUSED_STATUSES.includes(r.status));
  return {
    stopped,
    summary: `${String(responses.length)} attack requests: ${String(refused)} refused${
      firstRefused === -1 ? "" : ` (first at request ${String(firstRefused + 1)})`
    }, last status ${String(last?.status ?? "none")}`,
  };
}

const RUSH_PATHS = new Set(["/shops", "/auth/register", "/auth/login", "/upload", "/orders"]);

/**
 * Maps each recorded visitor to a fresh random identity, consistently within one run: the same
 * recorded visitor is the same new visitor, and visitors that shared an address still share one
 * (new and random too).
 */
export function rushIdentities(): (
  line: Pick<RequestLogLine, "visitor_id" | "address">,
) => Identity {
  const visitors = new Map<string, Identity>();
  const addresses = new Map<string, string>();
  return (line) => {
    const known = visitors.get(line.visitor_id);
    if (known !== undefined) return known;
    const fresh = randomIdentity();
    const address = addresses.get(line.address) ?? fresh.address;
    addresses.set(line.address, address);
    const identity = { ...fresh, address };
    visitors.set(line.visitor_id, identity);
    return identity;
  };
}

/**
 * A recorded student rush (request-log lines) as replayable requests, in recorded order, under new
 * random identities (never the recording's visitor ids or addresses).
 */
export function rushPlan(
  lines: readonly RequestLogLine[],
  identityFor: ReturnType<typeof rushIdentities> = rushIdentities(),
): ReplayRequest[] {
  const plan: ReplayRequest[] = [];
  for (const line of lines) {
    if (!RUSH_PATHS.has(line.path) || (line.method !== "GET" && line.method !== "POST")) continue;
    const identity = identityFor(line);
    const base = {
      ...identity,
      method: line.method,
      path: line.path,
      recordedStatus: line.status,
    } as const;
    const username = usernameFor(identity.visitorId);
    let body: ReplayBody = { kind: "none" };
    if (line.path === "/auth/register") body = { kind: "register", username };
    else if (line.path === "/auth/login")
      body = { kind: "login", username, correct: line.status < 400 };
    else if (line.path === "/upload")
      body = { kind: "pdf", bytes: clamp(line.req_bytes, 1024, 512 * 1024) };
    else if (line.path === "/orders") body = { kind: "order" };
    plan.push({ ...base, body });
  }
  return plan;
}

/** Reads a request-log recording (JSON lines). */
export function readRecording(path: string): RequestLogLine[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as RequestLogLine);
}

/**
 * The rush still gets through when every request that succeeded in the recording succeeds again,
 * and no student is refused.
 */
export function rushPassed(responses: readonly ReplayResponse[]): {
  passed: boolean;
  summary: string;
} {
  const refused = responses.filter((r) => REFUSED_STATUSES.includes(r.status));
  const broken = responses.filter(
    (r) =>
      r.request.recordedStatus !== undefined &&
      r.request.recordedStatus < 400 &&
      (r.status < 200 || r.status >= 300),
  );
  const visitors = new Set(responses.map((r) => r.request.visitorId)).size;
  const passed = refused.length === 0 && broken.length === 0 && responses.length > 0;
  const example = broken[0] ?? refused[0];
  return {
    passed,
    summary: `${String(responses.length)} rush requests from ${String(visitors)} students: ${String(
      broken.length,
    )} failed that had succeeded, ${String(refused.length)} refused${
      example === undefined
        ? ""
        : ` (e.g. ${example.request.method} ${example.request.path} -> ${String(example.status)})`
    }`,
  };
}

function bodyFor(body: ReplayBody, shopId: string): { payload?: Buffer | string; type?: string } {
  switch (body.kind) {
    case "none":
      return {};
    case "register":
      return {
        payload: JSON.stringify({
          username: body.username,
          password: passphraseFor(body.username, true),
        }),
        type: "application/json",
      };
    case "login":
      return {
        payload: JSON.stringify({
          username: body.username,
          password: passphraseFor(body.username, body.correct),
        }),
        type: "application/json",
      };
    case "pdf":
      return { payload: buildFakePdf(2, body.bytes), type: "application/pdf" };
    case "order":
      return {
        payload: JSON.stringify({ shop_id: shopId, pages: 4, copies: 1 }),
        type: "application/json",
      };
  }
}

export interface ReplayerOptions {
  readonly sleep?: (ms: number) => Promise<unknown>;
  /** The whole Judge's deadline: aborting it stops every request. */
  readonly signal?: AbortSignal;
  /** Each request's own limit (default 10 s): a shop that never answers cannot hang the Judge. */
  readonly requestTimeoutMs?: number;
}

/** Sends replay requests to a running shop. A 503 (the shop's own busy guard) is retried briefly. */
export class Replayer {
  private shopId: string | undefined;
  private readonly sleep: (ms: number) => Promise<unknown>;

  constructor(
    private readonly baseUrl: string,
    private readonly options: ReplayerOptions = {},
  ) {
    this.sleep =
      options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /** One request's abort signal: its own timeout, and the Judge's deadline. */
  private signal(): AbortSignal {
    const own = AbortSignal.timeout(this.options.requestTimeoutMs ?? 10_000);
    return this.options.signal === undefined ? own : AbortSignal.any([own, this.options.signal]);
  }

  private async firstShopId(): Promise<string> {
    if (this.shopId !== undefined) return this.shopId;
    try {
      const { visitorId, address, userAgent } = randomIdentity();
      const response = await fetch(new URL("/shops", this.baseUrl), {
        headers: { "x-visitor-id": visitorId, "x-address-group": address, "user-agent": userAgent },
        signal: this.signal(),
      });
      const data = (await response.json()) as { shops?: { id?: unknown }[] };
      const id = data.shops?.[0]?.id;
      this.shopId = typeof id === "string" ? id : "shop-1";
    } catch {
      this.shopId = "shop-1";
    }
    return this.shopId;
  }

  async send(request: ReplayRequest): Promise<ReplayResponse> {
    const { payload, type } = bodyFor(request.body, await this.firstShopId());
    for (let attempt = 0; ; attempt += 1) {
      const signal = this.signal();
      const response = await fetch(new URL(request.path, this.baseUrl), {
        method: request.method,
        headers: {
          "x-visitor-id": request.visitorId,
          "x-address-group": request.address,
          "user-agent": request.userAgent,
          ...(type === undefined ? {} : { "content-type": type }),
        },
        ...(payload === undefined ? {} : { body: payload }),
        signal,
      });
      await response.arrayBuffer();
      if (response.status !== 503 || attempt >= 5) return { request, status: response.status };
      await this.sleep(100 * (attempt + 1));
    }
  }

  /** In order, one at a time (an attack from one visitor). */
  async sequence(requests: readonly ReplayRequest[]): Promise<ReplayResponse[]> {
    const responses: ReplayResponse[] = [];
    for (const request of requests) responses.push(await this.send(request));
    return responses;
  }

  /** Each visitor's requests in order, up to `concurrency` visitors at once (a rush). */
  async byVisitor(requests: readonly ReplayRequest[], concurrency = 4): Promise<ReplayResponse[]> {
    const groups = new Map<string, ReplayRequest[]>();
    for (const request of requests) {
      const group = groups.get(request.visitorId) ?? [];
      group.push(request);
      groups.set(request.visitorId, group);
    }
    const queue = [...groups.values()];
    const responses: ReplayResponse[] = [];
    const worker = async (): Promise<void> => {
      for (let group = queue.shift(); group !== undefined; group = queue.shift())
        responses.push(...(await this.sequence(group)));
    };
    await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
    return responses;
  }
}
