import { z } from "zod";
import { inTransaction, type Db } from "../db/database.js";
import { appendEvent } from "../db/events.js";
import { FINAL_FIX_STATUSES, FIX_STATUSES, FIX_STEP_KINDS } from "../db/migration-006-fixes.js";

export type FixStatus = (typeof FIX_STATUSES)[number];
export type FixStepKind = (typeof FIX_STEP_KINDS)[number];
export type FixStepStatus = "starting" | "done" | "failed";
export type Detail = Record<string, unknown>;

export interface Fix {
  readonly id: number;
  readonly incidentId: number;
  readonly decisionId: number;
  readonly weakness: string;
  readonly endpoint: string | null;
  readonly branch: string;
  readonly worktree: string;
  readonly status: FixStatus;
  readonly tirionRuns: number;
  readonly vortex: string | null;
  readonly tirionSession: string | null;
  readonly tirionOutcome: string | null;
  readonly costUsd: number | null;
  readonly commitSha: string | null;
  readonly prUrl: string | null;
  readonly qualityGate: string | null;
  readonly failure: string | null;
}

export interface FixStep {
  readonly key: string;
  readonly kind: FixStepKind;
  readonly status: FixStepStatus;
  readonly detail: Detail;
  readonly createdAtMs: number;
}

/** A `request_fix` decision that has no fix row yet. */
export interface FixRequestRow {
  readonly incidentId: number;
  readonly decisionId: number;
  readonly weakness: string;
  readonly endpoint: string | null;
}

const fixRow = z.object({
  id: z.number(),
  incident_id: z.number(),
  decision_id: z.number(),
  weakness: z.string(),
  endpoint: z.string().nullable(),
  branch: z.string(),
  worktree: z.string(),
  status: z.enum(FIX_STATUSES),
  tirion_runs: z.number(),
  vortex: z.string().nullable(),
  tirion_session: z.string().nullable(),
  tirion_outcome: z.string().nullable(),
  cost_usd: z.number().nullable(),
  commit_sha: z.string().nullable(),
  pr_url: z.string().nullable(),
  quality_gate: z.string().nullable(),
  failure: z.string().nullable(),
});

const stepRow = z.object({
  step_key: z.string(),
  kind: z.enum(FIX_STEP_KINDS),
  status: z.enum(["starting", "done", "failed"]),
  detail: z.string(),
  created_at_ms: z.number(),
});

const detailSchema = z.record(z.string(), z.unknown());

function toFix(raw: unknown): Fix {
  const r = fixRow.parse(raw);
  return {
    id: r.id,
    incidentId: r.incident_id,
    decisionId: r.decision_id,
    weakness: r.weakness,
    endpoint: r.endpoint,
    branch: r.branch,
    worktree: r.worktree,
    status: r.status,
    tirionRuns: r.tirion_runs,
    vortex: r.vortex,
    tirionSession: r.tirion_session,
    tirionOutcome: r.tirion_outcome,
    costUsd: r.cost_usd,
    commitSha: r.commit_sha,
    prUrl: r.pr_url,
    qualityGate: r.quality_gate,
    failure: r.failure,
  };
}

function toStep(raw: unknown): FixStep {
  const r = stepRow.parse(raw);
  return {
    key: r.step_key,
    kind: r.kind,
    status: r.status,
    detail: detailSchema.parse(JSON.parse(r.detail)),
    createdAtMs: r.created_at_ms,
  };
}

export function isFinal(status: FixStatus): boolean {
  return (FINAL_FIX_STATUSES as readonly string[]).includes(status);
}

/** `request_fix` decisions (from their `fix_requested` events) whose incident has no fix yet. */
export function pendingFixRequests(db: Db): FixRequestRow[] {
  const rows = db
    .prepare(
      `SELECT e.incident_id AS incident_id, e.data AS data FROM events e
       WHERE e.type = 'fix_requested' AND e.incident_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM fixes f WHERE f.incident_id = e.incident_id)
       ORDER BY e.id`,
    )
    .all();
  const seen = new Set<number>();
  const requests: FixRequestRow[] = [];
  for (const row of rows) {
    const parsed = z.object({ incident_id: z.number(), data: z.string() }).parse(row);
    const data = z
      .object({ decision_id: z.number(), weakness: z.string(), endpoint: z.string().nullable() })
      .safeParse(JSON.parse(parsed.data));
    if (!data.success || seen.has(parsed.incident_id)) continue;
    seen.add(parsed.incident_id);
    requests.push({
      incidentId: parsed.incident_id,
      decisionId: data.data.decision_id,
      weakness: data.data.weakness,
      endpoint: data.data.endpoint,
    });
  }
  return requests;
}

export interface NewFix extends FixRequestRow {
  readonly branch: string;
  readonly worktree: string;
}

/** The incident's fix, created `queued` if there is none yet (one per incident, never twice). */
export function ensureFix(db: Db, fix: NewFix, nowMs: number): Fix {
  return inTransaction(db, () => {
    const result = db
      .prepare(
        `INSERT INTO fixes (incident_id, decision_id, weakness, endpoint, branch, worktree, status,
           created_at_ms, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?) ON CONFLICT (incident_id) DO NOTHING`,
      )
      .run(
        fix.incidentId,
        fix.decisionId,
        fix.weakness,
        fix.endpoint,
        fix.branch,
        fix.worktree,
        nowMs,
        new Date(nowMs).toISOString(),
      );
    const created = toFix(
      db.prepare("SELECT * FROM fixes WHERE incident_id = ?").get(fix.incidentId),
    );
    if (result.changes > 0)
      appendEvent(
        db,
        {
          type: "fix_queued",
          incidentId: fix.incidentId,
          data: { fix_id: created.id, branch: fix.branch, weakness: fix.weakness },
        },
        nowMs,
      );
    return created;
  });
}

export function requireFix(db: Db, id: number): Fix {
  const row = db.prepare("SELECT * FROM fixes WHERE id = ?").get(id);
  if (row === undefined) throw new Error(`fix ${String(id)} does not exist`);
  return toFix(row);
}

/** The incident's fix, if it has one (one per incident). */
export function fixForIncident(db: Db, incidentId: number): Fix | undefined {
  const row = db.prepare("SELECT * FROM fixes WHERE incident_id = ?").get(incidentId);
  return row === undefined ? undefined : toFix(row);
}

export function listFixes(db: Db): Fix[] {
  return db.prepare("SELECT * FROM fixes ORDER BY id").all().map(toFix);
}

/** Fixes a crash (or a cap) left unfinished. */
export function unfinishedFixes(db: Db): Fix[] {
  return db
    .prepare(
      `SELECT * FROM fixes WHERE status IN ('queued', 'running')
         OR (status = 'pr_open' AND quality_gate IS NULL) ORDER BY id`,
    )
    .all()
    .map(toFix);
}

export interface FixPatch {
  readonly status?: FixStatus;
  readonly vortex?: string;
  readonly tirionSession?: string | null;
  readonly tirionOutcome?: string;
  readonly addCostUsd?: number;
  readonly addTirionRun?: boolean;
  readonly commitSha?: string;
  readonly prUrl?: string;
  readonly qualityGate?: string;
  readonly failure?: string | null;
}

/** Updates the fix's current state (its history goes to `events`). */
export function updateFix(db: Db, id: number, patch: FixPatch, nowMs: number): Fix {
  const current = requireFix(db, id);
  db.prepare(
    `UPDATE fixes SET status = ?, vortex = ?, tirion_session = ?, tirion_outcome = ?, cost_usd = ?,
       tirion_runs = ?, commit_sha = ?, pr_url = ?, quality_gate = ?, failure = ?, updated_at = ?
     WHERE id = ?`,
  ).run(
    patch.status ?? current.status,
    patch.vortex ?? current.vortex,
    patch.tirionSession === undefined ? current.tirionSession : patch.tirionSession,
    patch.tirionOutcome ?? current.tirionOutcome,
    patch.addCostUsd === undefined ? current.costUsd : (current.costUsd ?? 0) + patch.addCostUsd,
    current.tirionRuns + (patch.addTirionRun === true ? 1 : 0),
    patch.commitSha ?? current.commitSha,
    patch.prUrl ?? current.prUrl,
    patch.qualityGate ?? current.qualityGate,
    patch.failure === undefined ? current.failure : patch.failure,
    new Date(nowMs).toISOString(),
    id,
  );
  return requireFix(db, id);
}

export function getStep(db: Db, fixId: number, key: string): FixStep | undefined {
  const row = db
    .prepare("SELECT * FROM fix_steps WHERE fix_id = ? AND step_key = ?")
    .get(fixId, key);
  return row === undefined ? undefined : toStep(row);
}

export function listSteps(db: Db, fixId: number): FixStep[] {
  return db.prepare("SELECT * FROM fix_steps WHERE fix_id = ? ORDER BY id").all(fixId).map(toStep);
}

/**
 * Records `starting` for a step (in one transaction with its event). A step already `done` is left
 * alone and returned, so the caller skips it; a `starting` or `failed` one is marked `starting`
 * again with the new detail merged in.
 */
export function startStep(
  db: Db,
  fix: Fix,
  key: string,
  kind: FixStepKind,
  detail: Detail,
  nowMs: number,
): FixStep {
  return inTransaction(db, () => {
    const existing = getStep(db, fix.id, key);
    if (existing?.status === "done") return existing;
    const merged = { ...(existing?.detail ?? {}), ...detail };
    db.prepare(
      `INSERT INTO fix_steps (fix_id, step_key, kind, status, detail, created_at_ms, updated_at)
       VALUES (?, ?, ?, 'starting', ?, ?, ?)
       ON CONFLICT (fix_id, step_key) DO UPDATE SET status = 'starting', detail = excluded.detail,
         updated_at = excluded.updated_at`,
    ).run(fix.id, key, kind, JSON.stringify(merged), nowMs, new Date(nowMs).toISOString());
    appendEvent(
      db,
      {
        type: "fix_step_starting",
        incidentId: fix.incidentId,
        data: { fix_id: fix.id, step: key, retry: existing !== undefined },
      },
      nowMs,
    );
    const step = getStep(db, fix.id, key);
    if (step === undefined) throw new Error(`fix step ${key} was not recorded`);
    return step;
  });
}

/** Adds to a running step's detail (such as Tirion's session ID as soon as it is known). */
export function noteStep(db: Db, fixId: number, key: string, detail: Detail, nowMs: number): void {
  inTransaction(db, () => {
    const existing = getStep(db, fixId, key);
    if (existing === undefined) return;
    db.prepare(
      "UPDATE fix_steps SET detail = ?, updated_at = ? WHERE fix_id = ? AND step_key = ?",
    ).run(
      JSON.stringify({ ...existing.detail, ...detail }),
      new Date(nowMs).toISOString(),
      fixId,
      key,
    );
  });
}

/** Records how a step ended, with its event, in one transaction. */
export function finishStep(
  db: Db,
  fix: Fix,
  key: string,
  status: "done" | "failed",
  detail: Detail,
  nowMs: number,
): FixStep {
  return inTransaction(db, () => {
    const existing = getStep(db, fix.id, key);
    if (existing === undefined) throw new Error(`fix step ${key} was never started`);
    const merged = { ...existing.detail, ...detail };
    db.prepare(
      "UPDATE fix_steps SET status = ?, detail = ?, updated_at = ? WHERE fix_id = ? AND step_key = ?",
    ).run(status, JSON.stringify(merged), new Date(nowMs).toISOString(), fix.id, key);
    appendEvent(
      db,
      {
        type: status === "done" ? "fix_step_done" : "fix_step_failed",
        incidentId: fix.incidentId,
        data: { fix_id: fix.id, step: key, ...summaryOf(merged) },
      },
      nowMs,
    );
    return { ...existing, status, detail: merged };
  });
}

/** Small scalar fields only, so events stay short (outputs live in the step's detail). */
function summaryOf(detail: Detail): Detail {
  return Object.fromEntries(
    Object.entries(detail).filter(
      ([, v]) =>
        typeof v === "number" ||
        typeof v === "boolean" ||
        (typeof v === "string" && v.length <= 200),
    ),
  );
}

/**
 * Tirion processes started since `sinceMs` (the per-night cap counts these): every start of a
 * `tirion-<n>` step, so a run resumed after a crash or a shutdown counts again.
 */
export function tirionRunsSince(db: Db, sinceMs: number): number {
  const row = z.object({ n: z.number() }).parse(
    db
      .prepare(
        `SELECT count(*) AS n FROM events WHERE type = 'fix_step_starting' AND created_at_ms >= ?
           AND json_extract(data, '$.step') LIKE 'tirion-%'`,
      )
      .get(sinceMs),
  );
  return row.n;
}
