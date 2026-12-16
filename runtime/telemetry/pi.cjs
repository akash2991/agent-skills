'use strict';

// Pi extension for factory telemetry. Pi has no command hooks, so its events are handed to the same recorder
// (core.cjs) in process. It registers no tool, command or status line, returns nothing from any handler,
// and leaves the agent's context and behaviour untouched.

const path = require('node:path');

module.exports = function factoryTelemetry(pi) {
  let core;
  try { core = require('./core.cjs'); } catch { return; }
  const { REGISTRY, record } = core;
  // Pi reports a tool's input when the call starts and its outcome when it ends; the input is held until then.
  const inputs = new Map();
  pi.on('tool_call', event => {
    try {
      if (typeof event?.toolCallId !== 'string') return undefined;
      if (inputs.size >= 256) inputs.delete(inputs.keys().next().value);
      inputs.set(event.toolCallId, event.input);
    } catch { /* telemetry never fails a Pi event */ }
    return undefined;
  });
  for (const native of Object.keys(REGISTRY.harnesses.pi.events)) {
    pi.on(native, (event, ctx) => {
      try {
        const input = native === 'tool_execution_end' ? inputs.get(event?.toolCallId) : undefined;
        if (native === 'tool_execution_end') inputs.delete(event?.toolCallId);
        // Pi can open a session in another checkout. Missing context must not fall back to the launch cwd.
        const cwd = ctx?.cwd;
        if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return undefined;
        let session;
        try { session = ctx?.sessionManager?.getSessionId?.(); } catch { session = undefined; }
        record('pi', {
          event: native,
          sessionId: typeof session === 'string' ? session.toLowerCase() : undefined,
          cwd,
          model: ctx?.model?.id,
          text: typeof event?.text === 'string' ? event.text : undefined,
          source: event?.source,
          toolName: event?.toolName,
          toolCallId: event?.toolCallId,
          input,
          isError: event?.isError,
          reason: event?.reason,
        });
      } catch { /* telemetry never fails a Pi event */ }
      return undefined;
    });
  }
};
