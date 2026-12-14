#!/usr/bin/env node
'use strict';

// Antigravity (agy) PreToolUse hook for the branch guard (guard.cjs).
// Configured in .agents/hooks.json under "agent-brain-branch-guard" (matcher: "run_command").
// Workspace PreToolUse hooks in Antigravity fail open on non-zero exit or malformed JSON, so
// every refusal — including unreadable input or an internal check failure — emits a valid
// protojson deny response and exits 0.

const { checkCommand } = require('./guard.cjs');

function respond(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
  process.exit(0);
}

function deny(reason) {
  respond({ decision: 'deny', reason });
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { input += chunk; });
process.stdin.on('end', () => {
  let command;
  try {
    const event = JSON.parse(input);
    const args = event && event.toolCall && event.toolCall.args;
    if (args && typeof args === 'object') {
      command = args.CommandLine !== undefined ? args.CommandLine
        : (args.commandLine !== undefined ? args.commandLine : args.command);
    }
  } catch (error) {
    deny(`Blocked by the branch guard (FAC-47): it could not read this tool call (${error.message}).`);
  }
  if (typeof command !== 'string') respond({});
  let refusal;
  try { refusal = checkCommand(command); } catch (error) {
    deny(`Blocked by the branch guard (FAC-47): it failed while checking this command (${error.message}).`);
  }
  if (refusal) deny(refusal);
  respond({});
});
