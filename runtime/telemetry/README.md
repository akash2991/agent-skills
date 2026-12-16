# Factory telemetry

What an agent session did, recorded by the harness's own hooks and plain code. The agent is not told, is not asked for anything, and sees no output from it: no instruction, skill, persona or command mentions it, and a hook prints only what its harness requires of a hook that changes nothing.

It records what no other source holds: how long an agent waited on a person, how often a person stepped in, the commits, pushes, pull requests and test runs of a session, permission prompts, compactions, failed turns, and which session started which. Token usage and cost stay in Langfuse.

## What is stored

One line per event in `~/.local/state/agent-brain/telemetry/events-YYYY-MM-DD.jsonl` (set `AGENT_BRAIN_TELEMETRY_DIR` to move it). The recorder creates the directory and files with modes `0700` and `0600` and verifies ownership, type and permissions before using them. It skips unsafe paths, including a symlink at the store directory or day file, without changing them or failing the hook. Use a directory you own on a filesystem with POSIX permissions. There is no queue, lock or background process: each event is one short append.

Metadata only. An event holds the event kind, harness, session id, model, tool name, skill name, tool outcome (when known), and where it happened: checkout, project, branch, Herdr pane, tab and workspace. It never holds a prompt, a command, a tool's input or output, or a file's content. A prompt is stored as its length. Simple shell commands are reduced to act kinds (`test`, `commit`, `push`, `pr.create`, `pr.merge`, `spawn`, `dispatch`). Only an unambiguous literal destination argument to a recognized launch or dispatch is kept. The classifier skips complex shell structure it cannot interpret safely; these acts are not an exhaustive command history.

Set `AGENT_BRAIN_TELEMETRY=off` in the environment to record nothing.

## What is derived, and from where

| Field | Source |
|---|---|
| `project`, `root`, `branch` | The files git keeps in the checkout. A linked worktree reports the main checkout as its project. |
| `ticket` | The first ticket-shaped name (`TEAM-123`) in the branch, then the worktree folder, then the Herdr tab label. `ticketFrom` says which. A heuristic: common look-alikes such as `release-2026` are skipped. |
| `persona` | A subagent's type when the project has a persona of that name; otherwise the `(persona)` suffix of the Herdr tab label. `personaFrom` says which. |
| `pane`, `tab`, `workspace` | Herdr's environment variables. The tab label is asked from Herdr only at a session start or a prompt, with a short time limit. |
| A session's parent | Computed when reading (`read.cjs`): the session that started an agent in this session's pane shortly before it began, else the first other session to send that pane a prompt. |

## Harnesses

`harnesses.json` defines each harness's settings file, hook format, native event mapping and tool-outcome signal. An event the entry does not map is dropped. Claude Code reports success and failure with separate native hooks, and Pi supplies an `isError` boolean. Codex 0.172.0's Bash hook exposes [output text, not a structured outcome](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/core/src/tools/context.rs#L506-L513). There is no verified outcome signal for the Antigravity adapter. Codex and Antigravity record tool calls without `ok`; neither the absence of an error nor words in tool output count as success or failure.

| Harness | Registered in | Cannot report |
|---|---|---|
| Claude Code | `.claude/settings.json` (command hooks) | — |
| Codex CLI | `.codex/hooks.json` (command hooks) | tool outcomes, subagents, failed turns, compactions, session end. Hooks run only after a person trusts them in Codex. |
| Antigravity CLI | `.agents/hooks.json` (named hooks) | tool outcomes, permission prompts, subagents, failed turns, compactions, session end. It has no prompt event: the first model call after a turn ends counts as the prompt. |
| Pi | `.pi/settings.json` (extension `pi.cjs`) | permission prompts, subagents, failed turns |

A reader gets no zero for what a harness cannot report: the field is absent.

## Registering

`agent-brain pull` registers every harness in the registry, keeping every other setting. To register one, prove it, and see what it reports:

```bash
agent-brain onboard                      # every known harness
agent-brain onboard codex                # one
agent-brain onboard codex --check        # events real Codex sessions sent from this project in the last 7 days
# Run this from the brain source checkout, not from a project:
agent-brain onboard newcli --like codex --config .newcli/hooks.json --label "New CLI"
```

The probe runs the registered hook once by hand with a sample tool call and a throwaway store, and passes only if one normalized event arrives, the command text is not in it, and the hook printed exactly what the harness expects. `--check` is the proof that a real session reaches the store.

Onboarding preflights all selected settings files before changing any. `--like` only runs in the brain source checkout and adds a harness that uses a known hook shape (Claude Code's and Codex's `hooks.<Event>` groups, or Antigravity's named hooks). It validates the new settings file before writing either it or the registry. Commit the source definition and distribute it with `agent-brain pull`, which installs the registry and registers its hooks together. A project's ordinary `onboard` uses the registry from its last pull; it never edits that registry. A harness with a different hook mechanism needs its own adapter here, as Pi has.

## Reading

```js
const { load, summarize } = require('./read.cjs');
const sessions = summarize(load({ days: 7 }));
```

Summaries include attribution where known and counts for the events the harness can observe. `waitMs` sums observed turn-end-to-prompt gaps; `blockedMs` sums gaps from permission requests to the next non-permission, non-notification event. Neither includes an open interval. `toolFails` counts failed tool calls; `testFails` counts those classified as test runs, not individual test cases or shell exit statuses. Each failure total is absent when the harness lacks outcome coverage or a relevant tool event has no outcome. Subagent, permission, compaction and failed-turn counts, `blockedMs`, and `ended` are also absent when the source events aren't available; a supported count with no matching event is zero.

## Files

- `core.cjs`: normalize a native payload, derive the fields above, append the line.
- `collect.cjs`: the command a command-hook harness runs.
- `pi.cjs`: the Pi extension.
- `read.cjs`: load and summarize.
- `harnesses.json`: the registry.
