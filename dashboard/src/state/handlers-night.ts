/**
 * Handlers for the rest of the night: crash and resume, decoys and the trap, the Fixer, Judge,
 * SonarQube gate and pull request, and the Reporter. The payloads they read are listed in
 * event-map.ts.
 */
import { maskText } from "./mask.js";
import { count, putLimit, removeLimit, setNodes, withFix, withIncident } from "./ops.js";
import { bool, num, text, type Payload } from "./payload.js";
import { done, safeUrl, stepNode, workflowLabel, type Handled } from "./handler-kit.js";
import type {
  DashboardState,
  GateStatus,
  JudgeCheck,
  ReportSavings,
  ReportView,
  WireEvent,
} from "./types.js";

const GATE_STATUSES: readonly GateStatus[] = ["passed", "failed", "pending"];

// ---- Crash and resume -----------------------------------------------------------------------

export function processStarted(state: DashboardState, event: WireEvent): Handled {
  const pid = num(event.data, "pid");
  const unfinished =
    (num(event.data, "unfinished") ?? 0) + (num(event.data, "unfinished_fixes") ?? 0);
  return done(
    count(state, "processStarts"),
    `Night Watch started${pid === null ? "" : ` (pid ${String(pid)})`}${unfinished > 0 ? `, ${String(unfinished)} unfinished workflow(s) to pick up` : ""}`,
  );
}

export function processStopped(state: DashboardState, event: WireEvent): Handled {
  const pid = num(event.data, "pid");
  return done(state, `Night Watch stopped cleanly${pid === null ? "" : ` (pid ${String(pid)})`}`);
}

export function processStoppedDetected(state: DashboardState, event: WireEvent): Handled {
  const data = event.data;
  const step = text(data, "step");
  // One startup appends one event per unfinished workflow, all at the same time: one crash.
  const sameCrash =
    state.crash?.phase === "stopped" && state.crash.stoppedAtMs === event.createdAtMs;
  const next: DashboardState = {
    ...(sameCrash ? state : count(state, "crashes")),
    crash: {
      phase: "stopped",
      step,
      stepIndex: num(data, "step_index"),
      totalSteps: num(data, "total_steps"),
      incidentId: event.incidentId ?? num(data, "incident_id"),
      stoppedAtMs: event.createdAtMs,
      resumedAtMs: null,
    },
  };
  const where =
    step === null
      ? ""
      : ` at step ${step} of ${workflowLabel(data)} ${String(next.crash?.incidentId ?? "?")}`;
  return done(next, `Night Watch found it had stopped without a clean shutdown${where}`);
}

export function incidentResumed(state: DashboardState, event: WireEvent): Handled {
  const data = event.data;
  const step = text(data, "step") ?? state.crash?.step ?? null;
  const node = stepNode(step, text(data, "workflow"));
  let next: DashboardState = {
    ...count(state, "resumes"),
    crash: {
      phase: "resumed",
      step,
      stepIndex: num(data, "step_index") ?? state.crash?.stepIndex ?? null,
      totalSteps: num(data, "total_steps") ?? state.crash?.totalSteps ?? null,
      incidentId: event.incidentId ?? num(data, "incident_id"),
      stoppedAtMs: state.crash?.stoppedAtMs ?? event.createdAtMs,
      resumedAtMs: event.createdAtMs,
    },
  };
  if (node !== null) next = withIncident(next, event, (i) => setNodes(i, { [node]: "active" }));
  const label = workflowLabel(data);
  return done(
    next,
    `${label[0]?.toUpperCase() ?? ""}${label.slice(1)} ${String(event.incidentId)} picked up again${step === null ? "" : ` from step ${step}`}`,
  );
}

export function workflowStepIndeterminate(state: DashboardState, event: WireEvent): Handled {
  const step = text(event.data, "step") ?? "a";
  return done(
    state,
    `The ${step} step of ${workflowLabel(event.data)} ${String(event.incidentId)} was cut off mid-call; its records were checked and it runs again safely`,
  );
}

export function workflowResumeRefused(state: DashboardState, event: WireEvent): Handled {
  return done(
    state,
    `The saved checkpoint of ${workflowLabel(event.data)} ${String(event.incidentId)} no longer fits its workflow; starting it over safely`,
  );
}

// ---- Trap and decoys ------------------------------------------------------------------------

/** Public mode: the ssh decoy saw a private or Docker gateway address and may miss attackers. */
export function sshAddressWarning(state: DashboardState, event: WireEvent): Handled {
  const address = text(event.data, "address");
  const where = address === null ? "" : ` ${maskText(address)}`;
  const from =
    bool(event.data, "gateway") === true
      ? `Docker's gateway${where} instead of the client's own address`
      : `the private address${where}`;
  return done(
    state,
    `Warning: the SSH decoy saw a connection from ${from}; the allowlist ignores it, so attackers arriving this way would go unseen`,
  );
}

/** Sentinel appends one per visitor per batch of log lines, with that batch's counts. */
export function decoyHit(state: DashboardState, event: WireEvent): Handled {
  const visitor = text(event.data, "visitor");
  const hits = num(event.data, "hits") ?? 0;
  const uses = num(event.data, "key_uses") ?? 0;
  const path = text(event.data, "path");
  const what = uses > 0 ? "Decoy key used" : "Decoy page hit";
  // Count requests (hits and key uses), not events: one event covers a batch of log lines.
  return done(
    count(count(state, "decoyHits", Math.max(0, hits)), "decoyKeyUses", Math.max(0, uses)),
    `${what}${visitor === null ? "" : ` by ${maskText(visitor)}`}${path === null ? "" : ` on ${maskText(path)}`}`,
  );
}

export function decoyKeyRotated(state: DashboardState, event: WireEvent): Handled {
  const reason = text(event.data, "reason");
  return done(
    count(state, "decoyKeyRotations"),
    `Decoy key ${reason === "issued" ? "issued" : "rotated"}${reason === null || reason === "issued" ? "" : ` (${reason})`}`,
  );
}

export function decoyKeyPushed(state: DashboardState, event: WireEvent): Handled {
  const failed = event.type === "decoy_key_push_failed";
  const error = text(event.data, "error");
  return done(
    state,
    failed
      ? `The new decoy key could not be sent to the shop${error === null ? "" : `: ${maskText(error)}`}`
      : "The shop now serves the new decoy key",
  );
}

/** The key a trap shares with its `action_*` events, so both describe one limit on screen. */
function trapKey(event: WireEvent, visitor: string | null): string {
  return event.actionId ?? `trap:${visitor ?? ""}`;
}

export function visitorTrapped(state: DashboardState, event: WireEvent): Handled | null {
  const data = event.data;
  const visitor = text(data, "visitor");
  const expiresAtMs = num(data, "expires_at_ms");
  if (visitor === null || expiresAtMs === null) return null;
  const next = putLimit(count(state, "trapsSet"), {
    key: trapKey(event, visitor),
    kind: "trap",
    target: maskText(visitor),
    incidentId: event.incidentId,
    startedAtMs: event.createdAtMs,
    expiresAtMs,
    status: "active",
  });
  return done(next, `Visitor ${maskText(visitor)} is in the trap`);
}

export function trapExpired(state: DashboardState, event: WireEvent): Handled | null {
  const visitor = text(event.data, "visitor");
  if (visitor === null && event.actionId === null) return null;
  // The action's own action_expired or action_superseded (appended just before) did the counting.
  const replaced = text(event.data, "reason") === "superseded";
  return done(
    removeLimit(state, trapKey(event, visitor)),
    `Trap ${replaced ? "replaced" : "expired"}${visitor === null ? "" : ` for ${maskText(visitor)}`}`,
  );
}

// ---- Fixer (Tirion), Judge, SonarQube, pull request ------------------------------------------

export function fixRequested(state: DashboardState, event: WireEvent): Handled {
  const weakness = text(event.data, "weakness");
  const next = withFix(count(state, "fixesRequested"), event, (fix, incident) =>
    setNodes(
      {
        ...incident,
        fix: {
          ...fix,
          status: "requested",
          weakness: weakness ?? fix.weakness,
          endpoint: text(event.data, "endpoint") ?? fix.endpoint,
        },
      },
      { fixer: "active" },
    ),
  );
  return done(next, `Fix requested${weakness === null ? "" : `: ${weakness}`}`);
}

export function fixStarted(state: DashboardState, event: WireEvent): Handled {
  const branch = text(event.data, "branch");
  const next = withFix(state, event, (fix, incident) =>
    setNodes(
      { ...incident, fix: { ...fix, status: "running", branch: branch ?? fix.branch } },
      { fixer: "active" },
    ),
  );
  return done(next, `Tirion started the fix${branch === null ? "" : ` on ${branch}`}`);
}

export function tirionRunFinished(state: DashboardState, event: WireEvent): Handled | null {
  const ok = bool(event.data, "ok");
  if (ok === null) return null;
  const summary = text(event.data, "summary");
  const next = withFix(state, event, (fix, incident) =>
    setNodes(
      {
        ...incident,
        fix: {
          ...fix,
          status: ok ? "checking" : "failed",
          // New code from Tirion: the Judge checks it from scratch (a retry after a rejection).
          checks: ok ? [] : fix.checks,
          tirionSummary: summary ?? fix.tirionSummary,
          failure: ok ? fix.failure : (summary ?? "Tirion did not finish the fix"),
        },
      },
      ok ? { fixer: "done", judge: "active" } : { fixer: "failed" },
    ),
  );
  const attempt = num(event.data, "attempt");
  const of = attempt === null || attempt === 1 ? "" : ` (attempt ${String(attempt)})`;
  return done(
    next,
    ok
      ? `Tirion finished the fix${of}`
      : `Tirion could not finish the fix${of}${summary === null ? "" : `: ${summary}`}`,
  );
}

export function judgeCheck(state: DashboardState, event: WireEvent): Handled | null {
  const name = text(event.data, "check");
  const passed = bool(event.data, "passed");
  if (name === null || passed === null) return null;
  const check: JudgeCheck = { name, passed, detail: text(event.data, "detail") };
  const next = withFix(state, event, (fix, incident) => {
    const checks = [...fix.checks.filter((c) => c.name !== name), check];
    const judge = checks.some((c) => !c.passed) ? "failed" : "active";
    return setNodes({ ...incident, fix: { ...fix, status: "checking", checks } }, { judge });
  });
  return done(next, `Judge check ${passed ? "passed" : "failed"}: ${name}`);
}

export function sonarGate(state: DashboardState, event: WireEvent): Handled | null {
  const raw = text(event.data, "status");
  const status = GATE_STATUSES.find((s) => s === raw);
  if (status === undefined) return null;
  // A failed check whose CI job failed before the scan: the quality gate itself never ran.
  const ciFailedStep = status === "failed" ? text(event.data, "ci_failed_step") : null;
  const next = withFix(state, event, (fix, incident) => {
    const changed = {
      ...incident,
      fix: {
        ...fix,
        sonarGate: status,
        sonarUrl: text(event.data, "url") ?? fix.sonarUrl,
        ciFailedStep,
      },
    };
    return status === "failed" ? setNodes(changed, { judge: "failed" }) : changed;
  });
  if (ciFailedStep !== null)
    return done(next, `CI checks failed before the SonarQube scan: ${ciFailedStep}`);
  const configured = bool(event.data, "configured") ?? true;
  return done(next, `SonarQube quality gate: ${configured ? status : "not configured"}`);
}

export function prOpened(state: DashboardState, event: WireEvent): Handled {
  const url = safeUrl(text(event.data, "url"));
  const next = withFix(count(state, "prsOpened"), event, (fix, incident) =>
    setNodes(
      {
        ...incident,
        fix: {
          ...fix,
          status: "pr_opened",
          prUrl: url ?? fix.prUrl,
          branch: text(event.data, "branch") ?? fix.branch,
        },
      },
      { fixer: "done", judge: "done", pr: "done" },
    ),
  );
  const reused = bool(event.data, "reused") === true;
  return done(
    next,
    reused ? "Pull request already open for review" : "Pull request opened for review",
  );
}

export function fixFailed(state: DashboardState, event: WireEvent): Handled {
  const reason = text(event.data, "reason");
  const node = stepNode(text(event.data, "stage")) ?? "fixer";
  const next = withFix(count(state, "fixesFailed"), event, (fix, incident) =>
    setNodes(
      { ...incident, fix: { ...fix, status: "failed", failure: reason ?? "the fix failed" } },
      { [node]: "failed" },
    ),
  );
  const status = text(event.data, "status");
  const word = status === "rejected" || status === "skipped" ? status : "failed";
  return done(next, `Fix ${word}${reason === null ? "" : `: ${reason}`}`);
}

// ---- Reporter -------------------------------------------------------------------------------

/** The cost estimate the Reporter puts in `report_written` (from its NightSummary.cost_saved). */
function savingsOf(data: Payload): ReportSavings | null {
  const blockedRequests = num(data, "blocked_requests");
  const trappedRequests = num(data, "trapped_requests");
  const computeSeconds = num(data, "compute_seconds_saved");
  const megabytes = num(data, "megabytes_saved");
  if (blockedRequests === null && trappedRequests === null) return null;
  return {
    blockedRequests: blockedRequests ?? 0,
    trappedRequests: trappedRequests ?? 0,
    computeSeconds,
    megabytes,
  };
}

export function reportWritten(state: DashboardState, event: WireEvent): Handled {
  const writer = text(event.data, "writer");
  const next: DashboardState = {
    ...count(state, "reportsWritten"),
    reporter: "done",
    report: {
      nightId: text(event.data, "night_id"),
      path: text(event.data, "path"),
      writtenAtMs: event.createdAtMs,
      writer,
      delivered: null,
      channel: null,
      savings: savingsOf(event.data),
    },
  };
  return done(next, `Morning report written${writer === null ? "" : ` (${writer})`}`);
}

export function reportDelivered(state: DashboardState, event: WireEvent): Handled {
  const ok = bool(event.data, "ok") ?? true;
  const channel = text(event.data, "channel");
  const report: ReportView = state.report ?? {
    nightId: text(event.data, "night_id"),
    path: null,
    writtenAtMs: event.createdAtMs,
    writer: null,
    delivered: null,
    channel: null,
    savings: null,
  };
  const next: DashboardState = {
    ...state,
    reporter: ok ? "done" : "failed",
    report: { ...report, delivered: ok, channel },
  };
  return done(
    next,
    `Morning report ${ok ? "delivered" : "not delivered"}${channel === null ? "" : ` (${channel})`}`,
  );
}
