'use strict';

// Factory telemetry: one event shape for every harness, written by hooks and plain code only.
//
// A harness's native hook payload goes in; one metadata-only line comes out, appended to a local JSON-lines file.
// Nothing here prints to the agent, asks it for anything, or stores what it read, wrote or ran: a shell command is
// reduced to the kinds of act it contains (test, commit, push, ...) and the Herdr panes it addresses, a prompt to its
// length. Persona, ticket and project are derived from the checkout, the branch and the Herdr tab label.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const SCHEMA = 1;
const REGISTRY = require('./harnesses.json');
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const NAME = /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/;
const PERSONA = /^[a-z][a-z0-9-]{0,79}$/;
const TICKET = /(?:^|[^A-Za-z0-9])([A-Za-z][A-Za-z0-9]{1,9}-[1-9]\d{0,5})(?![A-Za-z0-9])/;
const PANE = /^[A-Za-z0-9_.:-]{1,120}$/;
const MAX_LINE = 3500;

// The kinds of act a shell command contains. Only the kind is kept, never the command. An act counts where a command
// starts (the line's start, or after `;`, `&`, `|`, `(`), allowing variable assignments and a wrapper before it, so
// the same words inside an argument or a message do not count.
const START = String.raw`(?:^|[;&|(\n])\s*(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S*|sudo|time|exec|command|env|nice)\s+)*`;
const act = body => new RegExp(`${START}(?:${body})`);
const ACTS = [
  ['test', act(String.raw`(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b|node\s+--test\b|(?:npx\s+)?(?:jest|vitest|playwright\s+test|mocha)\b|pytest\b|python3?\s+-m\s+(?:pytest|unittest)\b|go\s+test\b|cargo\s+test\b|(?:bundle\s+exec\s+)?rspec\b|mvn\s+(?:\S+\s+)*test\b|(?:\.\/)?gradlew?\s+(?:\S+\s+)*test\b|swift\s+test\b|make\s+(?:test|check)\b`)],
  ['commit', act(String.raw`git\s+(?:-\S+\s+(?:[^-\s]\S*\s+)?)*commit\b`)],
  ['push', act(String.raw`git\s+(?:-\S+\s+(?:[^-\s]\S*\s+)?)*push\b`)],
  ['pr.create', act(String.raw`gh\s+pr\s+create\b`)],
  ['pr.merge', act(String.raw`gh\s+pr\s+merge\b|node\s+\S*merge-pr\.js\b`)],
  ['spawn', act(String.raw`herdr\s+agent\s+start\b|herdr\s+pane\s+run\b|node\s+\S*brain-trace\.cjs["']?\s+(?:launch|spawn)\b`)],
  ['dispatch', act(String.raw`herdr\s+agent\s+prompt\b`)],
];

function pick(object, keys) {
  for (const key of keys) {
    let value = object;
    for (const part of key.split('.')) value = value && typeof value === 'object' ? value[part] : undefined;
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return undefined;
}

const text = (value, pattern) => (typeof value === 'string' && pattern.test(value) ? value : undefined);

function classify(command) {
  if (typeof command !== 'string' || !command) return {};
  const acts = ACTS.filter(([, pattern]) => pattern.test(command)).map(([kind]) => kind);
  const targets = [];
  if (acts.includes('spawn') || acts.includes('dispatch')) {
    const found = [
      ...command.matchAll(/--pane[=\s]+["']?([A-Za-z0-9_.:-]+)/g),
      ...command.matchAll(/herdr\s+(?:agent\s+prompt|pane\s+run)\s+["']?([A-Za-z0-9_.:-]+)/g),
    ];
    for (const match of found) if (PANE.test(match[1]) && !match[1].startsWith('-') && !targets.includes(match[1])) targets.push(match[1]);
  }
  return { ...(acts.length ? { acts } : {}), ...(targets.length ? { targets: targets.slice(0, 8) } : {}) };
}

// The checkout a directory belongs to, read from the files git keeps, without starting git.
function checkout(cwd) {
  let dir;
  try { dir = fs.realpathSync(cwd); } catch { return {}; }
  for (let depth = 0; depth < 40; depth += 1) {
    const dot = path.join(dir, '.git');
    let stat;
    try { stat = fs.lstatSync(dot); } catch { stat = null; }
    if (stat) {
      try {
        let gitDir = dot;
        if (stat.isFile()) {
          const pointer = /^gitdir:\s*(.+)\s*$/m.exec(fs.readFileSync(dot, 'utf8'));
          if (!pointer) return { root: dir };
          gitDir = path.resolve(dir, pointer[1]);
        }
        let common = gitDir;
        try { common = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim()); } catch { /* the main checkout */ }
        const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
        const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
        const project = path.basename(common) === '.git' ? path.dirname(common) : common;
        return { root: dir, project, ...(ref ? { branch: ref[1].slice(0, 200) } : {}) };
      } catch { return { root: dir }; }
    }
    const parent = path.dirname(dir);
    if (parent === dir) return {};
    dir = parent;
  }
  return {};
}

// Words that look like a ticket key in a branch name and are not one (`release-2026`, `node-22`, `fix-12`).
const NOT_A_TEAM = new Set(['ALPHA', 'BETA', 'BUG', 'BUILD', 'DAY', 'ES', 'FEAT', 'FIX', 'HOTFIX', 'HTTP', 'IPV', 'ISSUE', 'NODE', 'PART', 'PHASE', 'PR', 'PYTHON', 'RC', 'RELEASE', 'ROUND', 'SHA', 'STEP', 'TEST', 'UTF', 'VERSION', 'WEEK']);

// The first ticket-shaped token (`TEAM-123`) in a branch, worktree or tab name. A heuristic: the event records
// which name it came from.
function ticketIn(value) {
  if (typeof value !== 'string') return undefined;
  for (const match of value.matchAll(new RegExp(TICKET.source, 'g'))) {
    const ticket = match[1].toUpperCase();
    if (!NOT_A_TEAM.has(ticket.slice(0, ticket.lastIndexOf('-')))) return ticket;
  }
  return undefined;
}

function personaFile(root, name) {
  if (!root || !PERSONA.test(name || '')) return false;
  return ['.agents/agents', '.claude/agents', 'agents'].some(dir => {
    try { return fs.statSync(path.join(root, dir, `${name}.md`)).isFile(); } catch { return false; }
  });
}

// The Herdr tab label of the pane this process runs in: the one human-visible name an agent has (`<ticket> <work>
// (<persona>)`). Asked only at a session start or a prompt, and never waited on for long.
function tabLabel(env, run = execFileSync) {
  if (env.HERDR_ENV !== '1' || !PANE.test(env.HERDR_TAB_ID || '')) return undefined;
  try {
    const out = run(env.HERDR_BIN_PATH || 'herdr', ['tab', 'get', env.HERDR_TAB_ID], { encoding: 'utf8', timeout: 800, stdio: ['ignore', 'pipe', 'ignore'] });
    const label = JSON.parse(out)?.result?.tab?.label;
    return typeof label === 'string' ? label.slice(0, 200) : undefined;
  } catch { return undefined; }
}

function derive(event, { env = process.env, run } = {}) {
  const out = {};
  const place = checkout(event.cwd || process.cwd());
  if (place.root) out.root = place.root;
  if (place.project) out.project = place.project;
  if (place.branch) out.branch = place.branch;
  for (const [key, variable] of [['pane', 'HERDR_PANE_ID'], ['tab', 'HERDR_TAB_ID'], ['workspace', 'HERDR_WORKSPACE_ID']]) {
    if (PANE.test(env[variable] || '')) out[key] = env[variable];
  }
  const label = ['session.start', 'prompt', 'invoke'].includes(event.event) ? tabLabel(env, run) : undefined;
  const sources = [['branch', place.branch], ['worktree', place.root && path.basename(place.root)], ['tab', label]];
  for (const [source, value] of sources) {
    const ticket = ticketIn(value);
    if (ticket) { out.ticket = ticket; out.ticketFrom = source; break; }
  }
  if (personaFile(place.root, event.agentType)) { out.persona = event.agentType; out.personaFrom = 'agent-type'; }
  else {
    const named = /\(([a-z][a-z0-9-]{0,79})\)\s*$/.exec(label || '');
    if (named) { out.persona = named[1]; out.personaFrom = 'tab'; }
  }
  return out;
}

// A native payload, in any registered harness's spelling, as one event. Returns null for an event the harness's
// entry does not map, so an unknown event is dropped instead of guessed.
function normalize(harness, payload, entry = REGISTRY.harnesses[harness]) {
  if (!entry || !payload || typeof payload !== 'object') return null;
  const native = pick(payload, ['hook_event_name', 'hookEventName', 'event']);
  const kind = typeof native === 'string' ? entry.events[native] : undefined;
  if (!kind) return null;
  const event = { v: SCHEMA, event: kind, harness };
  const set = (key, value, pattern) => { const clean = text(value, pattern); if (clean) event[key] = clean; };
  set('session', pick(payload, ['session_id', 'sessionId', 'conversationId']), ID);
  set('turn', pick(payload, ['turn_id', 'turnId']), ID);
  set('agentId', pick(payload, ['agent_id', 'agentId']), ID);
  set('agentType', pick(payload, ['agent_type', 'agentType']), NAME);
  set('model', pick(payload, ['model', 'modelName', 'model.id']), /^[A-Za-z0-9][A-Za-z0-9 ._:/()[\]-]{0,127}$/);
  set('source', pick(payload, ['source']), NAME);
  set('reason', pick(payload, ['reason']), NAME);
  set('notice', pick(payload, ['notification_type', 'notificationType']), NAME);
  const cwd = pick(payload, ['cwd', 'workspacePaths.0']);
  if (typeof cwd === 'string' && path.isAbsolute(cwd)) event.cwd = cwd.slice(0, 1024);
  const prompt = pick(payload, ['prompt', 'text', 'lastUserInput']);
  if (kind === 'prompt' && typeof prompt === 'string') event.promptChars = prompt.length;
  if (kind === 'invoke' && Number.isInteger(payload.invocationNum)) event.invocation = payload.invocationNum;
  if (kind === 'tool' || kind === 'tool.fail' || kind === 'permission') {
    set('tool', pick(payload, ['tool_name', 'toolName', 'toolCall.name']), NAME);
    set('toolId', pick(payload, ['tool_use_id', 'toolCallId', 'toolCall.id']), ID);
    const input = pick(payload, ['tool_input', 'toolInput', 'input', 'toolCall.args']);
    if (input && typeof input === 'object') {
      Object.assign(event, classify(pick(input, ['command', 'CommandLine', 'cmd'])));
      set('skill', pick(input, ['skill']), NAME);
      set('subagent', pick(input, ['subagent_type', 'agent_type']), NAME);
    }
    if (kind !== 'permission') {
      const failed = kind === 'tool.fail' || payload.isError === true || payload.is_error === true || (typeof payload.error === 'string' && payload.error !== '');
      event.event = 'tool';
      event.ok = !failed;
    }
  }
  return event;
}

function storeDir(env = process.env) {
  return env.AGENT_BRAIN_TELEMETRY_DIR || path.join(env.HOME || os.homedir(), '.local', 'state', 'agent-brain', 'telemetry');
}

function storeFile(now, env = process.env) {
  return path.join(storeDir(env), `events-${new Date(now).toISOString().slice(0, 10)}.jsonl`);
}

// One append per event. A line is short enough to land whole, so there is no lock, queue or background process.
function append(event, { env = process.env, now = Date.now() } = {}) {
  const line = `${JSON.stringify({ t: new Date(now).toISOString(), ...event })}\n`;
  if (Buffer.byteLength(line) > MAX_LINE) return false;
  const dir = storeDir(env);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fd = fs.openSync(storeFile(now, env), fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT, 0o600);
  try { fs.writeSync(fd, line); } finally { fs.closeSync(fd); }
  return true;
}

// Normalize, derive and append. Never throws: telemetry must not be able to fail a hook.
function record(harness, payload, options = {}) {
  try {
    const env = options.env || process.env;
    if (/^(off|0|false)$/i.test(env.AGENT_BRAIN_TELEMETRY || '')) return null;
    const event = normalize(harness, payload, options.entry);
    if (!event) return null;
    Object.assign(event, derive(event, options));
    return append(event, options) ? event : null;
  } catch { return null; }
}

module.exports = { SCHEMA, REGISTRY, classify, checkout, ticketIn, derive, normalize, storeDir, storeFile, append, record };
