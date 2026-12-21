# Night Watch docs

Planning docs for my WeMakeDevs **Night Shift** hackathon entry, built solo.

These are plans only. The project's code, agents and SonarQube project must be created during the hackathon, and Tirion must be the main tool that writes the code. When the public repo exists, copy this `docs/` folder into it.

## Phases, in build order

| File | Phase |
|---|---|
| [00-overview.md](00-overview.md) | The idea, the rules, scoring and safety rules. Read first |
| [tech-stack.md](tech-stack.md) | Languages, frameworks and tools, and what's left out |
| [data-model.md](data-model.md) | How SQLite keeps records in order and correct, and the tables |
| [01-phase-setup.md](01-phase-setup.md) | Phase 1: tools, accounts, repo, SonarQube |
| [02-phase-demo-world.md](02-phase-demo-world.md) | Phase 2: demo print shop and traffic script |
| [03-phase-core-agents.md](03-phase-core-agents.md) | Phase 3: Sentinel, Analyst, Commander, Responder |
| [04-phase-crash-safety.md](04-phase-crash-safety.md) | Phase 4: checkpoints and the pull-the-plug test |
| [05-phase-trap.md](05-phase-trap.md) | Phase 5: decoys and the fake admin app |
| [06-phase-fixer-judge.md](06-phase-fixer-judge.md) | Phase 6: Tirion fix, SonarQube gate, pull request |
| [07-phase-reporter.md](07-phase-reporter.md) | Phase 7: the morning report |
| [08-phase-dashboard.md](08-phase-dashboard.md) | Phase 8: live, read-only 2D dashboard |
| [09-phase-night-runs.md](09-phase-night-runs.md) | Phase 9: practice run and the official 6-hour run |
| [10-phase-key-keeper.md](10-phase-key-keeper.md) | Phase 10 (stretch): staged key rotation |
| [11-phase-submission.md](11-phase-submission.md) | Phase 11: README, demo video, submission |
| [12-phase-ssh-watch.md](12-phase-ssh-watch.md) | Phase 12: decoy SSH server, detection and expiring blocks |
| [decisions.md](decisions.md) | Open decisions and the decision log |

Each phase file has the same parts: goal, what to build, steps, done when, a starter prompt for Tirion, and what to watch out for.

## If something has to be cut, cut in this order

1. Phase 10, Key Keeper
2. The fake admin app in phase 5 (keep decoy detection)
3. Dashboard extras in phase 8 (keep the live pipeline graph)
4. The live QuillPrint connection (stay on the demo shop)

Never cut phases 1, 3, 4, 6 or 9. Without them the entry doesn't qualify, or it loses the "both tools together" points.
