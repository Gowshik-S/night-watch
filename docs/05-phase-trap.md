# Phase 5: The trap

## Goal

Catch attackers with decoys that no real user would ever touch, and send them to a fake app instead of the real one.

## Why decoys are so useful

A student uploading an assignment never asks for `/.env` or `/wp-admin`. So anyone who touches a decoy is almost certainly an attacker. That gives the agents strong evidence with very few false alarms, and it helps tell attacks from real rushes.

## What to build

### Decoys in the demo shop

| Decoy | What it looks like |
|---|---|
| Decoy pages | `/.env`, `/wp-admin`, `/backup.sql`, `/phpmyadmin`, `/.git/config` |
| Decoy key | A fake API key inside a fake config file served at one of the decoy pages |

When the decoy key is used anywhere in the demo, the agents know for certain that someone read the fake file.

### trap/ (the fake admin app)

- Shows a fake admin login and fake data.
- Replies slowly, which wastes the attacker's time, not the server's.
- Records what the attacker tries, for the morning report, never the credentials they send: cookie, authorization, `x-api-key` and any header named like a token, secret, key, auth or session, password-like query, form and JSON fields, and decoy keys (kept only as their 12-digit key ID) are redacted when written and again when the agents copy them. Copies are deleted after `NW_TRAP_RETENTION_HOURS`.
- Runs in **its own locked-down container**, with no access to the real app, its database or any real key.

### How a visitor gets trapped

1. Sentinel sees a decoy hit and raises an incident.
2. Commander chooses `trap` (rules always allow this for decoy hits).
3. Responder marks that visitor as trapped, with an expiry.
4. The demo shop sends all their later requests to the trap app.
5. If the decoy key was used, Responder disables that fake key and issues a new decoy. Because the key is fake, this is safe to do automatically.

### Rules the code enforces

- **Trap only with your own decoy evidence.** `trapEligibleVisitors` (agents/src/commander/policy.ts) counts each visitor's own decoy page hits plus decoy key uses, never the sum for an address. A visitor needs at least `decoyTrapMinHits` (2) of them, or 1 with an attack verdict of confidence `decoyTrapMinConfidence` (0.8) or more. A visitor with none is never trapped, however sure the verdict: a proposed trap becomes a slow_down (`no_decoy_visitors`), or less.
- **Decoy matching is lenient.** Paths are compared lowercased, with repeated and trailing slashes removed and the query string dropped, and a decoy also covers everything under it (`normaliseDecoyPath` and `matchesDecoyPrefix` in shared/src/decoys.ts). So `/wp-admin/`, `/.git/HEAD`, `/phpMyAdmin/` and `/.ENV` all count, while `/.github` does not.
- **Decoy key format.** `svck_live_` followed by 32 lowercase hex digits. The prefix is neutral: it does not say "decoy" and matches no real provider's key format, so an attacker has no reason to skip it. The server recognises it by that exact pattern, and logs only its key ID (the first 12 hex digits). Keys with the older `nwdecoy_` prefix are still recognised but never issued (migration 10 widens the `decoy_keys` check).
- **One rotation per key used.** The rotation's action ID comes from the incident and the ID of the key that was used, so a new key used later in the same incident is replaced too, while a re-run changes nothing.
- **Only shop -> trap.** In `docker-compose.yml` the demo shop joins the internal `trap` network only to call the trap. Its public listener binds to its address on the `shop` network (`HOST=demo-shop-public`, an alias that exists only there), not `0.0.0.0`, and the limits API binds to its `control` address. So it listens on no address the trap can see. Because `trap` is internal, the trap container has no route to the shop network's addresses either. The healthcheck and the agents use the `demo-shop-public` alias. `demo-shop/src/compose.test.ts` checks this.
- **No smuggling through the proxy.** The shop buffers each (capped) body and sends it with an explicit `Content-Length` over a fresh connection (no keep-alive). That way a body on a GET can't be read as a second request. It sends the visitor ID the shop resolved, not the client's raw `X-Visitor-Id`.
- **Trapped visitors are still limited.** They count against the `slow_down` window. The proxy also caps requests in flight per visitor and overall (`NW_TRAP_PROXY_MAX_IN_FLIGHT_PER_VISITOR`, `NW_TRAP_PROXY_MAX_IN_FLIGHT`; more get 503). Without `NW_TRAP_URL`, a trap acts as `slow_down`.

## Steps

1. Ask Tirion to add the decoy pages and decoy key to the demo shop.
2. Ask Tirion to build the trap app in its own container.
3. Add routing so trapped visitors go to the trap app.
4. Run the `scanner` traffic pattern and check the visitor lands in the trap.

## Done when

- [ ] The `scanner` pattern is trapped every time
- [ ] The `student-rush` pattern is never trapped
- [ ] Using the decoy key disables it and creates a new one automatically
- [ ] The trap app can't reach the real app's data or keys
- [ ] The trap expires on its own
- [ ] The quality gate passes

## Starter prompt for Tirion

> Add decoys to demo-shop/: the paths /.env, /wp-admin, /backup.sql, /phpmyadmin and /.git/config, and a fake API key served inside a fake config file. Log decoy hits and any use of the decoy key. Build trap/: a separate, locked-down container with a fake admin login and fake data that responds slowly and records what visitors try. It must have no network access to the demo shop's data and no real secrets. When Responder marks a visitor as trapped (with an expiry), the demo shop routes all their requests to the trap. When the decoy key is used, disable it and issue a new decoy key. Add tests. Keep the SonarQube checks passing.

## Watch out for

- Never put a real key in a decoy. The decoy key must be useless everywhere.
- QuillPrint has no public SSH port, because access goes through Cloudflare Tunnel and Tailscale. The decoy SSH server for a cloud server with a public port 22 came later, in [phase 12](12-phase-ssh-watch.md).
- If time runs short, keep decoy detection and drop the fake app.
