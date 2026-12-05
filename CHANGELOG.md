# Changelog

Every version of the brain a project can install, newest first. The version is `version` in `package.json` and follows semver: major when a project must act, minor when something is added, patch for fixes and rewording. The rules are in the brain repository's `AGENTS.md`, under "Versioning and changelog".

## 1.1.0 - 2026-12-06

### Added
- FAC-57 — Factory telemetry. `agent-brain pull` installs `.agent-brain/telemetry/` and registers its hooks for Claude Code (`.claude/settings.json`), Codex (`.codex/hooks.json`), Antigravity (`.agents/hooks.json`) and Pi (`.pi/settings.json`), keeping every other setting. Each session's events (prompts, tool calls and failures, permission prompts, turn ends, commits, pushes, pull requests, test runs, agent launches) are written as metadata-only lines under `~/.local/state/agent-brain/telemetry/`; no prompt, command or tool content is kept, and nothing is shown to the agent. Ticket, persona and project come from the branch, the checkout and the Herdr tab label. Set `AGENT_BRAIN_TELEMETRY=off` to record nothing. In Codex, a person must trust the project's hooks before its events arrive.
- FAC-57 — `agent-brain onboard [<harness>]` registers the telemetry hooks for one harness or all, proves that an event arrives and that nothing reaches the agent, and lists what that harness cannot report. `--check` reports the events real sessions sent from the project; `--like <harness> --config <path>` adds a harness that uses a known hook format.

## 1.0.0 - 2026-11-28

### Added
- FAC-52 — The brain has a version and this changelog. `agent-brain pull` records the version in `.agent-brain/install-state.json`, installs the changelog at `.agent-brain/CHANGELOG.md`, and prints the versions and the changes between them. `agent-brain status` shows the installed version, how far it is behind, and the brain files edited since the install. Everything the brain shipped before this is the 1.0.0 baseline.
