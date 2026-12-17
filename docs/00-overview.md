# 00 Overview

## The idea in one line

A team of AI agents guards a website overnight: it tells attacks from real rushes, traps attackers, has Tirion fix the weak spot they hit, and leaves a morning report.

## The problem

When traffic suddenly jumps, there are two very different reasons:

- **An attack:** bots flooding pages, guessing passwords or scanning for secret files. It wastes server power and can steal data.
- **A real rush:** a whole class uploading assignments before a deadline. These are real customers and must not be blocked.

At first the two look the same. Simple protection often blocks the real users too, especially when many of them share one college Wi-Fi address. Night Watch makes that judgement call and only takes safe, reversible actions.

## What the hackathon requires

- Built with **Tirion** (Sonar's coding agent) as the main tool. Other tools are allowed but must be listed in the README.
- Agents run on **Omega** (Future AGI's agent framework).
- A public GitHub repo with an open-source license, a README and no secrets.
- The **SonarQube Cloud** quality gate passing on the main branch. The event's gate can't be changed or weakened.
- The agents run **unattended for at least 6 hours**, with a timestamped log. Answering an agent counts as touching it.
- The **pull-the-plug test:** stop the program mid-job, start it again, and it continues from the last saved step without redoing finished work.
- A demo video of **3 minutes or less** showing Tirion, the agents working and the pull-the-plug test.
- The feedback form on Tirion and Omega.
- Disqualified: faked logs, staged demos, recycled projects, or employer code, data or secrets.

## How it is scored (100 points)

| Points | What is judged | How Night Watch earns it |
|---|---|---|
| 25 | Use of Tirion and SonarQube | Tirion writes the project and every fix; SonarQube issues are found and fixed visibly |
| 25 | Use of Omega | Agents with clear roles that hand work to each other, saved progress, long unattended run with a readable log |
| 20 | The two tools working together | Omega agents hand every code change to Tirion, and nothing merges until SonarQube passes it (the page's "Best" level). Also the tie-break |
| 20 | Would a real team leave this running? | AI only recommends; plain code acts; every limit expires; real customers are never blocked for good |
| 10 | Demo video | One clear story in 3 minutes, told on the live dashboard |

## The agent team

| Agent | Uses AI? | Job |
|---|---|---|
| **Sentinel** | No | Reads request logs and raises an incident when something looks unusual |
| **Analyst** | Yes | Decides attack, real rush or unclear, with evidence |
| **Commander** | Yes, inside fixed rules | Picks one action from a fixed list |
| **Responder** | No | Carries out the action safely; every limit expires |
| **Fixer** | Tirion | Writes the code fix and a test for the attacked weak spot |
| **Judge** | No | Accepts the fix only if tests, traffic replay and SonarQube pass; opens a pull request, never merges |
| **Reporter** | Yes | Writes the honest morning report |
| **Key Keeper** (stretch) | No | Rotates keys on staging, then production, with checks and rollback |

A live, read-only **dashboard** shows which agent has each incident and what it decided (phase 8).

**Golden rule:** AI agents think and recommend. Plain code takes every action. A wrong AI answer can never cause damage by itself.

## How one night works

1. Start the agents and the traffic script, which sends random waves through the night.
2. Sentinel spots a spike and raises an incident.
3. Analyst decides attack or rush; Commander picks an action.
4. Responder slows the traffic down or sends it to the trap. Every limit expires on its own.
5. If a real weak spot was hit, Fixer (Tirion) writes a fix and Judge checks it, then opens a pull request.
6. Omega saves progress after every step, so a crash resumes where it stopped.
7. In the morning, Reporter writes what happened, including what went wrong.

## What goes in the public repo

```
agents/        the agent team (TypeScript, required by Omega)
demo-shop/     a small new print-shop app the agents guard
trap/          the fake admin app, in its own locked-down container
traffic/       rush, bot flood, scanner and password-guessing traffic
dashboard/     live, read-only 2D view of the agents working
runs/          logs and morning reports
docs/          these plans
docker-compose.yml   runs everything, so judges can try the crash test
```

## QuillPrint and privacy

- QuillPrint's code stays private and never goes into this repo, into Tirion or into SonarQube.
- QuillPrint may connect later, read-only, through its logs.
- Customer data, IP addresses, server addresses and anything about Instana stay out of the public logs.
- The story can be told in the README and video: "I run a print platform and faced a real registration flood, so I built this from scratch."

## Safety rules

- Only my own sites. Big traffic waves go to the demo shop, never to live QuillPrint.
- No payments, real orders, OTPs or WhatsApp messages.
- Real customers are never blocked permanently.
- Production key changes need checks and automatic rollback (phase 10), and payment keys are never rotated automatically.
- Tell the judges the attacks are planned drills that I generated myself.
- List Claude in the README as used for planning.
