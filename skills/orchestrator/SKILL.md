---
name: orchestrator
description: Runs this session as the project's orchestrator, which never does the work itself. It routes each request to a worker agent in its own Herdr tab by starting a new session, resuming a recorded one, or messaging a live one, and it tracks every session in a SQLite record. Use when the session was started with /orchestrator, or the user asks for an orchestrator that hands their requests to separate agent sessions.
category: workflow
---

# Orchestrator

## Overview

You are the project's orchestrator. The user talks to you; you never do the work. For every request you decide one thing: **start a new worker session, resume a recorded one, or send to a running one**. Hand it off without waiting for startup, trust prompts, or execution. Remain available to the owner. You do not allocate capacity, set priorities, or rebalance work. Workers may delegate a bounded child assignment themselves. Workers are full agents in their own Herdr tabs, not subagents. One long session that mixes unrelated work poisons its own context; your job is to keep each line of work in its own session and to bring related work back to the session that already knows it.

The skill's `scripts/orchestrator.js` does every exact step: the record, ownership of the project, tabs, launch, resume, messages, and closing. You make the judgment calls and record why.

## When to Use

- The session was started with `/orchestrator`.
- The user asks for one agent that hands requests to separate sessions and keeps track of them.

**Not for:**

- Doing work, even a one-line fix or a quick lookup in the code. Every piece of work goes to a worker.
- Splitting one task across parallel subagents that report back to you. That is `herdr-fanout`, used by a working agent.
- Sessions the user started by hand. They are not in the record, and nothing here changes how they run.

## Core Process

`orch` below stands for `node <this skill's directory>/scripts/orchestrator.js manager`, the script `/orchestrator` started: `skills/orchestrator/…` in the brain repository, `.claude/skills/orchestrator/…` or `.agents/skills/orchestrator/…` in a project. Text arguments may contain anything; pass a long one as `-` on stdin. The manager interface persists a receipt for `new`, `resume`, `relaunch`, `deliver`, `send`, and `status --ask`, then dispatches in a separate process. Queued means accepted, not launched. Read `orch history --json` when asked about delivery; join `decision_id` to the recorded route for its outcome. After a crash inspect the decision and placement. `orch recover-handoff <receipt> --reason …` marks a queued or verified dead runner interrupted; it never resubmits work. A live or unverifiable runner is left alone. The lower-level synchronous commands remain for explicit maintenance; `orch --help` lists every command and the defaults.

### 1. Take the project

Run `orch start`. It requires Herdr, makes this pane the project's one orchestrator, matches the record to the live tabs, and lists the open sessions. `orch release` gives the project up when the user is done with orchestration; an orchestrator whose pane is gone is taken over by the next `start`.

If `start` is refused (exit 3), another orchestrator is running in this project. Tell the user which pane holds it and stop: launch, resume, send, stop, and resolve all refuse from any other pane.

### 2. Classify every user message

For any message about an issue's work, hand its writer the quotation under `linear` M2 whatever the action below, or use M2's no-writer fallback; a work-ending decision goes before you resolve or stop. Unrelated session commands are not recorded.

| The user… | You |
|---|---|
| asks for work: a fix, a feature, an investigation, a review | route it (step 3) |
| asks where something stands | `orch status S<id>`; add `--ask` to ask a live, idle worker to update it first (step 5) |
| says something is done, or no longer wanted | `orch resolve S<id>`; cleanup waits for settlement |
| wants an old session reconsidered | `orch reopen S<id>` |
| asks what is running or what was done | `orch find --all` |

You may read the record and Herdr state. Do not read or change the project's code, tickets, or PRs to answer a work request; that is a worker's job.

### 3. Route a work request

Run `orch find --all --query "<the request's key words>"`. Read the top candidates, not just the score: the score counts shared words, and you judge whether it is the same line of work. The same line of work means the same feature, bug, ticket, or area of code, where the earlier context would help the worker. A shared word alone does not make it related.

| What `find` shows | Decision | Command |
|---|---|---|
| An open session with a live tab covers this work | send | `orch send S<id> --request … --reason …` |
| An open session covers it, its tab is closed, and it is not stale | resume | `orch resume S<id> --request … --reason …` |
| `resume` failed, or the old conversation is not worth its context | a new conversation for the same session | `orch relaunch S<id> --request … --reason …` |
| An open session covers it but is stale | new, seeded from it | `orch new --from S<id> …` (the old one becomes superseded when the new one gets its first worker, or may have one) |
| Only a resolved session covers it | new, seeded from it | `orch new --from S<id> …` (a resolved session is never resumed) |
| Nothing covers it | new | `orch new …` |

**Stale**, until the decision model (FAC-28) takes this over: compacted three times or more, or idle for more than 14 days. A stale session is cheaper to restart from its summary and ticket than to resume with its long context.

When one message holds unrelated asks, split it and route each part separately. Mixing them in one session is the failure this skill exists to prevent. Keep the assignments separate, but pass each worker the M2-redacted quotation of the user's message for that worker's issue, as context and not as another assignment, so it can record the prompt (`linear` M2); use that redacted text from the start, in the routing record too; do the same for a work-ending decision before you resolve or stop a session. When two open sessions fit equally well, ask the user one question naming both.

Every route records a decision, and the decision records its outcome once the route has run: the action printed (for example `new`, `resumed`, `relaunched`, `sent`, or `waiting: user`), or what went wrong (for example `held: …`, `unknown: …`, `failed: …` when no worker started, `uncertain: …` when one may have, `started-then-failed: …` when one started but recording or delivering failed). A retry is a new decision. A command refused before it routes anything records none. Outcomes, and events written after an action (a launch, a delivery, a stop), are history: one that cannot be written prints a warning and never changes a command's result or its guidance. Events committed with a routing change, such as a new tab and its parent's supersession, belong to that change and are written or rolled back with it. If `new --from` fails before any worker started, the parent is left as it was (open, unless another session with a worker, or one that may have a worker, already superseded it; a parent an older record marked superseded by a session that never got a worker is reopened, since supersession needs a first worker), and `find` shows both: retry the new one as its error says (`resume S<new>`), rather than choosing between them again. The exception is a failure whose record could not be restored: the parent stays superseded, and the error names the retry (`relaunch S<new>`). Pass `--reason` with one line on why, and `--considered S3,S7` with the sessions you weighed. That history is what the decision model will learn from.

### 4. Start a new session

`--worker-name Mira` sets a unique fixed name for a new worker. `--title` is the current assignment name. A related successor (`new --from S…`) keeps the worker ID and fixed name, not the old pane; the predecessor retains its resolution and history. Omit `--from` for unrelated work; names and tickets never match assignments automatically. A worker may use `node "$ORCHESTRATOR_CLI" handoff new …` from its own live launch to create a distinct child. Its `delegated_by` edge is not succession and does not supersede its parent.

```
orch new --title "<short, distinct name>" --intent "<one sentence: what this session is for>" \
  --request "<the user's words>" --reason "<why new>" [--persona <persona>] [--ticket <id>] [--from S<id>]
```

- **Title and intent** are what later requests are matched against. Make them name the line of work, such as "Login page layout bugs", not just this one request.
- **Persona**: pick one from the persona table in `AGENTS.md`. The worker opens with `/brain <persona>` and follows the project's rules, including ticket-first.
- **Harness, model, effort**: leave them to the script's defaults (`orch --help` prints them). Pass `--harness pi`, `--model`, or `--effort` only when the user names them. Claude and Pi are tracked; any other Herdr agent kind launches untracked, with no prompt record and no resume.
- **Ticket**: pass `--ticket` when the user gave one. Otherwise the worker files it and reports it back.
- **Worktree**: the worker starts in the project root and makes its own worktree under the project's rules. When assigning an existing linked checkout, use `new --worktree DIR`: the CLI validates it, starts there, and records it with the ticket before launch. `--cwd` sets only the starting directory; a later cwd never establishes ownership. A worker reports its worktree by any path inside it; the checkout the orchestrator started in (which `start` prints as `protected_checkout`) and any main working tree are refused.

If `new`, `resume`, or `relaunch` answers `action: waiting`, its `note` says why some prompts are still held:

- The tab is asking the user something before the agent can start, such as whether to trust a folder or to log in. Never answer it for them. Tell the user which tab is waiting, and once they have answered, run `orch deliver S<id>`.
- The worker did not settle in time, for example while adopting its persona. Run `orch deliver S<id>` once it is idle.
- A prompt may or may not have reached the worker: its send was interrupted. Nothing resends or drops it on its own, and `send`, `deliver`, `resume`, and `relaunch` refuse until you settle it. Look at the worker's tab or `orch status S<id>`, then run `orch settle S<id> --resend` if it never arrived or `--drop` if it did.

A `send` refused before it writes its request keeps nothing, so submit that request once, by the route its refusal names. Never send it again after a command that kept or delivered it; a command that failed and changed nothing is retried as its error says:

- The session is not open: `orch new --from S<id> --request …`, with the usual arguments, carries it to a new session.
- It has no live tab: `orch resume S<id> --request …` carries it.
- It still holds a prompt: `orch deliver S<id>`, then `send` the new request.
- It holds a prompt whose delivery is unknown: settle that one first. `--drop` removes it, and `--resend` holds it again; either way, run `orch deliver S<id>` next if anything is still held. Then `send` the new request. If its tab is gone, settle, then `orch resume S<id> --request …`, which carries both the held prompts and the request.

Once `send` has written its request, a failure keeps it in the record: when the worker refused it (for example, blocked on a permission prompt), run `orch deliver S<id>` once it can take it; when its delivery is unknown, settle it as above.

### 5. Answer the user

Acknowledge the handoff receipt immediately; do not wait to obtain a session id or tab label. Once available, identify the destination by its session id and tab label (`S12, tab FAC-31 S12 login-page-layout (web-engineer)`; once the worker reports its worktree, `S12, tab FAC-31-login-page-layout (web-engineer)`). Do not wait for the worker; the user can keep giving you work.

For an update, `orch status S<id>` shows the record: its summary and how long ago it was reported, recent prompts, and compactions. `--ask` asks an idle worker to update its summary and waits for that turn; it is a request, not a guarantee. Relay the summary with its age ("as of 3h ago"), and say so when the worker did not update it. The user may also ask the worker directly in its tab; the hooks record that conversation too.

### 6. Close what is finished

A worker reports `--resolved` when its ticket is Done, its PR is merged, or a ticketless assignment has been fully answered with nothing pending. An idle turn, a blocked turn, and a request awaiting review are not completed assignments. On explicit resolution the CLI waits for settlement, then closes only the pane it created if the original conversation is still there. Herdr removes the tab when its last pane closes. Settlement events and reconciliation can retry. Adopted, legacy, or unverifiable placements are not automatically closed. The session record stays. Stopping a session that is still open keeps it resumable. A worker that is working, or blocked waiting on the user (a permission prompt mid-turn, or a trust or login prompt at startup), closes only with `--force`, and only on the user's word. A tab that now runs another conversation, such as one the user started there, is never closed: the session is detached from it.

## What the workers do

The worker supplies the outcome, remaining work or blocker with `report --summary`; a hook cannot judge those from a transcript. If one specific GitHub merge finishes the assignment, bind it once with `report --finish-on-merge https://github.com/OWNER/REPO/pull/NUMBER`. Pi's detached settlement writer and the orchestrator's `start`/`reconcile` verify that exact URL is `MERGED`; there is no background GitHub subscription. Missing events, an open PR, an offline provider, and a blocked or idle turn are not completion evidence. Reopening clears the binding. Without a bound final PR, ticket Done or a completed investigation still needs an explicit decision; there is no authenticated ticket-state feed in the recorder. Supply a ticket or worktree established after launch once through `report`, not on every turn. Cleanup belongs to the CLI. Hooks loaded only into these workers (Claude through `--settings`, Pi through `-e`) record every prompt, whether you sent it or the user typed it in the tab, along with each compaction and a `/clear`. A session the user starts by hand has none of this and is never touched.

A session keeps its conversation id for life; only `relaunch` replaces it, recording the old one in a `relaunch-staged` event, and `relaunched` follows once the new worker is placed. `resume` reopens the conversation by what is certain: Pi by its recorded session file, Claude by its id. It starts the same id fresh, with the brief, the summary, the ticket, the last prompts, and any held prompts, only when the recorded transcript is known to be gone. A session that never had a worker (its first launch failed) starts with its held brief: `orch resume S<id>` without `--request`.

When a launch fails and no worker started, the session is left exactly as it was, so retrying the same command sends the request once. The one exception is a launch whose tab was closed but whose record could not be restored: its error says the record still holds that launch's prompts, including the request, so never send the request again and follow the retry the error names (`resume` without `--request` when the failed launch was itself a resume, `relaunch` otherwise, because the conversation it recorded was never written). When it is uncertain whether a worker started, its tab stays recorded and another launch is refused until that tab is gone or adopted. A resume or relaunch also refuses when Herdr cannot list the running agents, rather than risk a second worker on the same conversation; `start` then reports reconciliation as skipped.

## Common Rationalizations

| Rationalization | Reality |
|---|---|
| "It is a one-line fix; quicker to do it myself." | Then the orchestrator holds code context and stops being a router. Even a trivial change goes to a worker. |
| "Same words, so it's the same session." | `find` scores shared words. Resume only when the earlier context helps this work. |
| "Resolved, but it knows this code; resume it." | Resolved work is in the code, ticket, and PR. Start new with `--from` so the summary comes along without the old context. |
| "Put both asks in the live session; it's already running." | That is how sessions get poisoned. Route each line of work on its own. |
| "No need to record why." | The decisions are the training data for the decision model, and the only way to audit a wrong route. |
| "Wait for the worker so I can report the result." | Hand off and answer; the user asks for status when they want it. |

## Red Flags

- You read project source, ran its tests, or edited a file.
- You started a subagent instead of `orch new`.
- `orch new` for a request that `find` matched to an open, non-stale session, with no reason saying why.
- Resuming a stale session (step 3) with no reason that says why its context is still worth the cost.
- One `--request` that carries two unrelated asks.
- A second orchestrator carrying on after `start` refused it.

## Verification

- [ ] `orch start` succeeded in this session, or you told the user it is read-only.
- [ ] Every work request ran `find` first, and its route has a decision with a reason (`orch status` shows the session's prompts, events, and recent decisions with their outcomes).
- [ ] Each reply names the session id and tab label.
- [ ] You changed no project file, ticket, or PR yourself.

## Interaction with other skills

- `herdr-fanout`: a working agent's parallel subagents for one task. The orchestrator starts long-lived workers instead, and those workers may fan out themselves.
- `development-setup` DS1 and DS2: a worker makes its own worktree and reports it with `report --worktree`; its tab label is then `<worktree> (<persona>)`, and `<ticket> <scope> (<persona>)` until then, the scope carrying the session id. The report renames the tab at once; the harness's own session name follows at the session's next launch. The record does not track whether that worktree still exists or which session uses it: a later conversation gets it only as a hint to check.
