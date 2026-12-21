import { describe, expect, it } from "vitest";
import type { Trigger } from "../sentinel/detect.js";
import type { IncidentSignals } from "../sentinel/signals.js";
import { signals } from "../testing/support.js";
import { escalationReason, type EscalationSubject } from "./escalation.js";

const FLOOD_RPS = 9;

function subject(
  now: Partial<IncidentSignals>,
  before: Partial<IncidentSignals> | null,
  triggers: Trigger[] = ["high_rate"],
  beforeTriggers: Trigger[] = ["high_rate"],
): EscalationSubject {
  return {
    subjectKind: "visitor",
    triggers,
    signals: signals(now),
    decidedSnapshot:
      before === null ? null : { triggers: beforeTriggers, signals: signals(before) },
  };
}

describe("escalationReason", () => {
  it("is nothing before the first decision, or when the numbers barely moved", () => {
    expect(escalationReason(subject({ rps: 22 }, null), FLOOD_RPS)).toBeUndefined();
    expect(escalationReason(subject({ rps: 22 }, { rps: 11.8 }), FLOOD_RPS)).toBeUndefined();
    expect(escalationReason(subject({ rps: 4 }, { rps: 5 }), FLOOD_RPS)).toBeUndefined();
  });

  it("sees the rate doubling", () => {
    expect(escalationReason(subject({ rps: 24 }, { rps: 11.8 }), FLOOD_RPS)).toBe(
      "rate doubled (11.8 to 24 requests/s)",
    );
    // From almost nothing, doubling alone is not material.
    expect(escalationReason(subject({ rps: 0.8 }, { rps: 0.3 }), FLOOD_RPS)).toBeUndefined();
  });

  it("sees an incident becoming a clear-cut flood", () => {
    expect(escalationReason(subject({ rps: 12 }, { rps: 7 }), FLOOD_RPS)).toBe(
      "now a clear-cut flood (12 requests/s)",
    );
  });

  it("sees a new attack signal, but not a busier shared address", () => {
    expect(
      escalationReason(subject({ rps: 5 }, { rps: 5 }, ["high_rate", "failed_logins"]), FLOOD_RPS),
    ).toBe("new attack signal (failed_logins)");
    const address: EscalationSubject = {
      ...subject(
        { rps: 6, visitors: 20 },
        { rps: 5, visitors: 12 },
        ["busy_address", "many_visitors"],
        ["busy_address"],
      ),
      subjectKind: "address",
    };
    expect(escalationReason(address, FLOOD_RPS)).toBeUndefined();
  });
});
