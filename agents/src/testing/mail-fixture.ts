/** Helpers for the Graph email tests only (excluded from the build). */
import type { RenderedReport } from "../report/channel.js";
import { nightWindow } from "../report/night.js";
import { readNightRecords } from "../report/records.js";
import { buildNightSummary } from "../report/summary.js";
import { renderMarkdown, templateText } from "../report/template.js";
import { buildFixtureNight, FIXTURE_NIGHT, FIXTURE_RULES, MIN, T0 } from "./report-fixture.js";
import { testDb } from "./support.js";

export interface FakeCall {
  readonly url: string;
  readonly init: RequestInit;
  readonly body: string;
}

export type FakeAnswer =
  | { readonly status: number; readonly json?: unknown; readonly headers?: Record<string, string> }
  | Error
  | "hang";

/**
 * A fake `fetch` that answers with `answers` in turn (an Error rejects, "hang" waits for the
 * request's signal), and records every call.
 */
export function fakeFetch(answers: FakeAnswer[]) {
  const calls: FakeCall[] = [];
  const fetch = (url: string, init: RequestInit): Promise<Response> => {
    calls.push({ url, init, body: typeof init.body === "string" ? init.body : "" });
    const next = answers.shift() ?? { status: 500 };
    if (next instanceof Error) return Promise.reject(next);
    if (next === "hang")
      return new Promise((_, reject) => {
        init.signal?.addEventListener("abort", () => {
          reject(init.signal?.reason as Error);
        });
      });
    const text = next.json === undefined ? "" : JSON.stringify(next.json);
    return Promise.resolve(
      new Response(next.status === 204 || next.status === 202 ? null : text, {
        status: next.status,
        headers: next.headers ?? {},
      }),
    );
  };
  return { fetch, calls };
}

/** The form fields of a recorded token request. */
export function formOf(call: FakeCall | undefined): Record<string, string> {
  return Object.fromEntries(new URLSearchParams(call?.body ?? ""));
}

/** The fixture night written by the template, ready to deliver. */
export function fixtureReport(): RenderedReport {
  const { db } = testDb();
  buildFixtureNight(db);
  const summary = buildNightSummary(
    readNightRecords(db, nightWindow(FIXTURE_NIGHT, FIXTURE_RULES)),
    undefined,
    T0 + 300 * MIN,
  );
  db.close();
  const text = templateText(summary);
  return {
    nightId: FIXTURE_NIGHT,
    headline: text.headline,
    markdown: renderMarkdown(summary, text, { kind: "template" }, ["02:00  sentinel     hello"]),
    summary,
    reportPath: `runs/${FIXTURE_NIGHT}/morning-report.md`,
    sha256: "abc",
  };
}
