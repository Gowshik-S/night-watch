import { afterEach, describe, expect, it } from "vitest";
import { cleanTempDirs, signals, testDb } from "../testing/support.js";
import { listEvents } from "./events.js";
import {
  markDecided,
  pendingIncidents,
  requireIncident,
  setIncidentStatus,
  upsertIncident,
  type Evidence,
  type IncidentStatus,
} from "./incidents.js";

afterEach(cleanTempDirs);

const REANALYSE_MS = 60_000;

function evidence(overrides: Partial<Evidence> = {}): Evidence {
  return {
    subjectKind: "visitor",
    subject: "v-1",
    address: "192.0.2.1",
    triggers: ["high_rate"],
    signals: signals(),
    visitorIds: ["v-1"],
    summary: "One visitor.",
    seenMs: 1_000,
    ...overrides,
  };
}

/** Opens an incident, decides revision 1 and moves it to `status`. */
function decided(db: ReturnType<typeof testDb>["db"], status: IncidentStatus, e = evidence()) {
  const { id } = upsertIncident(db, e, 50, 1_000);
  markDecided(db, id, 1, e.seenMs, 1_000);
  setIncidentStatus(db, id, status, "decided", 1_000);
  return id;
}

const pendingIds = (db: ReturnType<typeof testDb>["db"], ms = REANALYSE_MS): number[] =>
  pendingIncidents(db, ms).map((i) => i.id);

describe("pendingIncidents", () => {
  it("asks for a first decision on a new incident", () => {
    const { db } = testDb();
    const { id } = upsertIncident(db, evidence(), 50, 1_000);
    expect(pendingIds(db)).toEqual([id]);
    db.close();
  });

  it.each(["watching", "acted", "escalated", "fix_requested"] as const)(
    "decides a %s incident again on new evidence once the wait has passed",
    (status) => {
      const { db } = testDb();
      const id = decided(db, status);
      expect(pendingIds(db)).toEqual([]);
      // New evidence too soon: not yet.
      upsertIncident(db, evidence({ seenMs: 30_000 }), 50, 2_000);
      expect(pendingIds(db)).toEqual([]);
      // The attack goes on: it is decided again, whatever its status.
      upsertIncident(db, evidence({ seenMs: 61_000 }), 50, 3_000);
      expect(pendingIds(db)).toEqual([id]);
      db.close();
    },
  );

  it("never decides a closed incident again", () => {
    const { db } = testDb();
    decided(db, "closed");
    expect(pendingIds(db, 0)).toEqual([]);
    db.close();
  });

  it("decides an address again at once when bots rotate to new visitor IDs", () => {
    const { db } = testDb();
    const address = evidence({
      subjectKind: "address",
      subject: "198.51.100.7",
      address: "198.51.100.7",
      triggers: ["busy_address"],
      visitorIds: ["bot-1", "bot-2"],
    });
    const id = decided(db, "acted", address);
    // The same visitors again: no new decision before the wait.
    upsertIncident(db, { ...address, visitorIds: ["bot-2", "bot-1"], seenMs: 5_000 }, 50, 2_000);
    expect(pendingIds(db)).toEqual([]);
    // New IDs appear: decided again without waiting, so they are limited too.
    upsertIncident(db, { ...address, visitorIds: ["bot-3", "bot-4"], seenMs: 6_000 }, 50, 3_000);
    const [incident] = pendingIncidents(db, REANALYSE_MS);
    expect(incident).toMatchObject({ id, newVisitorsRevision: 3, revision: 3 });
    expect(listEvents(db, { type: "incident_updated" }).at(-1)?.data).toMatchObject({
      new_visitors: 2,
    });
    // Once that revision is decided, it waits again.
    markDecided(db, id, 3, 6_000, 4_000);
    expect(pendingIds(db)).toEqual([]);
    db.close();
  });
});

describe("setIncidentStatus", () => {
  it("treats closed as final", () => {
    const { db } = testDb();
    const id = decided(db, "closed");
    expect(setIncidentStatus(db, id, "escalated", "too late", 2_000)).toBe(false);
    expect(requireIncident(db, id).status).toBe("closed");
    expect(listEvents(db, { type: "incident_closed" })).toHaveLength(1);
    expect(() => setIncidentStatus(db, 999, "closed", "x", 1)).toThrow(/does not exist/);
    db.close();
  });
});
