#!/usr/bin/env node
// Every test this repo has: the generator's own (golden outputs, end-to-end sync, mutations) and
// every asset suite, run exactly as a consumer repo runs them. `npm test` and CI call this.

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const runs = [
  ...fs.readdirSync(__dirname).filter((f) => f.endsWith('.test.js')).sort().map((f) => [path.join(__dirname, f)]),
  [path.join(root, 'assets', '.claude', 'hooks', 'run-tests.js')],
];
// Run inside a Claude Code cloud session, no suite inherits its cloud marker (see run-tests.js).
const SUITE_ENV = { ...process.env };
delete SUITE_ENV.CLAUDE_CODE_REMOTE;
delete SUITE_ENV.CLAUDE_CODE_REMOTE_SESSION_ID;
let failed = 0;
for (const [file] of runs) {
  const t0 = Date.now();
  // 50 minutes a file (CI runs the mutation suite in parts): the mutation suite reruns a guard's whole suite per case, and on Windows CI
  // runners that passed the old 10 once PR 3 grew it to 259 cases.
  const r = spawnSync(process.execPath, [file], { cwd: root, encoding: 'utf8', timeout: 3000000, env: SUITE_ENV });
  const ok = r.status === 0;
  if (!ok) failed++;
  const rel = path.relative(root, file).split(path.sep).join('/');
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${rel}  (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  const out = (r.stdout || '').trim();
  if (out) console.log(out.split('\n').map((l) => `      ${l}`).join('\n'));
  if (!ok && r.stderr) console.log(r.stderr.slice(-4000));
}
console.log(failed ? `\n${failed} of ${runs.length} test files FAILED` : `\nall ${runs.length} test files passed`);
process.exit(failed ? 1 : 0);
