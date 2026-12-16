'use strict';

// Registers factory telemetry (runtime/telemetry, installed at .agent-brain/telemetry) in a project's native harness
// settings, for every harness in runtime/telemetry/harnesses.json: command hooks for Claude Code, Codex and
// Antigravity, an extension entry for Pi. `agent-brain pull` registers all of them; `agent-brain onboard` registers
// one, proves an event arrives, and can add a harness that uses one of the known hook formats.
//
// Only the entries this installer writes are added or replaced. Every other key, hook and extension is kept, and a
// file whose content would not change is not written. An invalid settings file is refused before anything is written.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { readSettings, atomicJSON } = require('./native-settings');

const TELEMETRY_PATH = '.agent-brain/telemetry';
const SOURCE_PATH = 'runtime/telemetry';
const ANTIGRAVITY_NAME = 'agent-brain-telemetry';
const HARNESS_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const HOOK_TIMEOUT = 5;
// Antigravity runs tool events under a matcher and the rest as a flat list.
const ANTIGRAVITY_TOOL_EVENTS = ['PreToolUse', 'PostToolUse'];
// Ours is a command of exactly this shape; anything else, even one that also runs the collector, is the project's.
const OURS = /^f=.+\/telemetry\/collect\.cjs; if \[ -f "\$f" \]; then node "\$f" [a-z][a-z0-9-]{0,31}; else printf '%s' '[{}]*'; fi$/;
const isOurs = hook => !!hook && typeof hook.command === 'string' && OURS.test(hook.command);
const OWNED_EXTENSIONS = new Set([`../${SOURCE_PATH}/pi.cjs`, `../${TELEMETRY_PATH}/pi.cjs`]);
const configPath = value => typeof value === 'string' && value.endsWith('.json') && value.split('/').every(part => /^[A-Za-z0-9_.-]+$/.test(part) && part !== '.' && part !== '..');

function readRegistry(root, dir = SOURCE_PATH) {
  const file = path.join(root, dir, 'harnesses.json');
  const registry = JSON.parse(fs.readFileSync(file, 'utf8'));
  const configs = new Set();
  for (const [name, entry] of Object.entries(registry.harnesses)) {
    if (!HARNESS_NAME.test(name)) throw new Error(`Invalid harness name in the registry: ${name}`);
    if (!Object.hasOwn(registry.formats, entry.format)) throw new Error(`Harness ${name} names an unknown hook format: ${entry.format}`);
    if (!configPath(entry.config)) throw new Error(`Harness ${name} needs a config path inside the project`);
    const config = entry.config.toLowerCase();
    if (configs.has(config)) throw new Error(`Multiple harnesses use ${entry.config}`);
    configs.add(config);
    if (!entry.events || typeof entry.events !== 'object' || !Object.keys(entry.events).length) throw new Error(`Harness ${name} maps no events`);
  }
  return { file, registry };
}

// A project uses its installed registry, not an unrelated source checkout's newer definitions.
function telemetryDir(target, { source = false } = {}) {
  const dir = source ? SOURCE_PATH : TELEMETRY_PATH;
  try { return fs.statSync(path.join(target, dir, 'collect.cjs')).isFile() ? dir : null; }
  catch { return null; }
}

function hookCommand(name, entry, dir) {
  return `f=${entry.root}/${dir}/collect.cjs; if [ -f "$f" ]; then node "$f" ${name}; else printf '%s' '${entry.stdout || ''}'; fi`;
}

function assertObject(value, what) {
  if (value !== undefined && (!value || typeof value !== 'object' || Array.isArray(value))) throw new Error(`${what} must be an object`);
}

function mergeClaudeHooks(settings, name, entry, dir) {
  assertObject(settings.hooks, `${entry.config} hooks`);
  const hooks = structuredClone(settings.hooks || {});
  const handler = { type: 'command', command: hookCommand(name, entry, dir), timeout: HOOK_TIMEOUT };
  for (const event of new Set([...Object.keys(hooks), ...Object.keys(entry.events)])) {
    if (Object.hasOwn(hooks, event) && !Array.isArray(hooks[event])) throw new Error(`${entry.config} hooks.${event} must be an array`);
    const kept = [];
    for (const group of hooks[event] || []) {
      if (!group || typeof group !== 'object' || Array.isArray(group) || !Array.isArray(group.hooks)) throw new Error(`${entry.config} hooks.${event} must be an array of { hooks: [...] } entries`);
      const others = group.hooks.filter(hook => !isOurs(hook));
      if (others.length) kept.push(others.length === group.hooks.length ? group : { ...group, hooks: others });
    }
    if (Object.hasOwn(entry.events, event)) kept.push({ hooks: [handler] });
    if (kept.length) hooks[event] = kept; else delete hooks[event];
  }
  return { ...settings, hooks };
}

function mergeAntigravityHooks(settings, name, entry, dir) {
  assertObject(settings[ANTIGRAVITY_NAME], `${entry.config} ${ANTIGRAVITY_NAME}`);
  const handler = { type: 'command', command: hookCommand(name, entry, dir), timeout: HOOK_TIMEOUT };
  const ours = {};
  for (const event of Object.keys(entry.events)) ours[event] = ANTIGRAVITY_TOOL_EVENTS.includes(event) ? [{ matcher: '*', hooks: [handler] }] : [handler];
  return { ...settings, [ANTIGRAVITY_NAME]: ours };
}

function mergePiExtension(settings, name, entry, dir) {
  if (settings.extensions !== undefined && !Array.isArray(settings.extensions)) throw new Error(`${entry.config} extensions must be an array`);
  const extension = `../${dir}/pi.cjs`;
  const extensions = (settings.extensions || []).filter(value => !OWNED_EXTENSIONS.has(value));
  extensions.push(extension);
  return { ...settings, extensions };
}

const MERGE = { 'claude-hooks': mergeClaudeHooks, 'antigravity-hooks': mergeAntigravityHooks, 'pi-extension': mergePiExtension };

// Reads and merges without writing, so a pull can refuse before it changes anything.
function planTelemetry(target, { sourceRoot, dir = TELEMETRY_PATH, only, registry = readRegistry(sourceRoot).registry } = {}) {
  const plan = [];
  for (const [name, entry] of Object.entries(registry.harnesses)) {
    if (only && name !== only) continue;
    const file = path.join(target, entry.config);
    for (let parent = path.dirname(file); parent.startsWith(target) && parent !== target; parent = path.dirname(parent)) {
      try {
        const stat = fs.lstatSync(parent);
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Unsafe harness settings path: ${path.relative(target, parent)}`);
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    const current = readSettings(file);
    const next = MERGE[entry.format](current, name, entry, dir);
    plan.push({ harness: name, label: entry.label, rel: entry.config, file, next, changed: JSON.stringify(next) !== JSON.stringify(current) });
  }
  if (only && !plan.length) throw new Error(`Unknown harness: ${only}. Known: ${Object.keys(registry.harnesses).join(', ')}`);
  return plan;
}

function applyTelemetry(plan) {
  for (const item of plan) if (item.changed) atomicJSON(item.file, item.next);
  const written = plan.filter(item => item.changed).map(item => item.rel);
  return `Factory telemetry: registered for ${plan.map(item => item.harness).join(', ')}${written.length ? `; updated ${written.join(', ')}` : '; already registered'}.`;
}

// A sample payload in a harness's own spelling, for a probe.
function samplePayload(entry, cwd) {
  const native = Object.keys(entry.events).find(event => entry.events[event] === 'tool');
  if (entry.format === 'antigravity-hooks') return { hookEventName: native, conversationId: 'onboard-probe-0001', cwd, toolCall: { id: 'probe-1', name: 'run_command', args: { CommandLine: 'npm test' } } };
  return { hook_event_name: native, session_id: 'onboard-probe-0001', cwd, tool_name: 'Bash', tool_use_id: 'probe-1', tool_input: { command: 'npm test' } };
}

// Runs the registered command (or loads the registered extension) once with a sample payload and a private store,
// and reports what reached the store and what reached the agent-visible channel.
function probe(target, name, { dir = TELEMETRY_PATH, run = spawnSync } = {}) {
  const { registry } = readRegistry(target, dir);
  const entry = registry.harnesses[name];
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-brain-telemetry-probe-'));
  const env = { ...process.env, AGENT_BRAIN_TELEMETRY_DIR: store, AGENT_BRAIN_TELEMETRY: 'on', CLAUDE_PROJECT_DIR: target, HERDR_ENV: '0' };
  try {
    let stdout = '';
    if (entry.format === 'pi-extension') {
      const handlers = {};
      const saved = { dir: process.env.AGENT_BRAIN_TELEMETRY_DIR, on: process.env.AGENT_BRAIN_TELEMETRY, herdr: process.env.HERDR_ENV };
      Object.assign(process.env, { AGENT_BRAIN_TELEMETRY_DIR: store, AGENT_BRAIN_TELEMETRY: 'on', HERDR_ENV: '0' });
      try {
        require(path.join(target, dir, 'pi.cjs'))({ on: (event, handler) => { handlers[event] = handler; } });
        const ctx = { sessionManager: { getSessionId: () => 'onboard-probe-0001' } };
        handlers.tool_call({ toolCallId: 'probe-1', toolName: 'bash', input: { command: 'npm test' } }, ctx);
        const returned = handlers.tool_execution_end({ toolCallId: 'probe-1', toolName: 'bash', isError: false }, ctx);
        if (returned !== undefined) stdout = JSON.stringify(returned);
      } finally {
        for (const [key, value] of [['AGENT_BRAIN_TELEMETRY_DIR', saved.dir], ['AGENT_BRAIN_TELEMETRY', saved.on], ['HERDR_ENV', saved.herdr]]) {
          if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
      }
    } else {
      const cwd = entry.format === 'antigravity-hooks' ? path.dirname(path.join(target, entry.config)) : target;
      fs.mkdirSync(cwd, { recursive: true });
      const result = run('sh', ['-c', hookCommand(name, entry, dir)], { cwd, env, input: JSON.stringify(samplePayload(entry, target)), encoding: 'utf8', timeout: 10_000 });
      if (result.status !== 0) return { ok: false, reason: `the hook command exited ${result.status === null ? 'on a signal or timeout' : result.status}` };
      stdout = result.stdout || '';
    }
    const lines = fs.readdirSync(store).flatMap(file => fs.readFileSync(path.join(store, file), 'utf8').split('\n').filter(Boolean));
    if (lines.length !== 1) return { ok: false, reason: `expected one event, found ${lines.length}` };
    const event = JSON.parse(lines[0]);
    const expected = entry.stdout || '';
    if (stdout !== expected) return { ok: false, reason: `the hook printed ${JSON.stringify(stdout.slice(0, 80))} where the harness expects ${JSON.stringify(expected)}` };
    if (event.event !== 'tool' || event.harness !== name || !(event.acts || []).includes('test')) return { ok: false, reason: 'the event did not come out normalized' };
    if (/npm test/.test(lines[0])) return { ok: false, reason: 'the event kept the command text' };
    return { ok: true, event, stdout };
  } finally {
    fs.rmSync(store, { recursive: true, force: true });
  }
}

// Stage a definition in the source registry in memory. The caller commits it only after settings preflight.
function planHarnessDefinition(sourceRoot, name, { like, config, label }) {
  if (!HARNESS_NAME.test(name || '')) throw new Error('A harness name is lowercase letters, digits and hyphens, starting with a letter');
  const { file, registry } = readRegistry(sourceRoot);
  if (Object.hasOwn(registry.harnesses, name)) throw new Error(`Harness ${name} is already in the registry`);
  if (!Object.hasOwn(registry.harnesses, like)) throw new Error(`--like must name a known harness: ${Object.keys(registry.harnesses).join(', ')}`);
  const base = registry.harnesses[like];
  if (base.format === 'pi-extension') throw new Error('A Pi-style harness needs its own extension; add it to runtime/telemetry by hand');
  if (!configPath(config)) throw new Error('--config must be a JSON file path inside the project, such as .foo/hooks.json');
  if ([SOURCE_PATH, TELEMETRY_PATH].some(dir => config.toLowerCase().startsWith(`${dir}/`))) throw new Error('--config cannot be inside the telemetry runtime');
  if (Object.values(registry.harnesses).some(entry => entry.config.toLowerCase() === config.toLowerCase())) throw new Error(`${config} already belongs to another harness`);
  const root = base.format === 'antigravity-hooks' ? path.posix.relative(path.posix.dirname(config), '.') || '.' : '"$(git rev-parse --show-toplevel 2>/dev/null)"';
  registry.harnesses[name] = { ...structuredClone(base), label: label || name, config, root,
    notes: [`Defined from ${like}'s hook format and not yet seen running: confirm with a real session and \`agent-brain onboard ${name} --check\`.`] };
  return { file, registry };
}

const CANONICAL = {
  'session.start': 'session start', prompt: 'each prompt', tool: 'tool calls', toolOutcome: 'tool outcomes (including failed test runs)', permission: 'permission prompts',
  'subagent.start': 'subagents', 'turn.end': 'turn end (time waiting on a person)', 'turn.fail': 'failed turns', compact: 'compactions', 'session.end': 'session end',
};

function coverage(entry) {
  const kinds = new Set(Object.values(entry.events));
  if (kinds.has('invoke')) kinds.add('prompt');
  if (kinds.has('tool.fail')) kinds.add('tool');
  if (kinds.has('tool') && ['event', 'isError'].includes(entry.toolOutcome)) kinds.add('toolOutcome');
  return {
    reports: Object.keys(CANONICAL).filter(kind => kinds.has(kind)).map(kind => CANONICAL[kind]),
    missing: Object.keys(CANONICAL).filter(kind => !kinds.has(kind)).map(kind => CANONICAL[kind]),
  };
}

module.exports = { TELEMETRY_PATH, SOURCE_PATH, ANTIGRAVITY_NAME, readRegistry, telemetryDir, hookCommand, planTelemetry, applyTelemetry, probe, planHarnessDefinition, coverage, isOurs };
