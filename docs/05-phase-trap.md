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
- Records what the attacker tries, for the morning report.
- Runs in **its own locked-down container**, with no access to the real app, its database or any real key.

### How a visitor gets trapped

1. Sentinel sees a decoy hit and raises an incident.
2. Commander chooses `trap` (rules always allow this for decoy hits).
3. Responder marks that visitor as trapped, with an expiry.
4. The demo shop sends all their later requests to the trap app.
5. If the decoy key was used, Responder disables that fake key and issues a new decoy. Because the key is fake, this is safe to do automatically.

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
- Skip a fake SSH server: QuillPrint has no public SSH port, because access goes through Cloudflare Tunnel and Tailscale. Say that in the video.
- If time runs short, keep decoy detection and drop the fake app.
