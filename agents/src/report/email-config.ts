import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";

/** App-only (client credentials, a work or school tenant) or delegated (device-code sign-in). */
export type GraphMode = "app" | "delegated";

/** Tenants that name no single directory: allowed only for delegated sign-in. */
export const SHARED_TENANTS = ["consumers", "organizations", "common"] as const;

/** Most recipients one report goes to. */
export const MAX_RECIPIENTS = 20;

const tenant = z.union([z.guid(), z.enum(SHARED_TENANTS)], {
  message:
    'must be a directory (tenant) ID like 00000000-0000-0000-0000-000000000000, or "consumers", "organizations" or "common"',
});

const recipients = z
  .string()
  .transform((text) => [
    ...new Set(
      text
        .split(",")
        .map((part) => part.trim())
        .filter((part) => part !== ""),
    ),
  ])
  .pipe(
    z
      .array(z.email({ message: "each address must be a valid email address" }))
      .min(1)
      .max(MAX_RECIPIENTS),
  );

const schema = z.object({
  NW_REPORT_EMAIL_TO: recipients.optional(),
  NW_REPORT_EMAIL_FROM: z.email({ message: "must be the sending mailbox's address" }).optional(),
  NW_GRAPH_MODE: z.enum(["app", "app-only", "delegated"]).optional(),
  NW_GRAPH_TENANT_ID: tenant.optional(),
  NW_GRAPH_CLIENT_ID: z
    .guid({ message: "must be the app registration's application (client) ID" })
    .optional(),
  NW_GRAPH_CLIENT_SECRET: z.string().min(1).optional(),
  NW_GRAPH_TOKEN_FILE: z.string().min(1).optional(),
});

export interface EmailConfig {
  readonly to: readonly string[];
  /** The sending mailbox (app-only); delegated mode sends as the signed-in person. */
  readonly from: string | undefined;
  readonly mode: GraphMode;
  /** Delegated mode defaults to "consumers" (personal Outlook.com accounts). */
  readonly tenantId: string | undefined;
  readonly clientId: string | undefined;
  /** A secret: never logged, shown or written to a report. */
  readonly clientSecret: string | undefined;
  /** Where delegated mode keeps its refresh token (absolute). */
  readonly tokenFile: string;
  /** Settings the mode needs that are unset; empty when Graph is configured. */
  readonly missing: readonly string[];
}

/** `~/x` and relative paths made absolute. */
export function expandHome(path: string, home = homedir()): string {
  if (path === "~") return home;
  if (path.startsWith("~/")) return join(home, path.slice(2));
  return isAbsolute(path) ? path : resolve(path);
}

export const DEFAULT_TOKEN_FILE = "~/.night-watch/graph-token.json";

/**
 * Reads the email settings from (non-empty) environment variables: undefined when
 * `NW_REPORT_EMAIL_TO` is unset. Values that are set must be valid (a typo fails at start-up, like
 * the Discord URL); settings that are missing only leave the channel "not configured".
 */
export function readEmailConfig(
  env: Readonly<Record<string, string | undefined>>,
): EmailConfig | undefined {
  const parsed = schema.parse(env);
  if (parsed.NW_REPORT_EMAIL_TO === undefined) return undefined;
  const mode: GraphMode = parsed.NW_GRAPH_MODE === "delegated" ? "delegated" : "app";
  const tenantId = parsed.NW_GRAPH_TENANT_ID ?? (mode === "delegated" ? "consumers" : undefined);
  if (mode === "app" && tenantId !== undefined && !z.guid().safeParse(tenantId).success)
    throw new Error(
      `NW_GRAPH_TENANT_ID must be your directory (tenant) ID for app-only sign-in, not "${tenantId}" (that works only with NW_GRAPH_MODE=delegated)`,
    );
  const needed: [string, unknown][] =
    mode === "app"
      ? [
          ["NW_GRAPH_TENANT_ID", tenantId],
          ["NW_GRAPH_CLIENT_ID", parsed.NW_GRAPH_CLIENT_ID],
          ["NW_GRAPH_CLIENT_SECRET", parsed.NW_GRAPH_CLIENT_SECRET],
          ["NW_REPORT_EMAIL_FROM", parsed.NW_REPORT_EMAIL_FROM],
        ]
      : [["NW_GRAPH_CLIENT_ID", parsed.NW_GRAPH_CLIENT_ID]];
  return {
    to: parsed.NW_REPORT_EMAIL_TO,
    from: parsed.NW_REPORT_EMAIL_FROM,
    mode,
    tenantId,
    clientId: parsed.NW_GRAPH_CLIENT_ID,
    clientSecret: mode === "app" ? parsed.NW_GRAPH_CLIENT_SECRET : undefined,
    tokenFile: expandHome(parsed.NW_GRAPH_TOKEN_FILE ?? DEFAULT_TOKEN_FILE),
    missing: needed.filter(([, value]) => value === undefined).map(([name]) => name),
  };
}
