import type { Db } from "./db/database.js";
import { appendEvent } from "./db/events.js";
import { pendingIncidents, setIncidentStatus } from "./db/incidents.js";
import type { DecoyKeyRotator } from "./responder/decoy-rotator.js";
import type { Responder } from "./responder/responder.js";
import type { PollResult, Sentinel } from "./sentinel/sentinel.js";
import type { TrapReader } from "./sentinel/trap-reader.js";
import type { IncidentRunResult } from "./workflow/runner.js";

export interface Logger {
  info(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export const silentLogger: Logger = { info: () => undefined, error: () => undefined };

/** A JSON-lines logger on stdout/stderr. */
export const jsonLogger: Logger = {
  info: (message, fields) => {
    process.stdout.write(
      `${JSON.stringify({ ts: new Date().toISOString(), level: "info", message, ...fields })}\n`,
    );
  },
  error: (message, fields) => {
    process.stderr.write(
      `${JSON.stringify({ ts: new Date().toISOString(), level: "error", message, ...fields })}\n`,
    );
  },
};

export interface NightWatchDeps {
  readonly db: Db;
  readonly sentinel: Sentinel;
  readonly responder: Responder;
  readonly runIncident: (incidentId: number) => Promise<IncidentRunResult>;
  /** Most incident workflows running at once. */
  readonly concurrency: number;
  readonly reanalyseAfterMs: number;
  /** A workflow that fails this many times leaves its incident for the morning report. */
  readonly maxAttempts?: number;
  readonly now?: () => number;
  readonly logger?: Logger;
  /** Phase 5: copies trap.jsonl into SQLite on every tick. */
  readonly trapReader?: TrapReader | undefined;
  /** Phase 5: keeps the demo shop serving the current decoy key (also after it restarts). */
  readonly decoyKeys?: DecoyKeyRotator | undefined;
}

export interface TickResult {
  readonly poll: PollResult;
  readonly expired: string[];
  readonly started: number[];
}

/**
 * The main loop: Sentinel reads the log, the Responder records expired limits, and one workflow
 * starts for each incident that needs a decision, at most `concurrency` at a time.
 */
export class NightWatch {
  private readonly running = new Map<number, Promise<void>>();
  private readonly failures = new Map<number, number>();
  private readonly now: () => number;
  private readonly logger: Logger;

  constructor(private readonly deps: NightWatchDeps) {
    this.now = deps.now ?? Date.now;
    this.logger = deps.logger ?? silentLogger;
  }

  /** Settles actions a crash left "starting". Run once before the first tick. */
  async start(): Promise<void> {
    const settled = await this.deps.responder.reconcile();
    if (settled.length > 0) this.logger.info("reconciled actions", { count: settled.length });
    await this.checkShop();
  }

  /** Re-applies still-valid limits when the demo shop restarted (its limits live in memory). */
  async checkShop(): Promise<void> {
    const sync = await this.deps.responder.syncShop();
    if (sync.restarted)
      this.logger.info("demo shop restarted", {
        boot_id: sync.bootId,
        reapplied: sync.reapplied.length,
        lost: sync.lost.length,
      });
    if (await this.deps.decoyKeys?.sync()) this.logger.info("decoy key pushed to the demo shop");
  }

  tick(): TickResult {
    const poll = this.deps.sentinel.poll();
    if (poll.opened.length > 0 || poll.badLines > 0 || poll.duplicateLines > 0 || poll.lostTrack)
      this.logger.info("sentinel", {
        lines: poll.lines,
        bad: poll.badLines,
        duplicates: poll.duplicateLines,
        opened: poll.opened,
        lost_track: poll.lostTrack,
      });
    const trap = this.deps.trapReader?.poll();
    if (trap !== undefined && trap.lines + trap.badLines > 0)
      this.logger.info("trap log", { lines: trap.lines, bad: trap.badLines });
    const expired = this.deps.responder.recordExpired();
    const started: number[] = [];
    for (const incident of pendingIncidents(this.deps.db, this.deps.reanalyseAfterMs)) {
      if (this.running.size >= this.deps.concurrency) break;
      if (this.running.has(incident.id)) continue;
      started.push(incident.id);
      const job = this.runOne(incident.id).finally(() => this.running.delete(incident.id));
      this.running.set(incident.id, job);
    }
    return { poll, expired, started };
  }

  /** Resolves when every running workflow has finished. */
  async idle(): Promise<void> {
    while (this.running.size > 0) await Promise.all(this.running.values());
  }

  /** Ticks every `pollMs` until `signal` aborts, then waits for running workflows. */
  async run(pollMs: number, signal: AbortSignal): Promise<void> {
    await this.start();
    while (!signal.aborted) {
      try {
        await this.checkShop();
        this.tick();
      } catch (error) {
        this.logger.error("tick failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, pollMs);
        signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
    }
    await this.idle();
  }

  private async runOne(incidentId: number): Promise<void> {
    let problem: string | undefined;
    try {
      const result = await this.deps.runIncident(incidentId);
      this.logger.info("incident workflow finished", {
        incident: incidentId,
        status: result.status,
        run: result.workflowRunId,
      });
      if (result.status !== "succeeded")
        problem = `workflow ${result.status}: ${JSON.stringify(result.output).slice(0, 200)}`;
    } catch (error) {
      problem = error instanceof Error ? error.message : String(error);
    }
    if (problem === undefined) {
      this.failures.delete(incidentId);
      return;
    }
    const attempts = (this.failures.get(incidentId) ?? 0) + 1;
    this.failures.set(incidentId, attempts);
    this.logger.error("incident workflow failed", { incident: incidentId, attempts, problem });
    const nowMs = this.now();
    appendEvent(
      this.deps.db,
      { type: "workflow_failed", incidentId, data: { attempts, problem } },
      nowMs,
    );
    if (attempts >= (this.deps.maxAttempts ?? 3)) {
      setIncidentStatus(
        this.deps.db,
        incidentId,
        "escalated",
        `the workflow failed ${String(attempts)} times`,
        nowMs,
      );
      this.failures.delete(incidentId);
    }
  }
}
