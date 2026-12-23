import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { runIfMain } from "@night-watch/shared";
import type { z } from "zod";
import type { CliIo } from "./cli.js";
import { pageNotesSchema, pageSummarySchema } from "./page-input.js";
import { renderReportPage } from "./page.js";

const USAGE = "usage: npm run report-page -- <summary.json> <out.html> [notes.json]";
const MAX_ISSUES = 5;

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function readText(path: string, what: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    throw new Error(`cannot read the ${what} file: ${reason(error)}`, { cause: error });
  }
}

function parseJson(text: string, path: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`the ${what} file is not valid JSON: ${path}`, { cause: error });
  }
}

/** Reads and checks one input file; the error names the file and the fields that are wrong. */
function readInput<T>(path: string, what: string, schema: z.ZodType<T>): T {
  const parsed = schema.safeParse(parseJson(readText(path, what), path, what));
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues
    .slice(0, MAX_ISSUES)
    .map((issue) => `  ${issue.path.join(".") || "(top level)"}: ${issue.message}`);
  throw new Error(`the ${what} file has the wrong shape: ${path}\n${issues.join("\n")}`);
}

/**
 * `npm run report-page`: turns a saved `summary.json` (and a person's optional notes) into one HTML
 * page. Relative paths start at `cwd`. Returns the exit code.
 */
export function reportPageCli(args: readonly string[], cwd: string, io: CliIo): number {
  const [summaryArg, outArg, notesArg] = args;
  if (summaryArg === undefined || outArg === undefined || args.length > 3) {
    io.err(USAGE);
    return 2;
  }
  // Also keeps swapped arguments from overwriting a summary or notes file.
  if (!outArg.endsWith(".html")) {
    io.err(`the output must be an .html file: ${outArg}\n${USAGE}`);
    return 2;
  }
  const out = resolve(cwd, outArg);
  try {
    const summary = readInput(resolve(cwd, summaryArg), "summary", pageSummarySchema);
    const notes =
      notesArg === undefined
        ? undefined
        : readInput(resolve(cwd, notesArg), "notes", pageNotesSchema);
    writeFileSync(out, renderReportPage(summary, notes));
  } catch (error) {
    io.err(`report page not written: ${reason(error)}`);
    return 1;
  }
  io.out(`report page written: ${out}`);
  return 0;
}

await runIfMain(import.meta.url, () => {
  // npm runs a workspace script inside the workspace; INIT_CWD is where the person typed it.
  const cwd = process.env.INIT_CWD ?? process.cwd();
  process.exitCode = reportPageCli(process.argv.slice(2), cwd, {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  });
  return Promise.resolve();
});
