'use strict';

// Reading and writing a project's native harness settings (.claude/settings.json, .pi/settings.json), shared by the
// Langfuse opt-in, branch guard, and factory telemetry. A settings file must be a regular file containing a JSON
// object; it is replaced atomically, keeping its mode.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const MAX_SETTINGS_BYTES = 1024 * 1024;

function parseSettings(bytes) {
  try { return JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')); }
  catch { throw new Error('Native settings must contain valid JSON (contents omitted)'); }
}

function readSettings(file, missingValue = {}, parse = parseSettings) {
  let observed;
  try { observed = fs.lstatSync(file, { bigint: true }); }
  catch (error) { if (error.code === 'ENOENT') return missingValue; throw error; }
  if (!observed.isFile()) throw new Error('Unsafe native settings');
  if (observed.size > MAX_SETTINGS_BYTES) throw new Error(`Native settings exceed ${MAX_SETTINGS_BYTES} bytes`);
  // The base installer also uses this helper on Windows, where the POSIX flags are unavailable.
  // Verify the open descriptor in either case; telemetry itself requires both flags.
  const { O_RDONLY, O_NONBLOCK, O_NOFOLLOW } = fs.constants;
  const fd = fs.openSync(file, O_RDONLY | (O_NONBLOCK || 0) | (O_NOFOLLOW || 0));
  let bytes;
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.dev !== observed.dev || stat.ino !== observed.ino) throw new Error('Unsafe native settings descriptor');
    if (stat.size > MAX_SETTINGS_BYTES) throw new Error(`Native settings exceed ${MAX_SETTINGS_BYTES} bytes`);
    if (stat.size !== observed.size) throw new Error('Native settings changed before reading');
    const size = Number(stat.size);
    const buffer = Buffer.alloc(size + 1);
    if (fs.readSync(fd, buffer, 0, buffer.length, 0) !== size) throw new Error('Native settings changed while reading');
    bytes = buffer.subarray(0, size);
  } finally { fs.closeSync(fd); }
  const value = parse(bytes);
  if (!value || typeof value !== 'object' || Array.isArray(value) || JSON.isRawJSON(value)) throw new Error('Native settings must be an object');
  return value;
}

function settingsBytes(file, value) {
  const bytes = Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
  if (bytes.length > MAX_SETTINGS_BYTES) {
    const error = new Error(`${file}: planned native settings exceed ${MAX_SETTINGS_BYTES} bytes (${bytes.length} UTF-8 bytes)`);
    error.code = 'NATIVE_SETTINGS_SIZE';
    throw error;
  }
  return bytes;
}

// Only actual writes are constrained by pretty-printed size, not unchanged on-disk inputs.
function settingsChanged(file, current, next) {
  if (JSON.stringify(current) === JSON.stringify(next)) return false;
  settingsBytes(file, next);
  return true;
}

function readProjectedSettings(projected, file, missingValue, parse) {
  return projected?.has(file) ? projected.get(file) : readSettings(file, missingValue, parse);
}

function atomicJSON(file, value, { newMode } = {}) {
  const bytes = settingsBytes(file, value);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let mode = null;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Unsafe native settings path');
    mode = stat.mode & 0o777;
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  // A new file gets what the umask allows; an existing file keeps its mode, which creation alone would cut by the umask.
  const exactMode = mode ?? newMode;
  fs.writeFileSync(temp, bytes, { mode: exactMode ?? 0o644, flag: 'wx' });
  if (exactMode !== undefined) fs.chmodSync(temp, exactMode);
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
    const entries = group.hooks ?? [];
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

module.exports = { readSettings, readProjectedSettings, settingsChanged, atomicJSON, mergeOwnedEntries, mergeOwnedHookGroups };
