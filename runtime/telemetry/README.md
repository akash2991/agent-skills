# Factory telemetry

What an agent session did, recorded by the harness's own hooks and plain code. The agent is not told, is not asked for anything, and sees no output from it: no instruction, skill, persona or command mentions it, and a hook prints only what its harness requires of a hook that changes nothing.

It records gaps between turns and prompts, commits, pushes, pull requests and test runs, permission prompts, compactions, failed turns, and which session started which. Token usage and cost stay in Langfuse.

## What is stored

One line per event in `~/.local/state/agent-brain/telemetry/events-YYYY-MM-DD.jsonl` (set `AGENT_BRAIN_TELEMETRY_DIR` to move it). The recorder creates the directory and files with modes `0700` and `0600` and verifies ownership, type and permissions before using them. It skips unsafe paths, including a symlink at the store directory or day file, without changing them or failing the hook. Use a directory you own on a filesystem with POSIX permissions. Its ancestors must be owned by you or root and must not be group- or world-writable unless sticky. For example, a non-sticky `0775` ancestor causes the recorder to skip the store. The onboarding probe uses a separate temporary store, so a passing probe does not rule this out. There is no queue, lock or background process: each event is one short append. Daily files remain until removed; the reader's lookback does not delete them.

Metadata only. An event holds the event kind, harness, session id, model, tool name, skill name, tool outcome (when known), and where it happened: checkout, project, branch, Herdr pane, tab and workspace. It never holds a prompt, a command, a tool's input or output, or a file's content. Oversized hook payloads (above the collector's roughly four-million-character input limit) may be dropped, so event totals can undercount. A prompt is stored as its length. Only recognized native shell tool calls and their command fields are reduced to act kinds (`test`, `commit`, `push`, `pr.create`, `pr.merge`, `spawn`, `dispatch`). A command-looking field in another tool or a permission request is not a shell act. Tool metadata uses the same rule: only native Claude `Skill` calls supply `tool_input.skill`, and only `Agent` (formerly `Task`) calls supply `tool_input.subagent_type`. These argument labels are not retained on permission requests or other tools. Only a direct, standalone `herdr agent start` or `brain-trace.cjs launch` with valid required options can supply a tentative launch target: the literal pane and intended harness (`launchHarness`). Invalid or opaque forms can count as attempts but supply no target; generic `herdr pane run` is not a launch. A `herdr agent prompt` is counted only as an attempt; no recipient, prompt arguments, or foreground flag are stored from it. Lists, conditionals, pipelines, background jobs, and wrappers can still contribute static act kinds, but they supply no launch target. The classifier skips a whole command string when it cannot interpret its shell structure safely. For example, `npm test | tail -50` is classified, but `npm test 2>&1 | tail -50` and a `git commit` with `$(...)` in its message are not. Acts are not an exhaustive command history.

Set `AGENT_BRAIN_TELEMETRY=off` in the environment to record nothing.

## What is derived, and from where

| Field | Source |
|---|---|
| `project`, `root`, `branch` | The files Git keeps in the checkout identified by the adapter. A linked worktree reports the main checkout as its project. |
| Codex `cwd`, `sessionCwd` | Native stdin `cwd` can describe a tool's execution directory. Codex 0.172.0 [selects the local environment cwd with a turn-cwd fallback](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/core/src/hook_runtime.rs#L265-L270), [passes it separately from tool cwd](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/core/src/hook_runtime.rs#L326-L333), and [runs the post-tool hook there](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/hooks/src/events/post_tool_use.rs#L105-L115). That hook process directory is `sessionCwd`, used for checkout, ticket and delivery attribution, not a claim about remote workspace paths or trusted live delivery. Older records without it count as activity but cannot establish where the session ran. |
| Pi `cwd` | The native extension context's session cwd, even if Pi was launched in another checkout. The adapter skips events without an absolute context cwd rather than attributing them to the launch directory. |
| Claude Code and Antigravity `cwd` | The cwd supplied in each native event, when present. This is not a claim that every event supplies the same session directory. |
| `physicalCwd` | The physical directory resolved at collection from Codex `sessionCwd`, Pi's context cwd, or the other adapters' native cwd. This does not use Codex's tool cwd. |
| `ticket` | The first ticket-shaped name (`TEAM-123`) in the branch, then the worktree folder, then the Herdr tab label. `ticketFrom` says which. An observed branch or checkout change invalidates a ticket tied to that source. A tab ticket survives those changes when the tab stays the same and its label lookup is skipped or fails. A successful lookup with no ticket sets `tabTicketless` and clears the cached tab ticket; a replacement ticket takes effect. The label itself is never stored. Common look-alikes such as `release-2026` are skipped. |
| `persona` | The native agent type when the project has a persona of that name; otherwise the `(persona)` suffix of the Herdr tab label. `personaFrom` says which. A tab change or successful lookup with no persona suffix (`tabPersonaMissing`) clears a tab-derived persona. A replacement suffix takes effect; a failed or skipped lookup on the same tab does not clear it. This does not invalidate an independently observed agent type. The label itself is never stored. |
| `pane`, `tab`, `workspace` | Herdr's environment variables. The tab label is requested at session start or on a native prompt event, with a short time limit. It is not queried on Antigravity's per-model-call `PreInvocation`. |
| Pi prompt `source` | Native `input.source`: `interactive`, `extension`, or `rpc`. These are transport labels; Pi 1.10.0 can label unattended argv prompts and follow-ups `interactive`. Unrecognized and absent sources are omitted. |
| Session links | A matched launch can produce `unconfirmedSpawnFrom`, not confirmed ancestry. Cyclic launch matches are dropped. Native subagent events still identify the agent within their reporting session. Dispatch attempts do not produce session links. |

## Harnesses

`harnesses.json` defines each harness's settings file, hook format, native event mapping, shell tool/argument allowlist, and tool-outcome signal. An event the entry does not map is dropped. Claude Code reports tool acknowledgements and failures with separate native hooks. Pi supplies the final agent-visible `isError` status after any `tool_result` overrides; it can differ from the original tool result. Codex 0.172.0's Bash hook exposes [output text, not a structured outcome](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/core/src/tools/context.rs#L506-L513). Antigravity's [PostToolUse `error` field](https://antigravity.google/docs/hooks#posttooluse) reports native tool failure as a nonempty string and success as an explicitly empty string. Missing or mistyped values leave the outcome unknown. The recorder keeps the boolean, not the error text. Codex tool calls omit `ok`; no adapter infers a subprocess exit code or parses result text to decide an outcome.

| Harness | Registered in | Not recorded by this adapter |
|---|---|---|
| Claude Code | `.claude/settings.json` (command hooks) | — |
| Codex CLI | `.codex/hooks.json` (command hooks) | tool outcomes, failed turns, child session shutdown, and per-parent subagent totals |
| Antigravity CLI | `.agents/hooks.json` (named hooks; `*` is the [native match-all tool matcher](https://antigravity.google/docs/hooks#matcher)) | permission prompts, subagents, failed turns, compactions, session end. The first model call after a turn ends counts as a prompt proxy. |
| Pi | `.pi/settings.json` (extension `pi.cjs`) | permission prompts, subagents, failed turns |

Codex 0.172.0 emits `SubagentStart` under the child session ID and uses `SubagentStop` for [each child turn boundary](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/core/src/hook_runtime.rs#L375-L440); a root uses `SessionStart` and `Stop`. The reader counts those turns on the session that ran them. Codex does not supply a parent session ID for a per-parent count or a `SessionEnd` for child shutdown, so the reader omits those fields. It also omits `ended` when the recorded events do not establish a root lifecycle. Claude subagent events share the owning session ID and still contribute to its subagent count, not its own-turn count. No transcript path is kept and no parent link is inferred from these events.

The adapter maps `PostCompact` (not `PreCompact`) and keeps the native [three-second `SessionEnd` maximum](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/hooks/src/events/session_end.rs). Native-shaped fixtures exercise the launchers and summaries; a real Codex session emits these hooks only if its version supports them, discovers the config, and a person trusts the hooks.

Shell classification reads `command` from Claude Code's `Bash` or command-mode `Monitor`, [Codex's native `Bash` hook](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/core/tests/suite/hooks.rs#L5546-L5551), and Pi's `bash`. For Antigravity it reads `CommandLine` from `run_command`.

A reader gets no zero for what a harness cannot report: the field is absent.

## Registering

`agent-brain pull` registers every harness in the registry, keeping every other setting and preserving project handlers and their order even inside Antigravity's telemetry group. To register one, prove it, and see what it reports:

```bash
agent-brain onboard                      # every known harness
agent-brain onboard codex                # one
agent-brain onboard codex --check        # events real Codex sessions sent from this checkout in the last 7 days
# Run this from the brain source checkout, not from a project:
agent-brain onboard newcli --like codex --config .newcli/hooks.json --label "New CLI"
```

The probe runs the registered hook once by hand with a sample tool call and a throwaway store. It requires one normalized event without command text and exactly the harness's no-op stdout with no stderr. A missing or broken collector (or missing Node) returns the same quiet no-op, but fails the probe because no event arrived. Use `--check` to verify that real sessions reach the store.

Installed Codex launchers in Git repositories embed only the install position relative to the worktree root. From the hook process's session directory they resolve that position in the current worktree, without falling back to a different install. A sibling worktree or clone with the same tracked settings and collector at the same relative position needs no re-pull. This requires Git on the hook's PATH and assumes Codex discovers and trusts the config in that checkout. Source launchers use the authoring checkout's Git root directly. If Codex loads and runs both trusted root and nested hook settings for the same event, both collectors can record it, inflating activity and delivery counts. Records are not deduplicated across config layers; native dual-layer delivery has not been verified.

A non-Git launcher collects only when there is exactly one ancestor config bearing its generated marker. Multiple marked ancestors, no marked config, or a missing collector result in a quiet no-op and a failed onboarding probe, not a guess at the nearest runtime. Rerun `pull` to migrate a previously path-bound launcher, change the install position within a checkout, or switch between Git and non-Git layouts. Source detection, registration, probes, and `--check` use the same native physical directory resolution as the collector. A symlink or case alias of the same checkout does not rewrite its launcher or change delivery counts; distinct case-sensitive directories remain distinct. `--check --target <dir>` counts events whose timestamps fall in the rolling seven days through the check, in that checkout rather than the main checkout or its siblings. For nested and non-Git targets it also scopes by the physical session working directory captured at collection. A session attributed to a Git checkout does not count for an enclosing non-Git target. Older records without that field can use an already-physical cwd but do not resolve old aliases to a new target. An event under a nested target does not identify the config layer that emitted it.

Pull and onboarding preflight settings before writing. For Codex, the installer checks event groups and handler fields against the [0.172.0 config types](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/protocol/src/hooks.rs#L140-L213). It rejects duplicate JSON fields before parsing can collapse them and rejects malformed handlers before writing settings or install state. Valid project handlers keep their original group and handler indices, which Codex uses for approval. A match-all group keeps telemetry in its existing slot for omitted, `null`, `"*"`, or `""` matchers, preserving the original spelling. If telemetry needs its own group, it goes after surviving groups. If removing an older managed handler would move a project handler, registration stops without writing. The installer never reads or changes trust decisions; it does not prove native discovery or runtime support. `--like` only runs in the brain source checkout and adds a harness that uses a known hook shape (Claude Code's and Codex's `hooks.<Event>` groups, or Antigravity's named hooks). The config must be a dedicated native settings file, not an installer-reserved path or managed file such as `.agent-brain/install-state.json` or `models.json`. The installer checks the file and its directory prefixes against managed files and other settings paths, including for hand-edited definitions. `.claude/settings.json`, `.pi/settings.json`, and `.agents/hooks.json` are reserved for their compatible built-in adapters even if the registry omits those adapters: the branch guard and artifact sync still use the files. Onboarding validates the settings file before writing either it or the registry. Commit the source definition and distribute it with `agent-brain pull`, which installs the registry and registers its hooks together. A project's ordinary `onboard` uses the registry from its last pull; it never edits that registry. A harness with a different hook mechanism needs its own adapter here, as Pi has.

## Reading

```js
const { load, summarize } = require('./read.cjs');
const sessions = summarize(load({ days: 7 }));
```

A launch is only a candidate, even when the harness reports a positive tool status: no tool status or pane match identifies the child session. `unconfirmedSpawnFrom` requires that reported status, a compatible recipient harness, and a unique first lifecycle with a native fresh-start signal. That signal is Pi `reason: new` or Claude/Codex `source: startup`; Pi `startup` alone can open an existing session, and Antigravity has no mapped fresh-start signal. Resume, reload, an unmarked repeat start, and first-seen activity still constrain pane occupancy but cannot nominate or replace a session's origin. Legacy records without the new evidence cannot nominate a launch. No launch output is read.

A launch tool return during known occupancy can match only that occupant, within 60 seconds of its start. A return within that window after shutdown cannot transfer to a replacement. Otherwise a start within the next ten minutes can match. More than one plausible occupant or launch leaves the candidate unset.

The current native records do not prove dispatch completion or recipient session identity. Claude can return a task acknowledgement after moving an unfinished foreground command to the background. Pi can report a rewritten success after a failed tool call. Dispatch attempts count as activity, but never supply `parent` or `parentFrom`, even when replaying older records with `dispatchForeground: true`. No tool result is read to recover missing proof. Activity totals still span all lifecycles for the session ID.

Summaries include attribution where known and counts for the events the harness can observe. `prompts` includes automated and ambiguous inputs (or the Antigravity proxy); `promptGapMs` sums turn-end-to-next-prompt gaps regardless of source. The adapters do not establish whether an input came from a person, so there are no human-prompt or human-wait totals. `blockedMs` sums gaps from permission requests to the next non-permission, non-notification event. It can include tool runtime after approval; it is not approval-only wait. Open intervals are not counted. `toolFails` counts reported tool failures; `testFails` counts those failures on calls classified as test runs. Pi summaries label these counts with `toolOutcomeFrom: "final-reported-status"`: result overrides can change the counts. Neither count measures failed test cases or subprocess exit statuses. Each failure total is absent when the harness lacks outcome coverage or a relevant tool event has no outcome. Subagent, permission, compaction and failed-turn counts, `blockedMs`, and `ended` are absent when their source events aren't available; a supported count with no matching event is zero. Reopening the same session ID clears `ended` without resetting earlier activity counts.

## Files

- `core.cjs`: normalize a native payload, derive the fields above, append the line.
- `collect.cjs`: the command a command-hook harness runs.
- `pi.cjs`: the Pi extension.
- `read.cjs`: load and summarize.
- `harnesses.json`: the registry.
