#!/usr/bin/env node
// Launches an npx-packaged MCP server over stdio, the same way on every OS. Vendored by
// Marshal's sync.js; the generated MCP configs call it as
//   node .claude/scripts/run-npx.js -y <package>@<version>
// Why: on Windows `npx` is npx.cmd, which cannot be spawned without a shell, so Claude Code fails
// to start such a server there; every tool can spawn `node`, and node can run npx correctly.

'use strict';

const { spawn } = require('node:child_process');

const args = process.argv.slice(2);
if (!args.length) {
  console.error('Usage: node .claude/scripts/run-npx.js [-y] <package>[@version] [args...]');
  process.exit(2);
}
const win = process.platform === 'win32';
// shell is required for a .cmd on Windows (Node refuses otherwise); the arguments come from the
// generated config, never from a model, so there is nothing to inject.
const child = spawn('npx', args, { stdio: 'inherit', shell: win, windowsHide: true });
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
child.on('error', (e) => {
  console.error(`run-npx: could not start npx (${e.message}). Is Node's npm on PATH?`);
  process.exit(1);
});
child.on('exit', (code, signal) => process.exit(code === null ? (signal ? 1 : 0) : code));
