import type { FastifyInstance } from "fastify";
import { DECOYS, type Decoy } from "@night-watch/shared";
import type { DecoyKeyStore } from "./decoy-keys.js";

export interface DecoyPage {
  readonly type: string;
  readonly body: string;
}

const LOGIN_PAGE = `<!doctype html>
<html><head><title>Admin login</title></head>
<body><h1>Administration</h1>
<form method="post"><label>User <input name="log"></label>
<label>Password <input name="pwd" type="password"></label>
<button type="submit">Log in</button></form></body></html>
`;

/**
 * What a decoy page shows. Everything in it is fake: `.invalid` hosts that never resolve and the
 * decoy key, which works nowhere. Pure.
 */
export function decoyPage(decoy: Decoy, key: string): DecoyPage {
  switch (decoy.name) {
    case "env":
      return {
        type: "text/plain; charset=utf-8",
        body: [
          "APP_ENV=production",
          "APP_URL=https://print.example.invalid",
          "PRINT_API_URL=https://api.print.example.invalid",
          `PRINT_API_KEY=${key}`,
          "",
        ].join("\n"),
      };
    case "config-json":
      return {
        type: "application/json; charset=utf-8",
        body: JSON.stringify({
          service: "print-api",
          api_base: "https://api.print.example.invalid",
          api_key: key,
        }),
      };
    case "backup-sql":
      return {
        type: "text/plain; charset=utf-8",
        body: "-- dump started\n-- error: dump incomplete\n",
      };
    case "git-config":
      return {
        type: "text/plain; charset=utf-8",
        body: '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = https://git.example.invalid/print-shop.git\n',
      };
    case "wp-admin":
    case "wp-login":
    case "phpmyadmin":
      return { type: "text/html; charset=utf-8", body: LOGIN_PAGE };
  }
}

/** Serves every decoy in shared/src/decoys.ts (GET and POST; HEAD comes with GET). */
export function registerDecoyRoutes(app: FastifyInstance, keys: DecoyKeyStore): void {
  for (const decoy of DECOYS) {
    app.route({
      method: ["GET", "POST"],
      url: decoy.path,
      handler: async (_request, reply) => {
        const page = decoyPage(decoy, keys.key);
        return reply.type(page.type).send(page.body);
      },
    });
  }
}
