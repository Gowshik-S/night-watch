import { createProviderFromModel, type ModelProvider } from "@future-agi/omega-core";
import { escalationReason } from "./analyst/escalation.js";
import type { AgentsConfig, CrashPoint } from "./config/env.js";
import { loadThresholds, type Thresholds } from "./config/thresholds.js";
import { openDatabase, type Db } from "./db/database.js";
import { DEFAULT_LEASE_TTL_MS, processOwner, type LeaseOptions } from "./db/leases.js";
import { crashPointHook } from "./lifecycle.js";
import { NightWatch, silentLogger, type Logger } from "./loop.js";
import { Advisors } from "./models/advisors.js";
import { ModelBudget } from "./models/budget.js";
import { claudeCodeModel } from "./models/claude-code.js";
import { HttpDecoyKeyClient, type DecoyKeyClient } from "./responder/decoy-key-client.js";
import { DecoyKeyRotator } from "./responder/decoy-rotator.js";
import { HttpLimitsClient, type LimitsClient } from "./responder/limits-client.js";
import { Responder } from "./responder/responder.js";
import { HttpSshTrapClient, type SshTrapClient } from "./responder/ssh-client.js";
import { SshResponder } from "./responder/ssh-responder.js";
import { Sentinel } from "./sentinel/sentinel.js";
import { SshSentinel } from "./sentinel/ssh.js";
import { TrapReader } from "./sentinel/trap-reader.js";
import {
  createIncidentRunner,
  type IncidentRunner,
  type IncidentRunnerOptions,
} from "./workflow/runner.js";
import { journalPathFor, lazyJournalStore, type ClosableJournalStore } from "./workflow/journal.js";

export interface NightWatchAppOptions {
  readonly config: AgentsConfig;
  /** Defaults to the file in `config.thresholdsFile`, or the built-in defaults. */
  readonly thresholds?: Thresholds;
  /** The model; `null` forces rule-based answers. Defaults to one built from `config.model`. */
  readonly provider?: ModelProvider | null;
  /** The demo shop's limits API; `null` turns it off. Defaults to HTTP from the config. */
  readonly client?: LimitsClient | null;
  /** The demo shop's decoy-key API; `null` turns it off. Defaults to HTTP from the config. */
  readonly decoyKeyClient?: DecoyKeyClient | null;
  /** The ssh-trap's control API; `null` turns it off. Defaults to HTTP from the config. */
  readonly sshClient?: SshTrapClient | null;
  readonly now?: () => number;
  readonly logger?: Logger;
  readonly onEvent?: IncidentRunnerOptions["onEvent"];
  /**
   * Aborted at shutdown: workflows drain at the next step, and model calls in flight stop once
   * `config.drainGraceMs` has passed.
   */
  readonly shutdownSignal?: AbortSignal;
  /** The durable tool journal; `false` turns it off. Defaults to SQLite beside the database. */
  readonly journal?: ClosableJournalStore | false;
  /** Who owns incident workflows (default: this process, 30 s leases). */
  readonly lease?: LeaseOptions;
}

export interface NightWatchApp {
  readonly db: Db;
  readonly thresholds: Thresholds;
  readonly sentinel: Sentinel;
  readonly responder: Responder;
  readonly decoyKeys: DecoyKeyRotator;
  readonly trapReader: TrapReader | undefined;
  /** The SSH watch's Sentinel; undefined when NW_SSH_TRAP_LOG_DIR is not set. */
  readonly sshSentinel: SshSentinel | undefined;
  readonly advisors: Advisors;
  readonly incidents: IncidentRunner;
  readonly nightWatch: NightWatch;
  readonly lease: LeaseOptions;
  /** The durable tool journal (shared with the fix workflows), or `false` when off. */
  readonly journal: ClosableJournalStore | false;
  close(): void;
}

/** The model from the configuration, or why there is none. */
export function modelFromConfig(config: AgentsConfig): {
  provider: ModelProvider | undefined;
  reason: string | undefined;
} {
  if (config.modelDisabledReason !== undefined)
    return { provider: undefined, reason: config.modelDisabledReason };
  if (config.callsPerIncident === 0 || config.callsPerHour === 0)
    return { provider: undefined, reason: "the model call cap is 0" };
  if (config.modelBackend === "claude-code" && config.claudeBin !== undefined)
    return {
      provider: claudeCodeModel({
        id: config.model,
        bin: config.claudeBin,
        timeoutMs: config.modelTimeoutMs,
      }),
      reason: undefined,
    };
  return { provider: createProviderFromModel(config.model), reason: undefined };
}

function clientFromConfig(config: AgentsConfig): LimitsClient | undefined {
  if (config.internalUrl === undefined || config.internalToken === undefined) return undefined;
  return new HttpLimitsClient(config.internalUrl, config.internalToken);
}

function decoyClientFromConfig(config: AgentsConfig): DecoyKeyClient | undefined {
  if (config.internalUrl === undefined || config.internalToken === undefined) return undefined;
  return new HttpDecoyKeyClient(config.internalUrl, config.internalToken);
}

function sshClientFromConfig(config: AgentsConfig): SshTrapClient | undefined {
  if (config.sshTrapUrl === undefined || config.internalToken === undefined) return undefined;
  return new HttpSshTrapClient(config.sshTrapUrl, config.internalToken);
}

/** Wires Sentinel, the agents, the Responder, the workflow runner and the main loop together. */
export function createNightWatchApp(options: NightWatchAppOptions): NightWatchApp {
  const { config } = options;
  const now = options.now ?? Date.now;
  const thresholds = options.thresholds ?? loadThresholds(config.thresholdsFile);
  const model =
    options.provider === undefined
      ? modelFromConfig(config)
      : {
          provider: options.provider ?? undefined,
          reason: options.provider === null ? "no model configured" : undefined,
        };
  const client =
    options.client === undefined ? clientFromConfig(config) : (options.client ?? undefined);
  const db = openDatabase(config.dbPath);
  const logger = options.logger ?? silentLogger;
  const crashAt = (point: CrashPoint) => crashPointHook(config.testCrashPoint, point, logger);
  const beforeCursorSave = crashAt("sentinel_before_cursor_save");
  const sentinel = new Sentinel(db, {
    logDir: config.logDir,
    thresholds: thresholds.sentinel,
    now,
    ...(beforeCursorSave === undefined ? {} : { beforeCursorSave }),
  });
  const decoyKeys = new DecoyKeyRotator(db, {
    client:
      options.decoyKeyClient === undefined
        ? decoyClientFromConfig(config)
        : (options.decoyKeyClient ?? undefined),
    now,
  });
  const trapReader =
    config.trapLogDir === undefined
      ? undefined
      : new TrapReader(db, {
          logDir: config.trapLogDir,
          now,
          retentionMs: config.trapRetentionHours * 60 * 60 * 1000,
        });
  const sshSentinel =
    config.sshLogDir === undefined
      ? undefined
      : new SshSentinel(db, {
          logDir: config.sshLogDir,
          thresholds: thresholds.ssh,
          allowlist: config.sshAllowlist,
          now,
        });
  const ssh = new SshResponder(db, {
    client:
      options.sshClient === undefined
        ? sshClientFromConfig(config)
        : (options.sshClient ?? undefined),
    lockdownSeconds: thresholds.ssh.lockdownSeconds,
    now,
  });
  const responder = new Responder(db, {
    client,
    now,
    decoyKeys,
    afterShopPut: crashAt("responder_after_shop_put"),
    ssh,
  });
  const advisors = new Advisors({
    provider: model.provider,
    disabledReason: model.reason,
    timeoutMs: config.modelTimeoutMs,
    ...(options.shutdownSignal === undefined ? {} : { signal: options.shutdownSignal }),
    shutdownGraceMs: config.drainGraceMs,
    budget: new ModelBudget(
      db,
      { perIncident: config.callsPerIncident, perHour: config.callsPerHour },
      now,
    ),
    policy: thresholds.policy,
  });
  const lease = options.lease ?? { owner: processOwner(), ttlMs: DEFAULT_LEASE_TTL_MS };
  const journal =
    options.journal ?? lazyJournalStore(journalPathFor(config.dbPath, config.toolJournalPath));
  const incidents = createIncidentRunner({
    deps: {
      db,
      advisors,
      responder,
      policy: thresholds.policy,
      now,
      ssh: { thresholds: thresholds.ssh, allowlist: config.sshAllowlist },
    },
    journal,
    lease,
    logger,
    stepPauseMs: config.demoStepPauseMs,
    stepDelayMs: config.demoStepDelayMs,
    ...(options.shutdownSignal === undefined ? {} : { drain: options.shutdownSignal }),
    ...(options.onEvent === undefined ? {} : { onEvent: options.onEvent }),
  });
  const nightWatch = new NightWatch({
    db,
    sentinel,
    responder,
    runIncident: (id) => incidents.run(id),
    resumeIncident: (id) => incidents.resume(id),
    unfinishedWorkflows: () => incidents.unfinished(),
    concurrency: config.concurrency,
    reanalyseAfterMs: thresholds.sentinel.reanalyseAfterMs,
    escalation: {
      cooldownMs: thresholds.sentinel.escalationCooldownMs,
      escalated: (incident) =>
        escalationReason(incident, thresholds.policy.clearCutFloodRps) !== undefined,
    },
    now,
    logger,
    trapReader,
    decoyKeys,
    sshSentinel,
  });
  return {
    db,
    thresholds,
    sentinel,
    responder,
    decoyKeys,
    trapReader,
    sshSentinel,
    advisors,
    incidents,
    nightWatch,
    lease,
    journal,
    close: () => {
      if (journal !== false) void journal.close();
      db.close();
    },
  };
}
