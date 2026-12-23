# QuillPrint log replay: 22 Dec 2026

Night Watch's detection rules read three days of the real request log of QuillPrint, a college
printing startup run by this project's author. **This was a replay of a log, not a live deployment.**
Night Watch was not running on QuillPrint and blocked nothing there.

## Totals

| What | Count |
|---|---|
| Log window (Asia/Kolkata) | 19 Dec 23:10 to 22 Dec 23:08 |
| Requests read | 23,958 |
| Scanners flagged as attacks | 60 |
| Requests those scanners made | 591, every one answered 404 |
| Requests for well-known secret files or admin pages among them | 165 |
| Scanners first seen between 10 PM and 6 AM | 37 of 60 |
| What the rules would have done | trap 59, slow down 1 |
| False alarms | 1 (a busy real user would have been slowed down for a few minutes) |
| Unclear, watched only | 1 |

## How it was done

1. The server's request log was read once, read-only, with the owner's permission.
2. On that server, in memory, every address was replaced by a keyed hash with a random key that was
   never saved. Query strings were dropped, and paths were hashed unless they were on Night Watch's
   decoy list or one of five plain route names.
3. The hashed rows went through the same Sentinel, rule-based Analyst and policy code as in this
   repository (commit `d949527`), with default thresholds and the original timestamps, in 5-second
   steps. No AI model saw any of it.
4. The hashed rows were deleted after counting. Only the totals above are published.

## Limits of this test

- It used the rule-based answers, not the AI agents, because no log data was to leave the owner's machines.
- The log has no user agents, so that signal was missing. One address counts as one visitor.
- It covers one server's request log, not every request to QuillPrint.
- "Scanner" means the address asked for files no real user asks for. Who ran them is unknown.
- The false alarm shows that the default thresholds need tuning for a print shop's traffic before
  this could guard QuillPrint live.
