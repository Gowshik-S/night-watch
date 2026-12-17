# Phase 3: Core agents

## Goal

The agents notice a traffic spike, decide whether it's an attack or a real rush, and take a safe action.

## The four agents

### Sentinel (plain code, no AI)

- Reads the request log every few seconds.
- Works out simple signals for each visitor and each shared address:
  - requests per second
  - which pages, and whether the visits look like normal browsing
  - failed logins
  - decoy page hits (phase 5)
  - server cost: upload size and response time
- Raises an **incident** when a signal crosses a threshold. The incident holds the numbers, not raw logs.

### Analyst (AI)

- Receives the incident and its numbers.
- Answers in a fixed format: `attack`, `real_rush` or `unclear`, a confidence level, the type of attack if any, and the evidence in plain words.
- Never sees raw logs or secrets.

### Commander (AI inside fixed rules)

- Picks **one** action from a fixed list:

| Action | Meaning | Limit |
|---|---|---|
| `watch` | Do nothing yet, look again soon | None |
| `slow_down` | Temporary rate limit on that visitor or address | Expires on its own |
| `trap` | Send that visitor to the fake admin app (phase 5) | Expires on its own |
| `request_fix` | Ask the Fixer for a code fix (phase 6) | Needs a real weak spot |
| `escalate` | Leave it for me in the morning report | None |

- Plain-code rules override the AI. For example: `unclear` can never become a block; decoy hits allow `trap` (with at least two hits or a confident attack verdict, never for a real rush, and only on the visitors that hit them); a shared address with normal browsing can never be blocked fully.

### Responder (plain code, no AI)

- Carries out the chosen action on the demo shop.
- Every limit has an expiry time and is removed automatically.
- Each action has a unique ID, so it is never applied twice (needed for phase 4).
- Records every action for the Reporter.

## Steps

1. Ask Tirion to build Sentinel and its thresholds, with tests using recorded traffic.
2. Ask Tirion to build Analyst and Commander as Omega agents with fixed output formats.
3. Ask Tirion to build Responder with expiring limits and action IDs.
4. Connect them as an Omega team where each agent hands work to the next (see Omega recipes 45 and 46).
5. Run a student rush and a bot flood and check the decisions.

## Done when

- [ ] A bot flood is detected and slowed down
- [ ] A student rush is detected and let through
- [ ] Every limit disappears on its own after it expires
- [ ] An `unclear` result never blocks anyone
- [ ] Each decision is logged with its evidence
- [ ] The quality gate passes

## Starter prompt for Tirion

> In agents/, build an Omega agent team for Night Watch. Sentinel is plain code: it reads the demo-shop JSON request log, computes per-visitor and per-address signals (requests per second, path mix, failed logins, decoy hits, bytes and duration) and raises incidents with numbers only. Analyst is an agent that returns attack, real_rush or unclear with confidence, attack type and evidence, in a fixed schema. Commander is an agent that picks one action from watch, slow_down, trap, request_fix or escalate, and plain-code rules override it (unclear can never block; shared addresses with normal browsing are never fully blocked). Responder is plain code that applies the action with an expiry and a unique action ID so it never runs twice. Use the handoff pattern from examples/cookbook/45-triage-handoff-desk. Add tests with recorded traffic. Keep the SonarQube checks passing.

## Watch out for

- Thresholds will need tuning after the practice night. Keep them in one config file.
- The AI should explain decisions in plain words, because those words go into the morning report.
- Cap model calls per incident so a big flood doesn't create a big bill.
