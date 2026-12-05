'use strict';

// Reading factory telemetry: the events of the last days, and one summary per agent session. Plain arithmetic over
// the lines core.cjs wrote; anything a harness cannot report stays absent instead of becoming a zero.

const fs = require('node:fs');
const path = require('node:path');
const { REGISTRY, storeDir } = require('./core.cjs');

const DAY = 24 * 3600 * 1000;
const SPAWN_WINDOW_MS = 10 * 60 * 1000;

function load({ days = 7, env = process.env, now = Date.now() } = {}) {
  const dir = storeDir(env);
  const events = [];
  for (let back = days; back >= 0; back -= 1) {
    const file = path.join(dir, `events-${new Date(now - back * DAY).toISOString().slice(0, 10)}.jsonl`);
    let body;
    try { body = fs.readFileSync(file, 'utf8'); } catch { continue; }
    for (const line of body.split('\n')) {
      if (!line) continue;
      try {
        const event = JSON.parse(line);
        if (event && typeof event === 'object' && typeof event.event === 'string' && Number.isFinite(Date.parse(event.t))) events.push(event);
      } catch { /* a torn or foreign line is skipped */ }
    }
  }
  return events.sort((a, b) => Date.parse(a.t) - Date.parse(b.t));
}

// Which event kinds a harness reports, so a reader can tell "none happened" from "cannot be seen".
function reports(harness) {
  return new Set(Object.values(REGISTRY.harnesses[harness]?.events || {}));
}

function summarize(events) {
  const sessions = new Map();
  const spawns = [];
  for (const event of events) {
    if (!event.session) continue;
    const at = Date.parse(event.t);
    let s = sessions.get(event.session);
    if (!s) {
      s = { session: event.session, harness: event.harness, start: at, end: at, ended: false,
        prompts: 0, turns: 0, tools: 0, toolFails: 0, acts: {}, testFails: 0, skills: [], subagents: 0,
        waitMs: 0, blockedMs: 0, idleSince: null, blockedSince: null, awaitingPrompt: true };
      const known = reports(event.harness);
      if (known.has('permission')) s.permissions = 0;
      if (known.has('compact')) s.compactions = 0;
      if (known.has('turn.fail')) s.failedTurns = 0;
      sessions.set(event.session, s);
    }
    s.end = Math.max(s.end, at);
    for (const key of ['project', 'root', 'branch', 'ticket', 'ticketFrom', 'pane', 'tab', 'workspace', 'model']) if (event[key]) s[key] = event[key];
    // A subagent shares its parent's session; its persona is its own, so only the session's own events name it.
    if (event.persona && !event.agentId) { s.persona = event.persona; s.personaFrom = event.personaFrom; }
    if (s.blockedSince !== null && event.event !== 'permission' && event.event !== 'notify') { s.blockedMs += at - s.blockedSince; s.blockedSince = null; }
    const prompt = event.event === 'prompt' || (event.event === 'invoke' && s.awaitingPrompt);
    if (prompt) {
      s.prompts += 1;
      if (s.idleSince !== null) { s.waitMs += at - s.idleSince; s.idleSince = null; }
      s.awaitingPrompt = false;
    }
    if (event.event === 'turn.end' && !event.agentId) { s.turns += 1; s.idleSince = at; s.awaitingPrompt = true; }
    if (event.event === 'turn.fail') { s.failedTurns = (s.failedTurns || 0) + 1; s.idleSince = at; s.awaitingPrompt = true; }
    if (event.event === 'permission') { s.permissions = (s.permissions || 0) + 1; if (s.blockedSince === null) s.blockedSince = at; }
    if (event.event === 'compact') s.compactions = (s.compactions || 0) + 1;
    if (event.event === 'subagent.start') s.subagents += 1;
    if (event.event === 'session.end') { s.ended = true; s.idleSince = null; }
    if (event.event === 'tool') {
      s.tools += 1;
      if (event.ok === false) s.toolFails += 1;
      for (const act of event.acts || []) {
        s.acts[act] = (s.acts[act] || 0) + 1;
        if (act === 'test' && event.ok === false) s.testFails += 1;
        if ((act === 'spawn' || act === 'dispatch') && event.ok !== false) for (const target of event.targets || []) spawns.push({ at, act, target, by: event.session });
      }
      if (event.skill && !s.skills.includes(event.skill) && s.skills.length < 64) s.skills.push(event.skill);
    }
  }
  const list = [...sessions.values()];
  // A session's parent is the session that started an agent in its pane shortly before it began, else the first
  // other session to send that pane a prompt while it ran.
  for (const s of list) {
    if (!s.pane) continue;
    const mine = spawns.filter(x => x.target === s.pane && x.by !== s.session);
    const started = mine.filter(x => x.act === 'spawn' && x.at <= s.start + 60_000 && x.at >= s.start - SPAWN_WINDOW_MS).pop();
    const sent = mine.find(x => x.act === 'dispatch' && x.at >= s.start - 60_000 && x.at <= s.end);
    const parent = started || sent;
    if (parent) { s.parent = parent.by; s.parentFrom = parent.act; }
  }
  for (const s of list) { delete s.idleSince; delete s.blockedSince; delete s.awaitingPrompt; }
  return list.sort((a, b) => b.end - a.end);
}

module.exports = { load, summarize, reports };
