# Phase 10 (stretch): Key Keeper

## Goal

When there is strong evidence that a real key has leaked, rotate it safely: staging first, then production, with checks and automatic rollback.

Build this only after every other phase works. It is the first thing to cut.

## Needs first

A **staging copy** of the app, with its own keys, that matches production closely.

## The safe order

Never switch off the old key before the new one is proven:

1. **Create** the new key while the old one still works.
2. **Staging:** switch staging to the new key and run checks (health, login, order flow).
3. **Production:** if staging passes, switch production to the new key and run the same checks.
4. **Finish:** only after production passes, revoke the old key.

If any check fails, switch back to the old key, which still works, and put it in the morning report.

"Rollback" means "don't finish the swap yet", not "restore a leaked key". Restoring a leaked key would keep the attacker inside.

## Which keys it may rotate by itself

| Key | Automatic? | Why |
|---|---|---|
| The app's database password | Yes | Both ends are under my control, and it's easy to check |
| Internal tokens between my services | Yes | Same reason |
| Login signing key | No | Rotating it logs out every customer |
| Payment and WhatsApp keys | Plan only, I approve | They change in Razorpay's and Meta's dashboards; a mistake stops payments |
| Decoy keys (phase 5) | Yes, always | They're fake |

## When it may start

- Only on strong evidence that a **real** key was used from an unknown place.
- A decoy key being touched only means rotating the decoy, never real keys.

## Steps

1. Create the staging copy.
2. Ask Tirion to build the rotation steps as an Omega workflow with checkpoints (so a crash mid-rotation resumes safely).
3. Test a full rotation and a failed rotation (rollback) on staging and the demo setup.
4. Only then allow it on production, for the automatic keys in the table.

## Done when

- [ ] A full rotation passes on staging, then production
- [ ] A failing check rolls back and keeps the app working
- [ ] A crash mid-rotation resumes safely without leaving two half-states
- [ ] Payment and WhatsApp keys only ever get a written plan
- [ ] The quality gate passes

## Starter prompt for Tirion

> Build the Night Watch Key Keeper as an Omega workflow with checkpoints. For an allowed key type (app database password, internal service token), it creates a new key while the old one stays valid, switches staging and runs health, login and order checks, then switches production and runs the same checks, and only then revokes the old key. If any check fails, it switches back to the old key and records the failure. Each step is idempotent so a crash mid-rotation resumes safely. For payment and messaging keys it only writes a rotation plan for human approval. Keep the SonarQube checks passing.

## Watch out for

- Restarting the app to load a new key can cause a few seconds of downtime. Check how the app reloads keys first.
- Never log key values, old or new.
