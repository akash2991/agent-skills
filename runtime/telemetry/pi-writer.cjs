'use strict';

// Pi's recorder child. IPC carries one already-normalized event at a time so slow native ACL
// checks cannot hold the agent's callbacks or put unbounded data in the process channel.
const { fork } = require('node:child_process');

const MAX_PENDING = 64; // Includes the in-flight append.
const SHUTDOWN_MS = 750;

function writeJob({ event, now, store }, append = require('./core.cjs').append) {
  return append(event, { now, env: { AGENT_BRAIN_TELEMETRY_DIR: store } });
}

function createPiWriter({ launch = () => fork(__filename, [], {
  execArgv: [], env: {}, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
}), schedule = setImmediate, deadline = setTimeout, cancel = clearTimeout, capacity = MAX_PENDING, shutdownMs = SHUTDOWN_MS } = {}) {
  const queue = [];
  let child, busy = false, scheduled = false, closing;

  function reset(force) {
    const worker = child;
    child = undefined;
    busy = false;
    queue.length = 0;
    if (worker) {
      try { if (worker.connected) worker.disconnect(); } catch { /* Best effort; never wait for exit. */ }
      try { if (force) worker.kill('SIGKILL'); } catch { /* The worker may already have exited. */ }
    }
    if (closing) {
      const { timer, resolve } = closing;
      closing = undefined;
      cancel(timer);
      resolve();
    }
  }

  function pump() {
    scheduled = false;
    if (busy) return;
    if (!queue.length) { if (closing) reset(false); return; }
    try {
      if (!child) {
        const worker = launch();
        child = worker;
        worker.on('message', message => {
          if (worker !== child || !busy || message !== 'done') return;
          busy = false;
          kick();
        });
        for (const event of ['error', 'exit', 'disconnect']) worker.on(event, () => {
          if (worker === child) reset(event !== 'exit');
        });
        worker.unref();
        worker.channel?.unref();
      }
      const worker = child;
      busy = true;
      worker.send(queue.shift(), error => { if (error && worker === child) reset(true); });
    } catch { reset(true); }
  }

  function kick() {
    if (!scheduled) { scheduled = true; schedule(pump); }
  }

  return {
    enqueue(job) {
      if (closing || queue.length + Number(busy) >= capacity) return false;
      queue.push(job);
      kick();
      return true;
    },
    close() {
      if (closing) return closing.promise;
      if (!busy && !queue.length) { reset(false); return; }
      let resolve;
      const promise = new Promise(done => { resolve = done; });
      closing = { promise, resolve, timer: deadline(() => reset(true), shutdownMs) };
      kick();
      return promise;
    },
  };
}

if (require.main === module) {
  const { append } = require('./core.cjs');
  process.on('disconnect', () => process.exit(0));
  process.on('message', job => {
    // append rechecks the directory chain before open and actual shard before each write.
    try { writeJob(job, append); } finally { if (process.connected) process.send('done', () => {}); }
  });
}

module.exports = { createPiWriter, writeJob };
