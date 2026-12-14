#!/usr/bin/env node
'use strict';

// Harness-agnostic PATH shim entrypoint for the branch guard (FAC-49).
// Placed behind `runtime/guard/bin/git` and `runtime/guard/bin/gh` (installed at `.agent-brain/guard/bin/`).
// Prepending `.agent-brain/guard/bin` to PATH protects any harness (Codex, Gemini CLI, Hermes, Cursor,
// OpenCode, Antigravity, shell scripts, inline interpreters) using the exact same rules as guard.cjs.
//
// Safe invocations resolve and exec the real binary by absolute path. Note: Git prepends its own
// `git --exec-path` (which contains a `git` binary) ahead of PATH for child processes such as
// pre-configured shell aliases or filters, so this shim guards direct `git`/`gh` invocations from
// harnesses, shell scripts, and inline interpreters rather than pre-configured `.git/config` aliases.
// Verified cleanup scripts (merge-pr.js, agent-env.js, artifact-sync.js) strip `.../guard/bin` from
// their own child PATH.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { checkArgv } = require('./guard.cjs');

const SHIM_DIR = path.join(__dirname, 'bin');
const SHIM_MARKER = '# agent-brain-guard-shim';

function realOrNull(target) {
  try { return fs.realpathSync(target); } catch { return null; }
}

function isExecutableFile(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return false;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch { return false; }
}

// Identifies any installation (or symlink) of the brain's PATH shim, across worktrees and clones.
function isGuardShim(file) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(256);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      return buf.subarray(0, n).toString('utf8').includes(SHIM_MARKER);
    } finally { fs.closeSync(fd); }
  } catch { return false; }
}

function findRealBinary(program, pathEnv = process.env.PATH || '', shimDir = SHIM_DIR) {
  const shimDirReal = realOrNull(shimDir);
  const shimBinReal = realOrNull(path.join(shimDir, program));
  for (const rawDir of String(pathEnv || '').split(path.delimiter)) {
    if (!rawDir) continue;
    const dir = path.resolve(rawDir);
    const dirReal = realOrNull(dir);
    if (shimDirReal && dirReal === shimDirReal) continue;
    const candidate = path.join(dir, program);
    if (!isExecutableFile(candidate)) continue;
    const candReal = realOrNull(candidate);
    if (shimBinReal && candReal === shimBinReal) continue;
    if (isGuardShim(candidate)) continue;
    return candidate;
  }
  return null;
}

function main(argv) {
  const [program, ...args] = argv;
  if (program !== 'git' && program !== 'gh') {
    process.stderr.write(`exec-guard: unsupported program ${JSON.stringify(program)}\n`);
    return 2;
  }
  let refusal;
  try { refusal = checkArgv(program, args, process.env); } catch (error) {
    process.stderr.write(`Blocked by the branch guard (FAC-49): it failed while checking this command (${error.message}).\n`);
    return 126;
  }
  if (refusal) {
    process.stderr.write(`${refusal}\n`);
    return 126;
  }
  const real = findRealBinary(program, process.env.PATH, SHIM_DIR);
  if (!real) {
    process.stderr.write(`exec-guard: cannot find real ${program} on PATH\n`);
    return 127;
  }
  const res = spawnSync(real, args, { stdio: 'inherit', env: process.env });
  if (res.error) {
    process.stderr.write(`exec-guard: failed to run ${real}: ${res.error.message}\n`);
    return 126;
  }
  if (res.signal) {
    process.kill(process.pid, res.signal);
    return 128;
  }
  return res.status ?? 1;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = { SHIM_MARKER, isGuardShim, findRealBinary, main };
