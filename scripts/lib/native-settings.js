'use strict';

// Reading and writing a project's native harness settings (.claude/settings.json, .pi/settings.json), shared by the
// Langfuse opt-in, branch guard, and factory telemetry. A settings file must be a regular file containing a JSON
// object; it is replaced atomically, keeping its mode.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function readSettings(file, missingValue = {}, parse = bytes => JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''))) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Unsafe native settings');
    let value;
    try { value = parse(fs.readFileSync(file)); }
    catch { throw new Error('Native settings must contain valid JSON (contents omitted)'); }
    if (!value || typeof value !== 'object' || Array.isArray(value) || JSON.isRawJSON(value)) throw new Error('Native settings must be an object');
    return value;
  } catch (error) {
    if (error.code === 'ENOENT') return missingValue;
    throw error;
  }
}

function atomicJSON(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let mode = null;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Unsafe native settings path');
    mode = stat.mode & 0o777;
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  // A new file gets what the umask allows; an existing file keeps its mode, which creation alone would cut by the umask.
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: mode === null ? 0o644 : mode, flag: 'wx' });
  if (mode !== null) fs.chmodSync(temp, mode);
  fs.renameSync(temp, file);
}

// Replace the first managed slot, remove only managed duplicates, and keep unrelated entries in order.
function mergeOwnedEntries(entries, isOwned, replacement) {
  const next = [];
  let placed = false;
  for (const entry of entries) {
    if (!isOwned(entry)) next.push(entry);
    else if (!placed) { next.push(replacement); placed = true; }
  }
  if (!placed) next.push(replacement);
  return next;
}

// A command can share a group with project hooks. Keep those hooks and their group settings. Reuse the slot
// inside the group when its matcher/settings are compatible; otherwise insert a separate canonical group there.
function mergeOwnedHookGroups(groups, isOwned, replacement) {
  const next = [];
  let pending = replacement;
  for (const group of groups) {
    const entries = group.hooks ?? []; // Codex defaults an omitted hooks field to an empty array.
    const kept = entries.filter(hook => !isOwned(hook));
    if (kept.length === entries.length) { next.push(group); continue; }
    if (pending) {
      const { hooks: _, ...options } = group;
      const { hooks: [handler], ...wanted } = pending;
      if (Object.keys(options).length === Object.keys(wanted).length && Object.keys(options).every(key => options[key] === wanted[key] && Object.hasOwn(wanted, key))) {
        next.push({ ...group, hooks: mergeOwnedEntries(entries, isOwned, handler) });
        pending = undefined;
        continue;
      }
      next.push(pending);
      pending = undefined;
    }
    if (kept.length) next.push({ ...group, hooks: kept });
  }
  if (pending) next.push(pending);
  return next;
}

module.exports = { readSettings, atomicJSON, mergeOwnedEntries, mergeOwnedHookGroups };
