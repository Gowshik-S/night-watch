import type { Db } from "./db/database.js";
import { unappliedDecisions } from "./db/decisions.js";
import { appendEvent } from "./db/events.js";
import { pendingIncidents, setIncidentStatus, type EscalationRule } from "./db/incidents.js";
import type { DecoyKeyRotator } from "./responder/decoy-rotator.js";
import type { Responder } from "./responder/responder.js";
import type { PollResult, Sentinel } from "./sentinel/sentinel.js";
import type { SshSentinel } from "./sentinel/ssh.js";
import type { TrapReader } from "./sentinel/trap-reader.js";
import type { IncidentRunResult } from "./workflow/runner.js";
import { errorMessage as message, pause, silentLogger, type Logger } from "./log.js";

export { jsonLogger, pause, silentLogger, type Logger } from "./log.js";

export interface NightWatchDeps {
  readonly db: Db;
  readonly sentinel: Sentinel;
  readonly responder: Responder;
  readonly runIncident: (incidentId: number) => Promise<IncidentRunResult>;
  /** Continues an incident's workflow from its last saved checkpoint (after a crash or a drain). */
  readonly resumeIncident?: (incidentId: number) => Promise<IncidentRunResult>;
  /** Incidents whose workflow was started but never finished. */
  readonly unfinishedWorkflows?: () => readonly number[];
  /** Most incident jobs (workflows, or resumed decisions) running at once. */
  readonly concurrency: number;
  readonly reanalyseAfterMs: number;
  /** Decides an incident that grew materially again early, at most once per cooldown. */
  readonly escalation?: EscalationRule;
  /** A workflow that fails this many times leaves its incident for the morning report. */
  readonly maxAttempts?: number;
  readonly now?: () => number;
  readonly logger?: Logger;
  /** Phase 5: copies trap.jsonl into SQLite on every tick. */
  readonly trapReader?: TrapReader | undefined;
  /** Phase 5: keeps the demo shop serving the current decoy key (also after it restarts). */
  readonly decoyKeys?: DecoyKeyRotator | undefined;
  /** The SSH watch: reads the ssh-trap log on every tick. */
  readonly sshSentinel?: SshSentinel | undefined;
}

export interface TickResult {
  readonly poll: PollResult;
  readonly expired: string[];
  /** Incidents whose unfinished workflow is being resumed from its last checkpoint. */
  readonly resumedWorkflows: number[];
  /** Incidents whose unfinished decision is being carried out again. */
  readonly resumed: number[];
  /** Incidents whose workflow started. */
  readonly started: number[];
}

/**
 * The main loop. Every tick: settle the outside world (shop restarts, actions left "starting"),
 * then Sentinel reads the log, the Responder records expired limits, unfinished workflows (a crash
 * or a drain) resume from their last checkpoint before anything new starts, decisions that were
 * recorded but never carried out are carried out, and one workflow starts for each incident that needs a
 * decision. At most `concurrency` incident jobs run at a time, and at most one per incident.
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

  /** Settles the outside world before the first tick. The same as `maintain`. */
  start(): Promise<void> {
    return this.maintain();
  }

  /**
   * Re-applies still-valid limits when the demo shop restarted (its limits live in memory), then
   * settles actions left "starting" by a crash, a network error or a timeout. Run every tick.
   */
  async maintain(): Promise<void> {
    const sync = await this.deps.responder.syncShop();
    if (sync.restarted)
      this.logger.info("demo shop restarted", {
        boot_id: sync.bootId,
        reapplied: sync.reapplied.length,
        lost: sync.lost.length,
      });
    const ssh = await this.deps.responder.syncSsh();
    if (ssh?.restarted === true)
      this.logger.info("ssh-trap restarted", {
        boot_id: ssh.bootId,
        reapplied: ssh.reapplied.length,
        lost: ssh.lost.length,
      });
    const settled = await this.deps.responder.reconcile();
    if (settled.length > 0) this.logger.info("reconciled actions", { count: settled.length });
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
    const ssh = this.deps.sshSentinel?.poll();
    if (ssh !== undefined && (ssh.opened.length > 0 || ssh.badLines > 0))
      this.logger.info("ssh sentinel", { lines: ssh.lines, bad: ssh.badLines, opened: ssh.opened });
    const trap = this.deps.trapReader?.poll();
    if (trap !== undefined && trap.lines + trap.badLines > 0)
      this.logger.info("trap log", { lines: trap.lines, bad: trap.badLines });
    const expired = this.deps.responder.recordExpired();
    const resumedWorkflows = this.resumeWorkflows();
    const resumed = this.resumeDecisions();
    const started: number[] = [];
    const unfinished = new Set(this.deps.unfinishedWorkflows?.() ?? []);
    const pending = pendingIncidents(
      this.deps.db,
      this.deps.reanalyseAfterMs,
      this.deps.escalation,
    );
    for (const incident of pending) {
      if (this.running.size >= this.deps.concurrency) break;
      // An unfinished workflow is resumed, never replaced by a fresh one.
      if (this.running.has(incident.id) || unfinished.has(incident.id)) continue;
      started.push(incident.id);
      this.launch(incident.id, () => this.runOne(incident.id, this.deps.runIncident));
    }
    return { poll, expired, resumedWorkflows, resumed, started };
  }

  /** Resolves when every running job has finished. Jobs never reject. */
  async idle(): Promise<void> {
    while (this.running.size > 0) await Promise.all(this.running.values());
  }

  /**
   * Ticks every `pollMs` until `signal` aborts, then waits for running jobs. A failing tick is
   * logged and the loop goes on.
   */
  async run(pollMs: number, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        await this.maintain();
        this.tick();
      } catch (error) {
        this.logger.error("tick failed", { error: message(error) });
      }
      await pause(pollMs, signal);
    }
    await this.idle();
  }

  /**
   * Workflows that were started but never finished (the process was killed, or drained at shutdown)
   * continue from their last saved checkpoint. Launched before anything else, so a resumed incident
   * holds its slot and no fresh workflow or decision job runs for it at the same time.
   */
  private resumeWorkflows(): number[] {
    const resume = this.deps.resumeIncident;
    if (resume === undefined || this.deps.unfinishedWorkflows === undefined) return [];
    const resumed: number[] = [];
    for (const incidentId of this.deps.unfinishedWorkflows()) {
      if (this.running.size >= this.deps.concurrency) break;
      if (this.running.has(incidentId)) continue;
      resumed.push(incidentId);
      this.launch(incidentId, () => this.runOne(incidentId, resume));
    }
    return resumed;
  }

  /**
   * A decision recorded just before a crash, or before a respond step that failed, is carried out
   * directly with the Responder. No new workflow: a fresh analysis would make a new decision with
   * new action IDs, and the old one would still be owed.
   */
  private resumeDecisions(): number[] {
    const resumed: number[] = [];
    const unfinished = new Set(this.deps.unfinishedWorkflows?.() ?? []);
    for (const decision of unappliedDecisions(this.deps.db)) {
      if (this.running.size >= this.deps.concurrency) break;
      // Its workflow's respond step will carry it out when the workflow resumes.
      if (this.running.has(decision.incidentId) || unfinished.has(decision.incidentId)) continue;
      resumed.push(decision.incidentId);
      appendEvent(
        this.deps.db,
        {
          type: "decision_resumed",
          incidentId: decision.incidentId,
          data: { decision_id: decision.id },
        },
        this.now(),
      );
      this.launch(decision.incidentId, async () => {
        const result = await this.deps.responder.respond(decision.id);
        this.logger.info("decision carried out", {
          incident: decision.incidentId,
          decision: decision.id,
          actions: result.actions.length,
        });
      });
    }
    return resumed;
  }

  /** Runs one incident job; a rejection is logged, never left unhandled. */
  private launch(incidentId: number, work: () => Promise<void>): void {
    const job = work()
      .catch((error: unknown) => {
        this.logger.error("incident job failed", { incident: incidentId, error: message(error) });
      })
      .finally(() => this.running.delete(incidentId));
    this.running.set(incidentId, job);
  }

  private async runOne(
    incidentId: number,
    work: (incidentId: number) => Promise<IncidentRunResult>,
  ): Promise<void> {
    let problem: string | undefined;
    try {
      const result = await work(incidentId);
      this.logger.info("incident workflow finished", {
        incident: incidentId,
        status: result.status,
        run: result.workflowRunId,
      });
      // waiting: drained at shutdown, resumed after the restart. busy: another process owns it.
      if (!["succeeded", "waiting", "busy"].includes(result.status))
        problem = `workflow ${result.status}: ${JSON.stringify(result.output).slice(0, 200)}`;
    } catch (error) {
      problem = message(error);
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
      this.failures.delete(incidentId);
      setIncidentStatus(
        this.deps.db,
        incidentId,
        "escalated",
        `the workflow failed ${String(attempts)} times`,
        nowMs,
      );
    }
  }
}
