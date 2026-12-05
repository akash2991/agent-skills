# Factory telemetry

What an agent session did, recorded by the harness's own hooks and plain code. The agent is not told, is not asked for anything, and sees no output from it: no instruction, skill, persona or command mentions it, and a hook prints only what its harness requires of a hook that changes nothing.

It records what no other source holds: how long an agent waited on a person, how often a person stepped in, the commits, pushes, pull requests and test runs of a session, permission prompts, compactions, failed turns, and which session started which. Token usage and cost stay in Langfuse.

## What is stored

One line per event in `~/.local/state/agent-brain/telemetry/events-YYYY-MM-DD.jsonl` (set `AGENT_BRAIN_TELEMETRY_DIR` to move it). The folder is private to the user (`0700`, files `0600`). There is no queue, lock or background process: each event is one short append.

Metadata only. An event holds the event kind, harness, session id, model, tool name, skill name, whether a tool call failed, and where it happened: checkout, project, branch, Herdr pane, tab and workspace. It never holds a prompt, a command, a tool's input or output, or a file's content. A prompt is stored as its length. A shell command is reduced to the kinds of act that start a command in it (`test`, `commit`, `push`, `pr.create`, `pr.merge`, `spawn`, `dispatch`) and the Herdr panes a `spawn` or `dispatch` addresses.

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

`harnesses.json` is the one place a harness is defined: its settings file, its hook format, and which of its native events map to which event kind. An event the entry does not map is dropped.

| Harness | Registered in | Cannot report |
|---|---|---|
| Claude Code | `.claude/settings.json` (command hooks) | — |
| Codex CLI | `.codex/hooks.json` (command hooks) | subagents, failed turns, compactions, session end. Hooks run only after a person trusts them in Codex. |
| Antigravity CLI | `.agents/hooks.json` (named hooks) | permission prompts, subagents, failed turns, compactions, session end. It has no prompt event: the first model call after a turn ends counts as the prompt. |
| Pi | `.pi/settings.json` (extension `pi.cjs`) | permission prompts, subagents, failed turns |

A reader gets no zero for what a harness cannot report: the field is absent.

## Registering

`agent-brain pull` registers every harness in the registry, keeping every other setting. To register one, prove it, and see what it reports:

```bash
agent-brain onboard                      # every known harness
agent-brain onboard codex                # one
agent-brain onboard codex --check        # events real Codex sessions sent from this project in the last 7 days
agent-brain onboard newcli --like codex --config .newcli/hooks.json --label "New CLI"
```

The probe runs the registered hook once by hand with a sample tool call and a throwaway store, and passes only if one normalized event arrives, the command text is not in it, and the hook printed exactly what the harness expects. `--check` is the proof that a real session reaches the store.

`--like` adds a harness whose hooks have the shape of a known one (Claude Code's and Codex's `hooks.<Event>` groups, or Antigravity's named hooks). It writes the new entry to this registry in the brain; commit it there. A harness with a different hook mechanism needs its own adapter here, as Pi has.

## Reading

```js
const { load, summarize } = require('./read.cjs');
const sessions = summarize(load({ days: 7 }));
```

Each summary has the session's harness, project, ticket, persona, pane and parent; counts of prompts, turns, tool calls and failures, acts, failed test runs, skills and subagents; `waitMs`, the time between a turn ending and the next prompt; and `blockedMs`, the time between a permission prompt and the next event.

## Files

- `core.cjs`: normalize a native payload, derive the fields above, append the line.
- `collect.cjs`: the command a command-hook harness runs.
- `pi.cjs`: the Pi extension.
- `read.cjs`: load and summarize.
- `harnesses.json`: the registry.
