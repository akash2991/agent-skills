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
const MODEL = /^[A-Za-z0-9][A-Za-z0-9 ._:/()[\]-]{0,127}$/;
const PI_INPUT_SOURCES = new Set(['interactive', 'extension', 'rpc']);

// A conservative lexer for simple shell commands. Never execute or expand anything. Unsupported shell structure
// (including substitutions and redirections/heredocs) discards classification rather than searching its contents.
function shellCommands(command) {
  const commands = [];
  let args = [], value = '', quote = '', started = false, dynamic = false, split = false, compound = false;
  const word = () => {
    if (started) args.push({ value, dynamic, split });
    value = ''; started = false; dynamic = false; split = false;
  };
  const end = () => { word(); if (args.length) commands.push(args); args = []; };
  for (let i = 0; i < command.length; i += 1) {
    const c = command[i];
    const next = command[i + 1];
    if (quote === "'") {
      if (c === quote) quote = ''; else value += c;
    } else if (c === '\\' && (!quote || ['$', '`', '"', '\\', '\n'].includes(next))) {
      if (next === undefined) return null;
      i += 1;
      if (next !== '\n') { value += next; started = true; }
    } else if (c === quote) quote = '';
    else if (!quote && (c === '"' || c === "'")) { quote = c; started = true; }
    else if (c === '$') {
      if (['(', '"', "'", '['].includes(next)) return null;
      if (next === '{') {
        const variable = /^\{[A-Za-z_]\w*\}/.exec(command.slice(i + 1));
        if (!variable) return null;
        value += variable[0];
        i += variable[0].length;
      }
      value += '$'; started = true; dynamic = true; split ||= !quote;
    } else if (c === '`' || (!quote && '<>(){}'.includes(c))) return null;
    else if (!quote && c === '#' && !started) {
      end();
      i = command.indexOf('\n', i);
      if (i === -1) break;
    } else if (!quote && ';|&\n'.includes(c)) {
      if (c !== '\n') compound = true;
      end();
    } else if (!quote && (c === ' ' || c === '\t')) word();
    else {
      value += c; started = true;
      if (!quote && '*?[~!'.includes(c)) { dynamic = true; split = true; }
    }
  }
  if (quote) return null;
  end();
  return { commands, direct: !compound && commands.length === 1 };
}

const act = body => new RegExp(`^(?:${body})(?: |$)`);
const ACTS = [
  ['test', act(String.raw`(?:npm|pnpm|yarn|bun) (?:run )?test|node --test|(?:npx )?(?:jest|vitest|playwright test|mocha)|pytest|python3? -m (?:pytest|unittest)|go test|cargo test|(?:bundle exec )?rspec|mvn (?:\S+ )*test|(?:\.\/)?gradlew? (?:\S+ )*test|swift test|make (?:test|check)`)],
  ['commit', act(String.raw`git (?:-\S+ (?:[^-\s]\S* )?)*commit`)],
  ['push', act(String.raw`git (?:-\S+ (?:[^-\s]\S* )?)*push`)],
  ['pr.create', act(String.raw`gh pr create`)],
  ['pr.merge', act(String.raw`gh pr merge|node \S*merge-pr\.js`)],
];
const WRAPPERS = new Set(['sudo', 'time', 'exec', 'command', 'env', 'nice']);
const HERDR_KINDS = new Map([['pi', 'pi'], ['claude', 'claude'], ['codex', 'codex'], ['agy', 'antigravity']]);
const START_OPTIONS = new Set(['--pane', '--kind', '--timeout']);
const TRACE_OPTIONS = new Set(['--pane', '--actor', '--harness', '--name', '--cwd', '--model', '--effort', '--persona', '--ticket', '--timeout']);
const PROMPT_STATES = new Set(['idle', 'working', 'blocked', 'done', 'unknown']);
const MAX_PROMPT_TIMEOUT = (1n << 64n) - 1n; // Herdr's millisecond option is an unsigned 64-bit integer.

function destination(arg) {
  return arg && !arg.dynamic && !arg.value.startsWith('-') && PANE.test(arg.value) ? arg.value : undefined;
}

// Validate only the supported static CLI shapes; a valid shape is not evidence of a native session ID.
// Herdr accepts --flag=value. Brain trace's launch parser accepts only separate option/value pairs.
// Forwarded native argv is opaque (it could reopen a saved session), so don't extract a target from it.
function launchTarget(args, trace) {
  const options = trace ? TRACE_OPTIONS : START_OPTIONS;
  const flags = new Map(), names = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg.dynamic || arg.split) return undefined;
    if (!arg.value.startsWith('-')) { names.push(arg.value); continue; }
    const eq = arg.value.indexOf('=');
    if (trace && eq !== -1) return undefined;
    const flag = eq < 0 ? arg.value : arg.value.slice(0, eq);
    if (!options.has(flag) || flags.has(flag)) return undefined;
    const slot = eq < 0 ? args[++i] : { value: arg.value.slice(eq + 1) };
    if (!slot?.value || slot.dynamic || slot.split || slot.value.startsWith('--')) return undefined;
    flags.set(flag, slot.value);
  }
  const pane = destination({ value: flags.get('--pane') || '' });
  const timeout = flags.get('--timeout');
  if (!pane || (timeout && (!/^\d+$/.test(timeout) || +timeout < (trace ? 1000 : 1) || +timeout > (trace ? 60000 : 300000)))) return undefined;
  if (!trace) {
    const harness = HERDR_KINDS.get(flags.get('--kind'));
    return harness && names.length === 1 && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(names[0]) ? { pane, harness } : undefined;
  }
  const harness = flags.get('--harness');
  if (names.length || !['pi', 'claude'].includes(harness) || !/^[a-z][a-z0-9_-]{0,31}$/.test(flags.get('--name') || '')) return undefined;
  const matches = (flag, regex) => !flags.has(flag) || regex.test(flags.get(flag));
  if (!matches('--actor', /^[A-Za-z0-9_-]{32,128}$/) || !matches('--persona', /^[a-z][a-z0-9-]{0,79}$/) ||
    !matches('--ticket', /^[A-Z][A-Z0-9]{1,15}-[1-9]\d*$/) || !matches('--effort', /^(off|minimal|low|medium|high|xhigh|max)$/) ||
    !matches('--model', /^(?!.*(?:[sp]k-|:\/\/))[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/)) return undefined;
  return { pane, harness };
}

function promptTarget(args) {
  const positional = [];
  let literal = false, wait = false, timeout = false, until = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg.dynamic || arg.split) return undefined;
    if (literal || !arg.value.startsWith('-')) positional.push(arg);
    else if (arg.value === '--') literal = true;
    else if (arg.value === '--wait') {
      if (wait) return undefined;
      wait = true;
    } else {
      const eq = arg.value.indexOf('=');
      const flag = eq < 0 ? arg.value : arg.value.slice(0, eq);
      if (flag !== '--timeout' && flag !== '--until') return undefined;
      const slot = eq < 0 ? args[++i] : { value: arg.value.slice(eq + 1) };
      if (!slot || slot.dynamic || slot.split) return undefined;
      if (flag === '--timeout') {
        if (timeout || !/^\d{1,20}$/.test(slot.value) || BigInt(slot.value) > MAX_PROMPT_TIMEOUT || BigInt(slot.value) === 0n) return undefined;
        timeout = true;
      } else {
        if (!PROMPT_STATES.has(slot.value)) return undefined;
        until = true;
      }
    }
  }
  return positional.length === 2 && positional[1].value.trim() && (!until || wait) ? destination(positional[0]) : undefined;
}

function pick(object, keys, accept = value => value !== undefined && value !== null && value !== '') {
  for (const key of keys) {
    let value = object;
    for (const part of key.split('.')) value = value && typeof value === 'object' ? value[part] : undefined;
    if (accept(value)) return value;
  }
  return undefined;
}

const text = (value, pattern) => (typeof value === 'string' && pattern.test(value) ? value : undefined);

function classify(command) {
  if (typeof command !== 'string' || !command) return {};
  const shell = shellCommands(command);
  if (!shell) return {};
  const acts = new Set();
  const targets = new Set();
  let launchHarness, dispatchValidated;
  for (const words of shell.commands) {
    let start = 0;
    while (start < words.length && ((!words[start].dynamic && WRAPPERS.has(words[start].value)) || /^[A-Za-z_]\w*=/.test(words[start].value))) start += 1;
    const argv = words.slice(start);
    if (!argv.length || argv[0].dynamic) continue;
    // Static act patterns see spaces between argv slots only, never whitespace embedded inside one.
    const shape = argv.map(arg => arg.value.replace(/\s/g, '\0')).join(' ');
    for (const [kind, pattern] of ACTS) if (pattern.test(shape)) acts.add(kind);
    const [cmd, sub, verb, ...rest] = argv;
    let kind, target, launch;
    if (cmd.value === 'herdr' && !sub?.dynamic && !verb?.dynamic) {
      // A generic `pane run` sends shell text, not evidence of a native agent launch.
      if (sub?.value === 'agent' && verb?.value === 'start') { kind = 'spawn'; launch = launchTarget(rest, false); }
      if (sub?.value === 'agent' && verb?.value === 'prompt') { kind = 'dispatch'; target = promptTarget(rest); }
    } else if (cmd.value === 'node' && /(?:^|\/)brain-trace\.cjs$/.test(sub?.value || '') && !sub.split && !verb?.dynamic && verb?.value === 'launch') {
      kind = 'spawn'; launch = launchTarget(rest, true);
    }
    if (kind) acts.add(kind);
    // A whole-tool result cannot establish execution or success for a segment of a list, pipeline,
    // background job, or wrapper. Keep static act kinds, but no lineage destination in those cases.
    if (shell.direct && start === 0) {
      if (launch) { targets.add(launch.pane); launchHarness = launch.harness; }
      else if (target) { targets.add(target); dispatchValidated = true; }
    }
  }
  const ordered = [...ACTS.map(([kind]) => kind), 'spawn', 'dispatch'].filter(kind => acts.has(kind));
  return {
    ...(ordered.length ? { acts: ordered } : {}),
    // The event has one target list, so do not attach it to two different kinds of act.
    ...(targets.size && !(acts.has('spawn') && acts.has('dispatch')) ? { targets: [...targets].slice(0, 8) } : {}),
    ...(launchHarness ? { launchHarness } : {}),
    ...(dispatchValidated ? { dispatchValidated } : {}),
  };
}

function physicalDirectory(cwd) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return undefined;
  try {
    const resolved = fs.realpathSync.native(cwd);
    return fs.statSync(resolved).isDirectory() ? resolved : undefined;
  } catch { return undefined; }
}

// The checkout a directory belongs to, read from the files git keeps, without starting git.
function checkout(cwd) {
  if (typeof cwd !== 'string' || !cwd) return {};
  return checkoutAt(physicalDirectory(path.isAbsolute(cwd) ? cwd : path.resolve(cwd)));
}

function checkoutAt(dir) {
  for (let depth = 0; dir && depth < 40; depth += 1) {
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

// Older Codex records conflated tool cwd and session cwd. They still count as activity but cannot prove location.
function sessionLocation(event, entry) {
  const fromProcess = entry?.sessionCwd === 'process' || REGISTRY.harnesses[event.harness]?.sessionCwd === 'process';
  const cwd = fromProcess ? event.sessionCwd : event.cwd;
  if (fromProcess && (typeof cwd !== 'string' || !path.isAbsolute(cwd))) return null;
  return { cwd, root: event.root, physicalCwd: event.physicalCwd };
}

function derive(event, { env = process.env, run } = {}) {
  const out = {};
  const place = event.physicalCwd ? checkoutAt(event.physicalCwd) : checkout(event.sessionCwd || event.cwd || process.cwd());
  if (place.root) out.root = place.root;
  if (place.project) out.project = place.project;
  if (place.branch) out.branch = place.branch;
  for (const [key, variable] of [['pane', 'HERDR_PANE_ID'], ['tab', 'HERDR_TAB_ID'], ['workspace', 'HERDR_WORKSPACE_ID']]) {
    if (PANE.test(env[variable] || '')) out[key] = env[variable];
  }
  const label = ['session.start', 'prompt'].includes(event.event) ? tabLabel(env, run) : undefined;
  const tabTicket = ticketIn(label);
  if (label !== undefined && !tabTicket) out.tabTicketless = true;
  const sources = [['branch', ticketIn(place.branch)], ['worktree', ticketIn(place.root && path.basename(place.root))], ['tab', tabTicket]];
  for (const [source, ticket] of sources) {
    if (ticket) { out.ticket = ticket; out.ticketFrom = source; break; }
  }
  if (personaFile(place.root, event.agentType)) { out.persona = event.agentType; out.personaFrom = 'agent-type'; }
  else {
    const named = /\(([a-z][a-z0-9-]{0,79})\)\s*$/.exec(label || '');
    if (named) { out.persona = named[1]; out.personaFrom = 'tab'; }
  }
  return out;
}

// Exact paths inside the native envelope: neither metadata aliases nor inherited properties establish tool input.
function nativeField(object, key) {
  if (typeof key !== 'string') return undefined;
  for (const part of key.split('.')) {
    if (!object || typeof object !== 'object' || Array.isArray(object) || !Object.hasOwn(object, part)) return undefined;
    object = object[part];
  }
  return object;
}

function shellCommand(payload, shell) {
  if (!Array.isArray(shell?.tools)) return undefined;
  const tool = nativeField(payload, shell.name);
  if (!shell.tools.includes(tool)) return undefined;
  const args = nativeField(payload, shell.input);
  if (tool === 'Monitor' && args && Object.hasOwn(args, 'ws')) return undefined; // WebSocket mode is not shell input.
  return nativeField(args, shell.argument);
}

// Record only a recognized foreground request mode, never infer it from a generic tool outcome or result text.
function foregroundShell(payload, shell) {
  const policy = shell?.foreground;
  if (!policy || nativeField(payload, shell.name) !== policy.tool) return false;
  if (!policy.backgroundFlag) return true;
  const args = nativeField(payload, shell.input);
  // Claude Bash's optional run_in_background flag defaults to false. Mistyped or inherited flags aren't evidence.
  return args && typeof args === 'object' &&
    (!(policy.backgroundFlag in args) || nativeField(args, policy.backgroundFlag) === false);
}

function allowedToolMetadata(entry, tool) {
  const tools = entry?.toolMetadata?.tools;
  return tools && typeof tool === 'string' && Object.hasOwn(tools, tool) ? tools[tool] : undefined;
}

const nativeCwd = payload => pick(payload, ['cwd', 'workspacePaths.0']);

function hasToolOutcomeSignal(entry) {
  return ['event', 'isError', 'error-string'].includes(entry?.toolOutcome);
}

// A native payload, in any registered harness's spelling, as one event. Returns null for an event the harness's
// entry does not map, so an unknown event is dropped instead of guessed.
function normalize(harness, payload, entry = REGISTRY.harnesses[harness]) {
  if (!entry || !payload || typeof payload !== 'object') return null;
  const native = pick(payload, ['hook_event_name', 'hookEventName', 'event']);
  const kind = typeof native === 'string' && Object.hasOwn(entry.events, native) ? entry.events[native] : undefined;
  if (!kind) return null;
  const event = { v: SCHEMA, event: kind, harness };
  const set = (key, value, pattern) => { const clean = text(value, pattern); if (clean) event[key] = clean; };
  set('session', pick(payload, ['session_id', 'sessionId', 'conversationId']), ID);
  set('turn', pick(payload, ['turn_id', 'turnId']), ID);
  set('agentId', pick(payload, ['agent_id', 'agentId']), ID);
  set('agentType', pick(payload, ['agent_type', 'agentType']), NAME);
  set('model', pick(payload, ['model', 'modelName', 'model.id'], value => text(value, MODEL)), MODEL);
  if (kind === 'prompt' && entry.promptSource === 'pi-input') {
    if (PI_INPUT_SOURCES.has(payload.source)) event.source = payload.source;
  } else set('source', payload.source, NAME);
  set('reason', pick(payload, ['reason']), NAME);
  if (kind === 'session.start' && entry.sessionStart) {
    const { field, fresh, reopen } = entry.sessionStart;
    const signal = nativeField(payload, field);
    if (fresh.includes(signal)) event.sessionOrigin = 'fresh';
    else if (reopen.includes(signal)) event.sessionOrigin = 'reopen';
  }
  set('notice', pick(payload, ['notification_type', 'notificationType']), NAME);
  const cwd = nativeCwd(payload);
  if (typeof cwd === 'string' && path.isAbsolute(cwd)) event.cwd = cwd.slice(0, 1024);
  const prompt = pick(payload, ['prompt', 'text', 'lastUserInput']);
  if (kind === 'prompt' && typeof prompt === 'string') event.promptChars = prompt.length;
  if (kind === 'invoke' && Number.isInteger(payload.invocationNum)) event.invocation = payload.invocationNum;
  if (kind === 'tool' || kind === 'tool.fail' || kind === 'permission') {
    set('tool', pick(payload, ['tool_name', 'toolName', 'toolCall.name']), NAME);
    set('toolId', pick(payload, ['tool_use_id', 'toolCallId', 'toolCall.id']), ID);
    if (kind !== 'permission') {
      const metadata = entry.toolMetadata;
      const fields = allowedToolMetadata(entry, nativeField(payload, metadata?.name));
      if (fields) {
        const args = nativeField(payload, metadata.input);
        for (const key of ['skill', 'subagent']) set(key, nativeField(args, fields[key]), NAME);
      }
      Object.assign(event, classify(shellCommand(payload, entry.shell)));
      if (event.dispatchValidated === true && foregroundShell(payload, entry.shell)) event.dispatchForeground = true;
      event.event = 'tool';
      // Record only explicit native tool outcomes, never result text or a presumed subprocess exit code.
      if (entry.toolOutcome === 'event') event.ok = kind !== 'tool.fail';
      if (entry.toolOutcome === 'isError' && typeof payload.isError === 'boolean') event.ok = !payload.isError;
      if (entry.toolOutcome === 'error-string' && kind === 'tool' && Object.hasOwn(payload, 'error') && typeof payload.error === 'string') {
        event.ok = payload.error === '';
      }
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

function safeParent(dir, uid, create) {
  // Resolve system aliases such as macOS /var, then check the canonical chain top-down. Other users must not be
  // able to swap a component before open; a root/user-owned sticky directory (such as /tmp) protects its children.
  let real;
  try { real = fs.realpathSync(dir); } catch (error) {
    if (!create || error.code !== 'ENOENT') throw error;
    real = path.join(safeParent(path.dirname(dir), uid, create), path.basename(dir));
    try { fs.mkdirSync(real, { mode: 0o700 }); } catch (err) { if (err.code !== 'EEXIST') throw err; }
  }
  const { root } = path.parse(real);
  let current = root;
  for (const part of ['', ...real.slice(root.length).split('/').filter(Boolean)]) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current);
    if (!stat.isDirectory() || (stat.uid !== uid && stat.uid !== 0) || ((stat.mode & 0o022) && !(stat.mode & 0o1000))) throw new Error('Unsafe telemetry ancestor');
  }
  return real;
}

function withStoreFile(now, env, write, use) {
  const { O_NOFOLLOW, O_NONBLOCK, O_RDONLY, O_WRONLY, O_APPEND, O_CREAT } = fs.constants;
  if (!O_NOFOLLOW || !O_NONBLOCK || !process.geteuid) return null;
  const uid = process.geteuid();
  const file = path.resolve(storeFile(now, env));
  const requestedDir = path.dirname(file);
  const dir = path.join(safeParent(path.dirname(requestedDir), uid, write), path.basename(requestedDir));
  if (write) {
    try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (err) { if (err.code !== 'EEXIST') throw err; }
  }
  const ds = fs.lstatSync(dir);
  if (!ds.isDirectory() || ds.uid !== uid || (ds.mode & 0o7077)) return null;
  const fd = fs.openSync(path.join(dir, path.basename(file)), O_NOFOLLOW | O_NONBLOCK | (write ? O_WRONLY | O_APPEND | O_CREAT : O_RDONLY), 0o600);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1 || (stat.mode & 0o7177)) return null;
    return use(fd);
  } finally { fs.closeSync(fd); }
}

// One append per event. A line is short enough to land whole, so there is no lock, queue or background process.
function append(event, { env = process.env, now = Date.now() } = {}) {
  try {
    const line = `${JSON.stringify({ t: new Date(now).toISOString(), ...event })}\n`;
    const size = Buffer.byteLength(line);
    if (size > MAX_LINE) return false;
    return withStoreFile(now, env, true, fd => fs.writeSync(fd, line) === size) === true;
  } catch { return false; }
}

function readDay(now, env) {
  try { return withStoreFile(now, env, false, fd => fs.readFileSync(fd, 'utf8')); }
  catch { return null; }
}

// Normalize, derive and append. Never throws: telemetry must not be able to fail a hook.
function record(harness, payload, options = {}) {
  try {
    const env = options.env || process.env;
    if (/^(off|0|false)$/i.test(env.AGENT_BRAIN_TELEMETRY || '')) return null;
    const entry = options.entry || REGISTRY.harnesses[harness];
    const event = normalize(harness, payload, entry);
    if (!event) return null;
    // In Codex the hook process runs in the session cwd; stdin cwd may be the tool's execution directory.
    if (entry.sessionCwd === 'process') event.sessionCwd = process.cwd();
    const physicalCwd = physicalDirectory(event.sessionCwd || nativeCwd(payload));
    if (physicalCwd) event.physicalCwd = physicalCwd;
    Object.assign(event, derive(event, options));
    return append(event, options) ? event : null;
  } catch { return null; }
}

module.exports = { SCHEMA, REGISTRY, classify, checkout, ticketIn, derive, normalize, storeDir, storeFile, append, readDay, record, sessionLocation, physicalDirectory, hasToolOutcomeSignal, allowedToolMetadata };
