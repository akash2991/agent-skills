'use strict';

// Reading factory telemetry: the events of the last days, and one summary per agent session. Plain arithmetic over
// the lines core.cjs wrote; anything a harness cannot report stays absent instead of becoming a zero.

const { REGISTRY, readDay, sessionLocation, hasToolOutcomeSignal, allowedToolMetadata } = require('./core.cjs');

const DAY = 24 * 3600 * 1000;
const SPAWN_LEAD_MS = 10 * 60 * 1000;
const SPAWN_COMPLETION_MS = 60_000;
const DISPATCH_EARLY_MS = 60_000;
const DISPATCH_POST_TURN_MS = 5_000;

function load({ days = 7, env = process.env, now = Date.now() } = {}) {
  const events = [];
  const cutoff = now - days * DAY;
  if (!Number.isFinite(cutoff) || !Number.isFinite(+now) || cutoff > now) return events;
  for (let shard = Math.floor(cutoff / DAY) * DAY; shard <= now; shard += DAY) {
    const body = readDay(shard, env);
    if (!body) continue;
    for (const line of body.split('\n')) {
      if (!line) continue;
      try {
        const event = JSON.parse(line);
        const at = Date.parse(event?.t);
        if (typeof event?.event === 'string' && at >= cutoff && at <= now) events.push(event);
      } catch { /* a torn or foreign line is skipped */ }
    }
  }
  return events.sort((a, b) => Date.parse(a.t) - Date.parse(b.t));
}

// Which event kinds a harness reports, so a reader can tell "none happened" from "cannot be seen".
function reports(harness) {
  return new Set(Object.values(REGISTRY.harnesses[harness]?.events || {}));
}

// These intervals are only for lineage. A late event after shutdown may still count toward session totals,
// but cannot reopen the pane's observed occupancy. Only a new native start can do that.
function observeOccupancy(windows, event, at, ownTurnEnd) {
  let window = windows.at(-1);
  if (!window || event.event === 'session.start') {
    if (window && window.closedAt === undefined) window.closedAt = at;
    const nativeStart = event.event === 'session.start';
    const reopen = nativeStart && (event.sessionOrigin === 'reopen' || ['resume', 'reload'].includes(event.reason) ||
      ['resume', 'compact'].includes(event.source));
    window = { start: at, end: at, origin: !window, fresh: nativeStart && event.sessionOrigin === 'fresh' && !reopen, reopen };
    windows.push(window);
  }
  if (window.closedAt !== undefined) return;
  window.end = at;
  if (ownTurnEnd) window.lastTurnEnd = at;
  if (event.event === 'session.end') window.closedAt = at;
  return window;
}

// A completion in an observed occupancy must not be reused for a future occupant, even if the current
// one is too old to be a launch candidate. A recent start is still an ambiguity after shutdown: the
// post-tool hook might have arrived late, but that tail cannot establish parentage for either occupant.
function spawnCandidates(link, occupants) {
  const present = occupants.filter(([window]) => window.start <= link.at &&
    link.at <= Math.max(window.closedAt ?? window.end, window.start + SPAWN_COMPLETION_MS));
  if (present.length) {
    if (present.length !== 1) return present; // Preserve the ambiguity rather than letting age break the tie.
    return present.filter(([window, session]) => session.session !== link.by && link.at <= window.start + SPAWN_COMPLETION_MS &&
      (window.closedAt === undefined || link.at < window.closedAt));
  }
  return occupants.filter(([window, session]) => session.session !== link.by &&
    window.start > link.at && window.start <= link.at + SPAWN_LEAD_MS);
}

function unconfirmedSpawns(linksByPane, occupancyByPane) {
  const matches = new Map();
  for (const [pane, links] of linksByPane) {
    const occupants = [...(occupancyByPane.get(pane) || [])];
    for (const link of links) {
      if (link.act !== 'spawn') continue;
      const candidates = spawnCandidates(link, occupants);
      for (const [window, session] of candidates) {
        // All windows constrain matching, but a reopen cannot earn or overwrite an origin candidate.
        if (!window.origin || !window.fresh || session.harness !== link.launchHarness || session.changedPane) continue;
        if (matches.has(session.session) || candidates.length !== 1) matches.set(session.session, null);
        else matches.set(session.session, link.by);
      }
    }
  }
  return matches;
}

// A post-tool timestamp measures completion, not send time. Only the first observed lifecycle can
// acquire a session-level inference; a message to a reopened session cannot parent its earlier work.
function dispatchParent(window, links) {
  if (!window || window.reopen) return undefined;
  const earliest = window.start - DISPATCH_EARLY_MS;
  const callers = new Set();
  for (const link of links) {
    if (link.act !== 'dispatch' || link.at < earliest || (window.closedAt !== undefined && link.at >= window.closedAt)) continue;
    const inWindow = link.at <= window.end;
    const afterTurn = window.lastTurnEnd !== undefined && link.at <= window.lastTurnEnd + DISPATCH_POST_TURN_MS;
    if (!inWindow && !afterTurn) continue;
    callers.add(link.by);
    if (callers.size > 1) return undefined;
  }
  return callers.values().next().value;
}

// Analyze each evidence type separately. Unconfirmed launches neither compete with dispatch nor
// establish a parent. Within each set, discard cycles instead of favoring an arbitrary caller.
function discardCycles(parents) {
  const seen = new Set();
  for (const session of parents.keys()) {
    const path = new Set();
    let cursor = session;
    while (parents.get(cursor) && !seen.has(cursor) && !path.has(cursor)) {
      path.add(cursor);
      cursor = parents.get(cursor);
    }
    if (path.has(cursor)) {
      const first = cursor;
      do {
        const by = parents.get(cursor);
        parents.delete(cursor);
        cursor = by;
      } while (cursor !== first);
    }
    for (const visited of path) seen.add(visited);
  }
}

function updateAttribution(session, event) {
  const location = sessionLocation(event);
  // A physical cwd can prove a move out of Git; an event with neither a checkout nor a physical cwd
  // is sparse, not proof that the prior checkout disappeared. Legacy Codex events supply no location.
  const checkoutObserved = location && (event.root || location.physicalCwd);
  const checkoutChanged = checkoutObserved && session.root !== event.root;
  const branchChanged = location && (checkoutObserved || event.branch) && session.branch !== event.branch;
  const tabChanged = event.tab && session.tab && event.tab !== session.tab;
  const tabTicketless = event.tab && event.tab === session.tab && event.tabTicketless === true;
  if ((session.ticketFrom === 'branch' && (checkoutChanged || branchChanged)) ||
    (session.ticketFrom === 'worktree' && checkoutChanged) || (session.ticketFrom === 'tab' && (tabChanged || tabTicketless))) {
    delete session.ticket;
    delete session.ticketFrom;
  }
  if (!location) return;
  for (const key of ['project', 'root', 'branch', 'sessionCwd']) {
    if (event[key]) session[key] = event[key];
    else if (checkoutChanged || (key === 'branch' && checkoutObserved)) delete session[key];
  }
  if (event.ticket) {
    session.ticket = event.ticket;
    if (event.ticketFrom) session.ticketFrom = event.ticketFrom;
    else delete session.ticketFrom;
  }
  // A subagent shares its parent's session; only the session's own events name its persona.
  if (event.persona && !event.agentId) { session.persona = event.persona; session.personaFrom = event.personaFrom; }
}

function summarize(events) {
  const sessions = new Map();
  const sessionsByPane = new Map();
  const occupancyByPane = new Map();
  const linksByPane = new Map();
  for (const event of events) {
    if (!event.session) continue;
    const at = Date.parse(event.t);
    let s = sessions.get(event.session);
    if (!s) {
      const known = reports(event.harness);
      s = { session: event.session, harness: event.harness, start: at, end: at,
        idleSince: null, blockedSince: null, awaitingPrompt: true, occupancy: [] };
      if (known.has('session.end')) s.ended = false;
      if (known.has('prompt') || known.has('invoke')) s.prompts = 0;
      if (known.has('turn.end')) s.turns = 0;
      if (Object.hasOwn(s, 'prompts') && Object.hasOwn(s, 'turns')) s.promptGapMs = 0;
      if (known.has('tool') || known.has('tool.fail')) {
        Object.assign(s, { tools: 0, acts: {}, skills: [] });
        if (hasToolOutcomeSignal(REGISTRY.harnesses[event.harness])) Object.assign(s, { toolFails: 0, testFails: 0 });
      }
      if (known.has('subagent.start')) s.subagents = 0;
      if (known.has('permission')) Object.assign(s, { permissions: 0, blockedMs: 0 });
      if (known.has('compact')) s.compactions = 0;
      if (known.has('turn.fail')) s.failedTurns = 0;
      sessions.set(event.session, s);
    }
    s.end = Math.max(s.end, at);
    const ownTurnEnd = event.event === 'turn.end' && !event.agentId && s.turns !== undefined;
    const window = observeOccupancy(s.occupancy, event, at, ownTurnEnd);
    if (event.pane) {
      if (window) {
        if (!occupancyByPane.has(event.pane)) occupancyByPane.set(event.pane, new Map());
        occupancyByPane.get(event.pane).set(window, s);
      }
      if (!sessionsByPane.has(event.pane)) sessionsByPane.set(event.pane, new Set());
      sessionsByPane.get(event.pane).add(event.session);
      if (s.pane && s.pane !== event.pane) s.changedPane = true;
    }
    updateAttribution(s, event);
    for (const key of ['pane', 'tab', 'workspace', 'model']) if (event[key]) s[key] = event[key];
    if (s.blockedSince !== null && event.event !== 'permission' && event.event !== 'notify') { s.blockedMs += at - s.blockedSince; s.blockedSince = null; }
    const prompt = event.event === 'prompt' || (event.event === 'invoke' && s.awaitingPrompt);
    if (prompt && s.prompts !== undefined) {
      s.prompts += 1;
      if (s.idleSince !== null) {
        if (s.promptGapMs !== undefined) s.promptGapMs += at - s.idleSince;
        s.idleSince = null;
      }
      s.awaitingPrompt = false;
    }
    if (ownTurnEnd) { s.turns += 1; s.idleSince = at; s.awaitingPrompt = true; }
    if (event.event === 'turn.fail' && s.failedTurns !== undefined) { s.failedTurns += 1; s.idleSince = at; s.awaitingPrompt = true; }
    if (event.event === 'permission' && s.permissions !== undefined) { s.permissions += 1; if (s.blockedSince === null) s.blockedSince = at; }
    if (event.event === 'compact' && s.compactions !== undefined) s.compactions += 1;
    if (event.event === 'subagent.start' && s.subagents !== undefined) s.subagents += 1;
    if (s.ended !== undefined) {
      if (event.event === 'session.start') s.ended = false; // Resume or reload keeps the previous activity totals.
      if (event.event === 'session.end') { s.ended = true; s.idleSince = null; }
    }
    if (event.event === 'tool' && s.tools !== undefined) {
      s.tools += 1;
      if (typeof event.ok !== 'boolean') delete s.toolFails;
      else if (event.ok === false && s.toolFails !== undefined) s.toolFails += 1;
      for (const act of event.acts || []) {
        s.acts[act] = (s.acts[act] || 0) + 1;
        if (act === 'test') {
          if (typeof event.ok !== 'boolean') delete s.testFails;
          else if (event.ok === false && s.testFails !== undefined) s.testFails += 1;
        }
        // A successful background-task acknowledgement is not prompt submission. Legacy records lack
        // foreground evidence and cannot be rechecked without the original input.
        const validated = act === 'dispatch' ? event.dispatchValidated === true && event.dispatchForeground === true
          : act === 'spawn' && event.launchHarness;
        if (event.ok === true && validated) for (const target of event.targets || []) {
          if (!linksByPane.has(target)) linksByPane.set(target, []);
          linksByPane.get(target).push({ at, act, by: event.session, launchHarness: event.launchHarness });
        }
      }
      if (allowedToolMetadata(REGISTRY.harnesses[event.harness], event.tool)?.skill &&
          typeof event.skill === 'string' && event.skill && !s.skills.includes(event.skill) && s.skills.length < 64) s.skills.push(event.skill);
    }
  }
  const list = [...sessions.values()];
  const candidates = unconfirmedSpawns(linksByPane, occupancyByPane);
  const parents = new Map();
  for (const s of list) {
    if (s.changedPane || sessionsByPane.get(s.pane)?.size !== 1) continue;
    const mine = (linksByPane.get(s.pane) || []).filter(x => x.by !== s.session);
    const by = dispatchParent(s.occupancy[0], mine);
    if (by) parents.set(s.session, by);
  }
  discardCycles(candidates);
  discardCycles(parents);
  for (const s of list) {
    const candidate = candidates.get(s.session);
    if (candidate) s.unconfirmedSpawnFrom = candidate;
    const by = parents.get(s.session);
    if (by) { s.parent = by; s.parentFrom = 'dispatch'; }
    for (const key of ['idleSince', 'blockedSince', 'awaitingPrompt', 'occupancy', 'changedPane']) delete s[key];
  }
  return list.sort((a, b) => b.end - a.end);
}

module.exports = { load, summarize, reports };
