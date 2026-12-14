'use strict';
// Shared helpers for the shared repo's own tests.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const SYNC = path.join(ROOT, 'sync.js');

function counter(name) {
  let pass = 0;
  let total = 0;
  return {
    check(cond, msg) {
      total++;
      assert.ok(cond, msg);
      pass++;
    },
    done() {
      console.log(`${name}: ${pass}/${total} cases passed`);
    },
  };
}

function tmpdir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
}

function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

// A throwaway git repo holding a copy of a fixture's .agent-tooling/repo.json.
function fixtureRepo(fixture, prefix = 'at') {
  const dir = tmpdir(prefix);
  fs.cpSync(path.join(ROOT, 'test', 'fixtures', fixture), dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'root');
  return dir;
}

function node(args, opts = {}) {
  const r = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 300000, ...opts });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

module.exports = { ROOT, SYNC, counter, tmpdir, git, fixtureRepo, node };
