import { runIfMain } from "@night-watch/shared";
import { z } from "zod";
import type { CliIo } from "./cli.js";
import { DEFAULT_TOKEN_FILE, expandHome } from "./email-config.js";
import { deviceCodeLogin, type DeviceLoginOptions } from "./graph-device.js";
import { repositoryRoot } from "./graph-token-file.js";

const settings = z.object({
  NW_GRAPH_CLIENT_ID: z.guid({
    message: "set NW_GRAPH_CLIENT_ID to the app's application (client) ID",
  }),
  NW_GRAPH_TENANT_ID: z
    .union([z.guid(), z.enum(["consumers", "organizations", "common"])])
    .default("consumers"),
  NW_GRAPH_TOKEN_FILE: z.string().min(1).default(DEFAULT_TOKEN_FILE),
  NW_GRAPH_MODE: z.string().optional(),
});

export type LoginOverrides = Partial<
  Pick<DeviceLoginOptions, "http" | "now" | "sleep" | "repoRoot">
>;

/**
 * `npm run graph-login`: the one-time delegated sign-in for emailing the morning report from a
 * personal Outlook.com account (or a tenant without admin rights). Returns the exit code.
 */
export async function graphLoginCli(
  env: NodeJS.ProcessEnv,
  io: CliIo,
  overrides: LoginOverrides = {},
): Promise<number> {
  const present = Object.fromEntries(
    Object.entries(env).filter(([, value]) => value !== undefined && value.trim() !== ""),
  );
  const parsed = settings.safeParse(present);
  if (!parsed.success) {
    io.err(
      `graph-login: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`,
    );
    return 2;
  }
  const s = parsed.data;
  if (s.NW_GRAPH_MODE !== "delegated")
    io.err(
      'note: NW_GRAPH_MODE is not "delegated", so the report is sent with app-only sign-in until you set it',
    );
  const tokenFile = expandHome(s.NW_GRAPH_TOKEN_FILE);
  try {
    const saved = await deviceCodeLogin({
      tenantId: s.NW_GRAPH_TENANT_ID,
      clientId: s.NW_GRAPH_CLIENT_ID,
      tokenFile,
      repoRoot: "repoRoot" in overrides ? overrides.repoRoot : repositoryRoot(),
      print: io.out,
      ...(overrides.http === undefined ? {} : { http: overrides.http }),
      ...(overrides.now === undefined ? {} : { now: overrides.now }),
      ...(overrides.sleep === undefined ? {} : { sleep: overrides.sleep }),
    });
    io.out(`signed in: the sign-in token is saved in ${saved} (readable by you only)`);
    return 0;
  } catch (error) {
    io.err(`graph-login failed: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

await runIfMain(import.meta.url, async () => {
  process.exitCode = await graphLoginCli(process.env, {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  });
});
