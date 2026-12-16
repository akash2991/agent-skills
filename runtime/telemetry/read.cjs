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
    window = { start: at, end: at, observedStart: event.event === 'session.start' };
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

function spawnParents(linksByPane, occupancyByPane) {
  const matches = new Map();
  for (const [pane, links] of linksByPane) {
    const occupants = [...(occupancyByPane.get(pane) || [])];
    for (const link of links) {
      if (link.act !== 'spawn') continue;
      const candidates = spawnCandidates(link, occupants);
      for (const session of new Set(candidates.map(([, s]) => s))) {
        // First-seen occupants still constrain a match, including against later starts, but only a
        // native start establishes that a candidate could have begun as a result of this spawn.
        if (matches.has(session) || candidates.length !== 1 || !candidates[0][0].observedStart || session.changedPane) matches.set(session, null);
        else matches.set(session, link.by);
      }
    }
  }
  return matches;
}

// A post-tool timestamp measures completion, not send time. A known-successful dispatch can finish just after
// a turn, but neither that tail nor an early-start allowance can bridge an observed shutdown or restart.
function dispatchParent(windows, links) {
  const callers = new Set();
  let witnessed = false;
  for (const link of links) {
    if (link.act !== 'dispatch') continue;
    let possible = false;
    for (const [index, window] of windows.entries()) {
      const earliest = window.start - (index === 0 ? DISPATCH_EARLY_MS : 0);
      if (link.at < earliest || (window.closedAt !== undefined && link.at >= window.closedAt)) continue;
      const inWindow = link.at <= window.end;
      const afterTurn = window.lastTurnEnd !== undefined && link.at <= window.lastTurnEnd + DISPATCH_POST_TURN_MS;
      if (!inWindow && !afterTurn) continue;
      possible = true;
      witnessed ||= inWindow || link.ok === true;
    }
    if (possible) callers.add(link.by);
    if (callers.size > 1) return undefined;
  }
  return witnessed ? callers.values().next().value : undefined;
}

// Each session has at most one parent candidate. Drop all edges of the given evidence type on each
// cycle rather than letting iteration order decide which equally plausible claim survives.
function discardParentCycles(parents, from) {
  const seen = new Set();
  for (const session of parents.keys()) {
    const path = new Set();
    let cursor = session;
    while (parents.has(cursor) && !seen.has(cursor) && !path.has(cursor)) {
      path.add(cursor);
      cursor = parents.get(cursor).by;
    }
    if (path.has(cursor)) {
      const first = cursor;
      do {
        const edge = parents.get(cursor);
        if (edge.from === from) parents.delete(cursor);
        cursor = edge.by;
      } while (cursor !== first);
    }
    for (const visited of path) seen.add(visited);
  }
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
    for (const key of ['pane', 'tab', 'workspace', 'model']) if (event[key]) s[key] = event[key];
    if (sessionLocation(event)) {
      for (const key of ['project', 'root', 'branch', 'ticket', 'ticketFrom', 'sessionCwd']) if (event[key]) s[key] = event[key];
      // A subagent shares its parent's session; only the session's own events name its persona.
      if (event.persona && !event.agentId) { s.persona = event.persona; s.personaFrom = event.personaFrom; }
    }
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
        if ((act === 'spawn' || act === 'dispatch') && event.ok !== false) for (const target of event.targets || []) {
          if (!linksByPane.has(target)) linksByPane.set(target, []);
          linksByPane.get(target).push({ at, act, by: event.session, ok: event.ok });
        }
      }
      if (allowedToolMetadata(REGISTRY.harnesses[event.harness], event.tool)?.skill &&
          typeof event.skill === 'string' && event.skill && !s.skills.includes(event.skill) && s.skills.length < 64) s.skills.push(event.skill);
    }
  }
  const list = [...sessions.values()];
  const spawnedBy = spawnParents(linksByPane, occupancyByPane);
  const parents = new Map();
  for (const [child, by] of spawnedBy) if (by) parents.set(child.session, { by, from: 'spawn' });
  discardParentCycles(parents, 'spawn');
  for (const s of list) {
    // Do not replace spawn evidence dropped as cyclic with a weaker inference.
    if (spawnedBy.get(s) || s.changedPane || sessionsByPane.get(s.pane)?.size !== 1) continue;
    const mine = (linksByPane.get(s.pane) || []).filter(x => x.by !== s.session);
    const by = dispatchParent(s.occupancy, mine);
    if (by) parents.set(s.session, { by, from: 'dispatch' });
  }
  // The spawn graph is already acyclic. Any remaining cycle includes dispatch; drop its dispatch edges only.
  discardParentCycles(parents, 'dispatch');
  for (const s of list) {
    const edge = parents.get(s.session);
    if (edge) { s.parent = edge.by; s.parentFrom = edge.from; }
    for (const key of ['idleSince', 'blockedSince', 'awaitingPrompt', 'occupancy', 'changedPane']) delete s[key];
  }
  return list.sort((a, b) => b.end - a.end);
}

module.exports = { load, summarize, reports };
