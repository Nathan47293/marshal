#!/usr/bin/env node
// The cloud environment's setup script (lib/cloud.js, rendered to .agent-tooling/cloud-setup.sh): what
// each fixture renders, that bash parses it, and, where a POSIX bash is at hand, a run in a sandbox: it
// finds the repo's clone, fetches the integration branch, skips what it has, and exits 0 even with
// nothing to find (a setup script that fails stops every session). No network is used: origin is stood
// in for. It installs no AWS CLI and clones no state repo: a cloud session is only a helper the laptop
// starts, which never reaches the servers and keeps no state.

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { ROOT, counter, tmpdir, git } = require('./helpers.js');
const render = require('../lib/render.js');
const cloud = require('../lib/cloud.js');

const t = counter('cloud-setup');
const ctx = render.toolContext(ROOT);
const of = (fixture) => render.plan(ctx, path.join(ROOT, 'test', 'fixtures', fixture)).generated.find((g) => g.path === cloud.OUT);

const two = of('two-tier');
const single = of('single-flow');
t.check(two && single, 'every fixture with Claude Code renders the setup script');
t.check(/^#!\/bin\/bash\n/.test(two.content) && /\nwait\nexit 0\n$/.test(two.content), 'a bash script that always ends with exit 0');
t.check(two.content.includes("INTEGRATION='Dev'") && single.content.includes("INTEGRATION=''"), 'the integration branch comes from repo.json');
t.check(!/AWS_SECRET|SSM_RUN_AWS|TOKEN=/.test(two.content), 'no secret, and no secret name to fill in, in the script (the environment carries them)');
t.check(!/install_aws|awscli|clone_state|agent-state/.test(two.content), 'no AWS CLI and no state repo clone: a cloud helper reaches no server and keeps no state');
t.check(/timeout 270 npm ci/.test(two.content) && /deadline=\$\(\(SECONDS \+ 270\)\)/.test(two.content) && /timeout "\$left" pipenv install/.test(two.content) && !/timeout 270 pipenv/.test(two.content) && /\$\(UV_PYTHON_DOWNLOADS=never uv python find /.test(two.content) && /install_node "\$REPO" &/.test(two.content) && /install_python "\$REPO" &/.test(two.content), 'the heavy installs are bounded and run side by side, every Pipfile within one Python deadline (about five minutes in all)');
t.check(!/\/tmp\/cloud-setup/.test(two.content) && (two.content.match(/logs=\$\(mktemp -d\) \|\| return 0/g) || []).length === 2 && />"\$logs\/npm\.log"/.test(two.content) && />"\$logs\/pipenv-\$n\.log"/.test(two.content), 'the install logs go in a private mktemp -d folder, never a fixed /tmp path (the script runs as root)');
t.check(cloud.renderCloudSetup({ name: "O'Brien app", branches: { production: 'main' } }).content.includes("NAME='O'\\''Brien app'"), 'a quote in the name stays inside its bash string');

// A bash to run it with: POSIX bash on Linux and macOS; on Windows only Git Bash (C:\Windows\System32\
// bash.exe is WSL, which sees other paths).
function findBash() {
  if (process.platform !== 'win32') return spawnSync('bash', ['--version']).status === 0 ? 'bash' : null;
  const gitBash = ['C:/Program Files/Git/bin/bash.exe', 'C:/Program Files (x86)/Git/bin/bash.exe'].find((p) => fs.existsSync(p));
  return gitBash || null;
}
const bash = findBash();
if (!bash) console.log('cloud-setup: no POSIX bash here, so the script was parsed and run nowhere (CI runs it)');
else {
  const dir = tmpdir('cloud-setup');
  try {
    const script = path.join(dir, 'cloud-setup.sh');
    fs.writeFileSync(script, two.content);
    t.check(spawnSync(bash, ['-n', script]).status === 0, 'bash parses it');
    // The Python setup shares one deadline across Pipfiles: run install_python with stand-ins where
    // each `uv python install` uses up 200 s of it (SECONDS moves on), and record what each timeout got.
    const lines = two.content.split('\n');
    const from = lines.indexOf('install_python() {');
    const py = path.join(dir, 'py');
    for (const d of ['a', 'b']) {
      fs.mkdirSync(path.join(py, d), { recursive: true });
      fs.writeFileSync(path.join(py, d, 'Pipfile'), '[requires]\npython_version = "3.11"\n');
    }
    const calls = path.join(dir, 'timeouts.txt');
    const tmp = path.join(dir, 'tmp');
    fs.mkdirSync(tmp);
    const harness = [
      'set -u',
      `export TMPDIR=${JSON.stringify(tmp.replace(/\\/g, '/'))}`,
      'log() { echo "LOG $*"; }',
      'git() { printf "a/Pipfile\\nb/Pipfile\\n"; }',
      `timeout() { echo "$1 $2" >> ${JSON.stringify(calls.replace(/\\/g, '/'))}; shift; "$@"; }`,
      'uv() { if [ "$1 $2" = "python install" ]; then SECONDS=$((SECONDS + 200)); else echo /usr/bin/python3.11; fi; }',
      'pipenv() { return 0; }',
      ...lines.slice(from, lines.indexOf('}', from) + 1),
      `install_python ${JSON.stringify(py.replace(/\\/g, '/'))}`,
    ].join('\n');
    const pyOut = spawnSync(bash, ['-c', harness], { encoding: 'utf8' });
    const got = (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8') : '').trim().split('\n').map((l) => l.split(' '));
    const secs = got.map(([s]) => Number(s));
    t.check(pyOut.status === 0 && got.length === 3 && got[0][1] === 'uv' && secs[0] === 120 && got[1][1] === 'pipenv' && secs[1] >= 65 && secs[1] <= 70 && got[2][1] === 'uv' && secs[2] <= 70, `each step gets only the seconds left of one deadline (${JSON.stringify(got)})`);
    const logDirs = fs.readdirSync(tmp);
    t.check(logDirs.length === 1 && fs.existsSync(path.join(tmp, logDirs[0], 'pipenv-1.log')), `...and its pipenv log is written inside a folder mktemp made, not at a fixed path (${JSON.stringify(logDirs)})`);
    t.check(/Python environment ready in .*\/a\b/.test(pyOut.stdout) && /Python environment skipped in .*\/b: the setup's time is spent/.test(pyOut.stdout) && !/ready in .*\/b\b/.test(pyOut.stdout), `...and a Pipfile reached once it is spent is skipped, with a log line (${pyOut.stdout}${pyOut.stderr})`);
    // Two Pipfiles that both install and fail: each keeps its own log, so neither failure names the other's.
    const tmp2 = path.join(dir, 'tmp2');
    fs.mkdirSync(tmp2);
    const both = spawnSync(bash, ['-c', harness
      .replace(JSON.stringify(tmp.replace(/\\/g, '/')), JSON.stringify(tmp2.replace(/\\/g, '/')))
      .replace('SECONDS=$((SECONDS + 200))', ':')
      .replace('pipenv() { return 0; }', 'pipenv() { echo "pipenv in $PWD"; return 1; }')], { encoding: 'utf8' });
    const twoDirs = fs.readdirSync(tmp2);
    const logText = (n) => { const p = path.join(tmp2, twoDirs[0] || '', `pipenv-${n}.log`); return fs.existsSync(p) ? fs.readFileSync(p, 'utf8').trim() : ''; };
    t.check(twoDirs.length === 1 && /\/a$/.test(logText(1)) && /\/b$/.test(logText(2)) && /did not finish in .*\/a \(log: .*pipenv-1\.log\)/.test(both.stdout) && /did not finish in .*\/b \(log: .*pipenv-2\.log\)/.test(both.stdout), `...and two Pipfiles that both run keep one log each, which each failure names (${both.stdout}${both.stderr})`);
    // A clone of the repo, its origin a local bare repository with the integration branch.
    const origin = path.join(dir, 'origin.git');
    git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
    const repo = path.join(dir, 'work', 'example');
    fs.mkdirSync(path.join(repo, '.agent-tooling'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'test', 'fixtures', 'two-tier', '.agent-tooling', 'repo.json'), path.join(repo, '.agent-tooling', 'repo.json'));
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'root');
    git(repo, 'remote', 'add', 'origin', origin);
    git(repo, 'push', '-q', 'origin', 'main', 'main:Dev');
    const home = path.join(dir, 'home');
    fs.mkdirSync(home, { recursive: true });
    // TMPDIR inside the test's folder: the script's mktemp folders are removed with it, not left in the machine's.
    const env = { ...process.env, HOME: home, TMPDIR: tmp.replace(/\\/g, '/'), GIT_TERMINAL_PROMPT: '0' };
    let r = spawnSync(bash, [script], { cwd: repo, env, encoding: 'utf8', timeout: 120000 });
    const out = `${r.stdout}${r.stderr}`;
    t.check(r.status === 0, `it exits 0 (${out.slice(-400)})`);
    t.check(/repo found at/.test(out) && /fetched Dev/.test(out) && !/AWS CLI|state repo/.test(out), `it finds the clone and fetches the integration branch, and touches neither an AWS CLI nor a state repo (${out})`);
    t.check(git(repo, 'rev-parse', '--verify', 'refs/remotes/origin/Dev') !== '', '...and origin/Dev is there for the session start');
    const empty = path.join(dir, 'empty');
    fs.mkdirSync(empty);
    r = spawnSync(bash, [script], { cwd: empty, env, encoding: 'utf8', timeout: 120000 });
    t.check(r.status === 0 && /repo not found here/.test(`${r.stdout}${r.stderr}`), `with no clone to find it still exits 0 and says so (${r.stdout}${r.stderr})`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
t.done();
