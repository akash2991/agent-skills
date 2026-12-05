#!/usr/bin/env node
'use strict';

const path = require('path');
const { pullInstall, installStatus } = require('./lib/pull-install');
const { RUNTIME_PATH, planLangfuseMarker, preflightLangfuse, installLangfuse } = require('./lib/langfuse');
const { GUARD_PATH, checkGuardSettings, installGuard } = require('./lib/guard-install');
const telemetry = require('./lib/telemetry-install');

const SOURCE_ROOT = path.resolve(__dirname, '..');

function help() {
  console.log(`Usage: agent-brain pull [--target <existing-dir>] [--dry-run] [--langfuse [--capture-mode metadata-only|full-content]] [--worktree-bootstrap]\n       agent-brain status [--target <existing-dir>] [--check]\n       agent-brain onboard [<harness>] [--target <existing-dir>] [--check] [--like <harness> --config <path> [--label <text>]]\n\npull: pull the complete agent brain into a repository.\nReplaces brain-owned files; preserves only AGENTS.md's "## This project" section.\nAlways registers the branch guard in .claude/settings.json and .pi/settings.json (FAC-47).\nNo backups are created. Use Git to review or revert changes.\n\nstatus: show the installed brain version, the version this command would install,\nthe changelog between them, and brain files changed since the install. Changes nothing.\n\nOptions:\n  --target <existing-dir>  Install into this existing directory (default: current directory)\n  --dry-run                Show the planned changes without writing files\n  --langfuse               Register first-party Pi + Claude tracing (new opt-ins: metadata-only)\n  --capture-mode <mode>    With --langfuse: metadata-only or explicit full-content consent\n                           Full-content retains PII with best-effort credential redaction,\n                           private durable retries and bounded available native content.\n                           Omission preserves the existing policy, including disabled.\n  --worktree-bootstrap     With --langfuse, explicitly register the project-gated Pi user\n                           bootstrap for old worktree bases; remove known legacy user exporter\n  --check                  With status: exit 1 when the brain is not installed, is behind,\n                           or has files missing or edits a pull would overwrite\n  --help, -h               Show help\n\n\nonboard: register factory telemetry hooks for one agent harness (all known ones when none is named), prove that an event arrives\nand that nothing reaches the agent, and list what that harness can and cannot report. --check reports the events real\nsessions of that harness have sent from the target. --like adds a harness that uses a known harness's hook format, with\nits own --config file; the definition is written to the brain's registry (runtime/telemetry/harnesses.json).`);
}

function parse(argv) {
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) return { help: true };
  const [cmd, ...rest] = argv;
  if (cmd === 'status') {
    const opts = { command: cmd, target: process.cwd(), check: false };
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--target') {
        if (!rest[i + 1] || rest[i + 1].startsWith('-')) return { error: 'missing value for --target' };
        opts.target = path.resolve(rest[++i]);
      } else if (rest[i] === '--check') opts.check = true;
      else if (rest[i] === '--help' || rest[i] === '-h') return { help: true };
      else return { error: `unknown argument: ${rest[i]}` };
    }
    return opts;
  }
  if (cmd === 'onboard') {
    const opts = { command: cmd, target: process.cwd(), check: false };
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (['--target', '--like', '--config', '--label'].includes(arg)) {
        if (!rest[i + 1] || rest[i + 1].startsWith('-')) return { error: `missing value for ${arg}` };
        const value = rest[++i];
        opts[arg.slice(2)] = arg === '--target' ? path.resolve(value) : value;
      } else if (arg === '--check') opts.check = true;
      else if (arg === '--help' || arg === '-h') return { help: true };
      else if (arg.startsWith('-')) return { error: `unknown argument: ${arg}` };
      else if (opts.harness) return { error: 'name one harness' };
      else opts.harness = arg;
    }
    if ((opts.like === undefined) !== (opts.config === undefined)) return { error: '--like and --config go together' };
    if (opts.like && !opts.harness) return { error: '--like needs the new harness name' };
    if (opts.label && !opts.like) return { error: '--label requires --like' };
    return opts;
  }
  if (cmd !== 'pull') return { error: `unknown command: ${cmd}` };
  const opts = { command: cmd, target: process.cwd(), dryRun: false };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--target') {
      if (!rest[i + 1] || rest[i + 1].startsWith('-')) return { error: 'missing value for --target' };
      opts.target = path.resolve(rest[++i]);
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--langfuse') {
      opts.langfuse = true;
    } else if (arg === '--capture-mode') {
      if (opts.captureMode !== undefined) return { error: 'duplicate --capture-mode' };
      const mode = rest[++i];
      if (!['metadata-only', 'full-content'].includes(mode)) return { error: 'invalid --capture-mode: expected metadata-only or full-content' };
      opts.captureMode = mode;
    } else if (arg === '--worktree-bootstrap') {
      opts.worktreeBootstrap = true;
    } else if (arg === '--help' || arg === '-h') {
      return { help: true };
    } else {
      return { error: `unknown argument: ${arg}` };
    }
  }
  if (opts.captureMode !== undefined && !opts.langfuse) return { error: '--capture-mode requires --langfuse' };
  if (opts.worktreeBootstrap && !opts.langfuse) return { error: '--worktree-bootstrap requires --langfuse' };
  return opts;
}

// Registers telemetry hooks for one harness (or all), probes each, and prints what it reports. Returns the exit code.
function onboard(opts) {
  const fs = require('fs');
  const target = fs.realpathSync(opts.target);
  if (opts.like) {
    telemetry.defineHarness(SOURCE_ROOT, opts.harness, { like: opts.like, config: opts.config, label: opts.label });
    console.log(`defined ${opts.harness} from ${opts.like}'s hook format in ${path.join(telemetry.SOURCE_PATH, 'harnesses.json')}; commit that file in the brain`);
  }
  const { registry } = telemetry.readRegistry(SOURCE_ROOT);
  const names = opts.harness ? [opts.harness] : Object.keys(registry.harnesses);
  if (opts.check) {
    const { load } = require(path.join(SOURCE_ROOT, telemetry.SOURCE_PATH, 'read.cjs'));
    const { checkout } = require(path.join(SOURCE_ROOT, telemetry.SOURCE_PATH, 'core.cjs'));
    const project = checkout(target).project || target;
    const events = load({ days: 7 }).filter(event => event.project === project);
    let silent = 0;
    for (const name of names) {
      if (!registry.harnesses[name]) throw new Error(`Unknown harness: ${name}. Known: ${Object.keys(registry.harnesses).join(', ')}`);
      const mine = events.filter(event => event.harness === name);
      const kinds = {};
      for (const event of mine) kinds[event.event] = (kinds[event.event] || 0) + 1;
      if (!mine.length) silent += 1;
      console.log(mine.length
        ? `${name}: ${mine.length} events from ${new Set(mine.map(event => event.session)).size} sessions in the last 7 days (${Object.entries(kinds).map(([kind, count]) => `${kind} ${count}`).join(', ')}); last at ${mine[mine.length - 1].t}`
        : `${name}: no event from a real session in the last 7 days`);
    }
    return silent ? 1 : 0;
  }
  const dir = telemetry.telemetryDir(target);
  if (!dir) throw new Error(`No telemetry runtime in ${target}: run \`agent-brain pull --target ${target}\` first`);
  // A harness defined a moment ago is unknown to a project's installed copy of the registry until its next pull;
  // the registry file alone is brought up to date so the new harness's hook can record.
  if (opts.like && dir === telemetry.TELEMETRY_PATH) {
    fs.copyFileSync(path.join(SOURCE_ROOT, telemetry.SOURCE_PATH, 'harnesses.json'), path.join(target, dir, 'harnesses.json'));
    console.log(`updated ${dir}/harnesses.json in the target; the next \`agent-brain pull\` records it`);
  }
  let failed = 0;
  for (const name of names) {
    const plan = telemetry.planTelemetry(target, { sourceRoot: SOURCE_ROOT, dir, only: name });
    telemetry.applyTelemetry(plan);
    const entry = registry.harnesses[name];
    const result = telemetry.probe(target, name, { sourceRoot: SOURCE_ROOT, dir });
    const { reports, missing } = telemetry.coverage(entry);
    if (!result.ok) failed += 1;
    console.log(`${name} (${entry.label})`);
    console.log(`  hooks: ${entry.config} ${plan[0].changed ? 'updated' : 'already registered'}`);
    console.log(`  probe: ${result.ok ? 'one normalized event recorded, no command text kept, nothing sent to the agent' : `FAILED: ${result.reason}`}`);
    console.log(`  reports: ${reports.join('; ')}`);
    if (missing.length) console.log(`  cannot report: ${missing.join('; ')}`);
    for (const note of entry.notes || []) console.log(`  note: ${note}`);
  }
  console.log(`target: ${target}`);
  console.log(`A probe runs the hook by hand. To confirm a real session, start one in the target and run: agent-brain onboard${opts.harness ? ` ${opts.harness}` : ''} --check --target ${target}`);
  return failed ? 1 : 0;
}

const parsed = parse(process.argv.slice(2));
if (parsed.help) {
  help();
  process.exit(0);
}
if (parsed.error) {
  console.error(parsed.error);
  help();
  process.exit(2);
}

if (parsed.command === 'status') {
  try {
    const status = installStatus({ target: parsed.target });
    console.log(status.message);
    console.log(`target: ${status.targetRoot}`);
    process.exit(parsed.check && (!status.installed || status.behind || status.modified.length || status.missing.length) ? 1 : 0);
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
}

if (parsed.command === 'onboard') {
  try {
    process.exit(onboard(parsed));
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
}

try {
  const tracingOptions = { worktreeBootstrap: parsed.worktreeBootstrap, captureMode: parsed.captureMode };
  const policy = parsed.langfuse ? planLangfuseMarker(parsed.target, tracingOptions) : null;
  if (parsed.langfuse && !parsed.dryRun) preflightLangfuse(parsed.target, undefined, tracingOptions);
  checkGuardSettings(parsed.target);
  telemetry.planTelemetry(parsed.target, { sourceRoot: SOURCE_ROOT });
  const result = pullInstall({ target: parsed.target, dryRun: parsed.dryRun });
  console.log(result.message);
  console.log(`target: ${result.targetRoot}`);
  console.log(parsed.dryRun
    ? `would register the branch guard from ${GUARD_PATH} in .claude/settings.json and .pi/settings.json`
    : installGuard(result.targetRoot));
  const telemetryPlan = telemetry.planTelemetry(result.targetRoot, { sourceRoot: SOURCE_ROOT });
  console.log(parsed.dryRun
    ? `would register factory telemetry from ${telemetry.TELEMETRY_PATH} for ${telemetryPlan.map(item => item.harness).join(', ')}`
    : telemetry.applyTelemetry(telemetryPlan));
  if (parsed.langfuse) {
    console.log(parsed.dryRun
      ? `would register Pi/Claude adapters from ${RUNTIME_PATH}; ${policy.enabled ? policy.captureMode : `disabled (configured ${policy.captureMode}; refusal preserved)`}; disable known legacy project exporters; no credentials copied${policy.captureMode === 'full-content' ? '\nfull-content consent retains PII; best-effort credential redaction, private durable retries and bounded available native content' : ''}${parsed.worktreeBootstrap ? '\nwould explicitly register a project-gated Pi user bootstrap for old worktrees and remove known legacy user package' : ''}`
      : installLangfuse(result.targetRoot, undefined, tracingOptions));
  }
} catch (err) {
  console.error(err.message);
  process.exit(err.code === 'PULL_CONFLICT' ? 1 : 2);
}
