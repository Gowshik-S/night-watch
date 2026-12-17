# Phase 11: Submission

## Goal

Everything the judges need is submitted, clear and honest.

## What to submit

- [ ] Public GitHub repo, created during the hackathon, with an open-source license
- [ ] README that explains what the agents do and how to run them
- [ ] SonarQube Cloud project link, quality gate passing on `main`
- [ ] Run log showing 6+ unattended hours, in `runs/`
- [ ] Demo video of 3 minutes or less
- [ ] Feedback form on Tirion and Omega (what worked, what broke, what's missing)
- [ ] Optional: X and LinkedIn post links, for the social media bonus

## README must include

1. The problem in two lines: attack or real rush.
2. A diagram of the agent team and how they hand work to each other.
3. How to run it: `docker compose up`, plus the `.env.example` values.
4. How to try the pull-the-plug test yourself.
5. How Tirion and SonarQube were used, with links to pull requests where SonarQube issues were found and fixed.
6. Safety rules: AI recommends, plain code acts; limits expire; no merges without a human.
7. Honesty notes: the attacks are planned drills I generated; any planted weak spots are listed; other tools used (Claude, for planning) are listed.
8. Known limits.

## Demo video plan (3 minutes or less)

Record the live dashboard full screen, with my face cam in a small corner. Speed up quiet stretches; keep real speed for decisions, the Tirion fix and the crash test.

| Part | Show |
|---|---|
| 1. The hook | "I run a print platform. A student rush and a bot attack look the same. My agents tell them apart while I sleep." |
| 2. Tirion building | Tirion writing code, a Vortex row catching an issue, and the fix |
| 3. A night in fast-forward | On the dashboard: a rush let through, a flood slowed down, a scanner trapped |
| 4. Tirion fixes the hole | Attack, Tirion fix, Judge checks, SonarQube pass, pull request |
| 5. Pull the plug | Kill the program mid-incident; the dashboard freezes, then shows "picked up again from step X" |
| 6. The morning report | The report, including what went wrong |

## Social posts (optional bonus)

- Post on **both** X and LinkedIn, say it's for the Night Shift hackathon, and tag Sonar, Future AGI and WeMakeDevs in both.
- X: @SonarSource, @FutureAGI_, @WeMakeDevs
- LinkedIn: Sonar, Future AGI, WeMakeDevs
- The posts must be live before submissions close.

## Final checks

- [ ] No secrets anywhere in the repo history (scan with gitleaks)
- [ ] No QuillPrint code, customer data, IP addresses or Instana details
- [ ] The repo runs from a fresh clone by following the README
- [ ] Video is 3 minutes or less and shows all the required parts
- [ ] Submit early, not at the last minute
