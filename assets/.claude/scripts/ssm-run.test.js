#!/usr/bin/env node
// Offline tests for ssm-run.js. Vendored by Marshal's sync.js; run directly (CI runs it
// through run-tests.js):
//   node .claude/scripts/ssm-run.test.js
//
// Everything up to the first AWS call: arguments, the --wait bound, alias resolution (by tag or from
// the gitignored local file), and the refusals that keep the prod gate meaningful. AGENT_TOOLING_AWS_CLI
// points at a binary that does not exist, so a case that gets as far as AWS stops there with "AWS CLI
// not found": that is how the suite proves a call was well-formed without ever reaching AWS.

'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, 'ssm-run.js');
let pass = 0;
let total = 0;
const check = (cond, msg) => {
  total++;
  assert.ok(cond, msg);
  pass++;
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ssm-run-'));
const repo = path.join(tmp, 'repo');
const bare = path.join(tmp, 'no-repo-json');
try {
  fs.mkdirSync(path.join(repo, '.agent-tooling'), { recursive: true });
  fs.mkdirSync(bare);
  spawnSync('git', ['init', '-q', repo]);
  spawnSync('git', ['init', '-q', bare]);
  fs.writeFileSync(
    path.join(repo, '.agent-tooling', 'repo.json'),
    JSON.stringify({
      schemaVersion: 1,
      branches: { production: 'main', integration: null },
      ci: { requiredChecks: ['ci'] },
      ec2: {
        region: 'eu-west-1',
        localTargetsFile: '.agent-tooling/ec2-targets.local.json',
        targets: {
          staging: { tier: 'staging', name: 'qa-staging', filters: ['Name=tag:Name,Values=qa-none'] },
          prod: { tier: 'prod', local: true },
        },
      },
    }),
  );
  const localFile = path.join(repo, '.agent-tooling', 'ec2-targets.local.json');

  const env = { ...process.env, AGENT_TOOLING_AWS_CLI: path.join(tmp, 'no-such-aws-cli') };
  const run = (args, cwd = repo) => {
    const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd, env, encoding: 'utf8', timeout: 30000 });
    return { status: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
  };
  const refused = (args, says, label, cwd) => {
    const r = run(args, cwd);
    check(r.status === 1 && r.out.includes(says), `${label}: expected exit 1 mentioning ${JSON.stringify(says)}, got ${r.status}: ${r.out.slice(0, 200)}`);
  };
  const AT_AWS = 'AWS CLI not found';

  refused([], 'Usage:', 'no arguments');
  refused(['staging'], 'Usage:', 'a target with no command');
  refused(['i-0123456789abcdef0', 'uptime'], 'Raw instance ids are refused', 'a raw instance id never dodges the prod gate');
  refused(['nope', 'uptime'], 'Unknown target', 'an unknown alias');
  refused(['constructor', 'uptime'], 'Unknown target', 'an inherited key is not a target');
  refused(['staging', '--wait', '5', 'uptime'], '--wait takes whole seconds', '--wait below the floor');
  refused(['staging', '--wait', '401', 'uptime'], '--wait takes whole seconds', '--wait above an agent call');
  refused(['staging', '--wait', 'abc', 'uptime'], '--wait takes whole seconds', '--wait that is not a number');
  refused(['staging', 'uptime'], "Cannot read this repo's EC2 targets", 'no repo.json', bare);

  // By tag: resolution goes to AWS (here, the stand-in that does not exist), with or without --wait.
  refused(['staging', 'uptime'], AT_AWS, 'a tag target reaches AWS to resolve');
  refused(['staging', '--wait', '300', 'uptime'], AT_AWS, '...and with --wait inside the bound');

  // --read: the guards let it through unasked on any target, production included, because the script
  // refuses everything but its fixed read-only checks. An accepted check reaches AWS; a refused one
  // says so and never does, even outside a repo (the allowlist comes before the repo config).
  const refusedRead = (args, label, cwd, says = '--read') => {
    const r = run(args, cwd);
    check(r.status === 1 && r.out.includes(says) && /nothing was sent/i.test(r.out) && !r.out.includes(AT_AWS), `--read refuses ${label}, sending nothing (${r.status}: ${r.out.slice(0, 200)})`);
  };
  for (const ok of [
    'docker ps',
    'docker ps -a',
    'docker ps --all --no-trunc',
    'docker logs web-1',
    'docker logs --tail 200 --since 10m -t web-1',
    'docker logs --since 1h30m --timestamps acme-worker-1',
    'docker logs --since 2026-11-11 crimson_wombat',
    'docker logs --since 2026-11-11T09:30:00+01:00 --tail 50 web',
    'docker stats --no-stream',
    'docker compose -f /opt/acme-app/docker-compose.yml ps',
    'docker compose -f /opt/app/docker-compose.yml -f /opt/app/deploy/docker-compose.prod.yaml ps -a',
    'uptime',
    'df -h',
    'free -m',
    'free -h',
    '  docker   ps   -a  ',
  ]) {
    refused(['--read', 'staging', ok], AT_AWS, `--read accepts ${JSON.stringify(ok)}`);
  }
  refused(['--read', 'staging', '--wait', '60', 'uptime'], AT_AWS, '--read takes --wait after the target');
  refused(['--read', 'staging', '--wait', '5', 'uptime'], '--wait takes whole seconds', '...within the same bound');
  // Shell syntax of any kind, wherever it sits, named in the refusal: nothing can chain, redirect,
  // substitute or glob.
  for (const c of [';', '&', '|', '<', '>', '`', '$', '(', ')', '{', '}', '\\', "'", '"', '*', '?', '~', '!', '#', '\n', '\r', '\t', '[', ']', '=', ',', '%', ' ']) {
    refusedRead(['--read', 'staging', `docker ps ${c} reboot`], `${JSON.stringify(c)} in the check`, undefined, `--read refuses ${JSON.stringify(c)}`);
  }
  refusedRead(['--read', 'staging', 'docker logs we$b'], 'a $ inside a container name', undefined, '--read refuses "$"');
  refusedRead(['--read', 'staging', 'docker logs web*'], 'a glob inside a container name', undefined, '--read refuses "*"');
  // Programs that are not on the list, docker's own changes, and extra or odd arguments to a listed one.
  for (const no of [
    'reboot', 'cat /etc/hostname', 'ls', 'systemctl status app', 'journalctl -u app', 'bash', 'sudo docker ps', 'docker',
    'docker exec web ls', 'docker exec -it web sh', 'docker run alpine', 'docker rm web', 'docker restart web', 'docker stop web', 'docker kill web',
    'docker start web', 'docker pull alpine', 'docker system prune', 'docker image prune', 'docker inspect web', 'docker compose -f /opt/a/docker-compose.yml exec web ls',
    'docker compose -f /opt/a/docker-compose.yml restart', 'docker compose -f /opt/a/docker-compose.yml up', 'docker compose -f /opt/a/docker-compose.yml down', 'docker compose -f /opt/a/docker-compose.yml logs',
    'docker ps -q', 'docker ps a', 'docker ps --size', 'docker ps docker ps', 'uptime -s', 'df -h /', 'df', 'free', 'free -m -h', 'free -g',
    'docker stats', 'docker stats --no-stream web', 'docker logs', 'docker logs -f web', 'docker logs --follow web', 'docker logs --tail all web',
    'docker logs --since yesterday web', 'docker logs web extra', 'docker logs -web', 'docker logs .web', 'docker logs --details web',
    'docker compose ps --format json', 'docker compose -f docker-compose.yml ps', 'docker compose -f /opt/../etc/x.yml ps', 'docker compose -f /opt/.hidden/x.yml ps', 'docker compose -f /opt/a/notes.txt ps',
    'docker logs ' + 'a'.repeat(129), '   ',
  ]) {
    refusedRead(['--read', 'staging', no], JSON.stringify(no));
  }
  // The check is one argument: words left loose after it are refused, not dropped.
  refusedRead(['--read', 'staging', 'docker', 'ps'], 'a check split into several arguments');
  refusedRead(['--read', 'staging', 'uptime', 'reboot'], 'an argument after the check');
  refusedRead(['--read', 'staging', 'docker restart web'], 'a write outside any repo', bare);
  refused(['--read'], 'Usage:', '--read alone');
  refused(['--read', 'staging'], 'Usage:', '--read with a target and no check');
  refused(['--read', 'nope', 'uptime'], 'Unknown target', '--read still needs a registered target');

  // From the gitignored local file.
  refused(['prod', 'uptime'], 'missing or unreadable', 'a local target with no local file says how to create it');
  fs.writeFileSync(localFile, JSON.stringify({ targets: { prod: { id: 'i-xxxxxxxxxxxxxxxxx' } } }));
  refused(['prod', 'uptime'], 'invalid instance id', 'a placeholder id is refused before AWS');
  fs.writeFileSync(localFile, JSON.stringify({ targets: {} }));
  refused(['prod', 'uptime'], 'has no "targets.prod.id"', 'a local file without the alias');
  fs.writeFileSync(localFile, JSON.stringify({ targets: { prod: { id: 'i-0123456789abcdef0' } } }));
  refused(['prod', 'uptime'], AT_AWS, 'a real-looking local id reaches AWS to send the command');

  // The remote command always ends inside the poller's deadline: SSM's delivery window plus the
  // command's own executionTimeout, read from what is actually sent (both were --wait once, so a
  // slow delivery could run it past the deadline). A stand-in `aws` (node, running a script named
  // `ssm` in the repo) records each call and answers it.
  fs.writeFileSync(
    path.join(repo, 'ssm'),
    [
      "const fs = require('fs');",
      'const [sub, ...args] = process.argv.slice(2);',
      "fs.writeFileSync('aws-' + sub + '.json', JSON.stringify(args));",
      "if (sub === 'send-command') process.stdout.write('cmd-1\\n');",
      "else process.stdout.write(JSON.stringify({ Status: 'Success', ResponseCode: 0, StandardOutputContent: 'ok' }));",
    ].join('\n'),
  );
  // The whole run fits the call too: a tagged target's lookup (up to 60 s) and the dispatch (up to
  // 60 s) come before the poll.
  for (const wait of ['30', '400']) {
    const r = spawnSync(process.execPath, [SCRIPT, 'prod', '--wait', wait, 'uptime'], { cwd: repo, env: { ...process.env, AGENT_TOOLING_AWS_CLI: process.execPath }, encoding: 'utf8', timeout: 30000 });
    let sent = [];
    try {
      sent = JSON.parse(fs.readFileSync(path.join(repo, 'aws-send-command.json'), 'utf8'));
    } catch {}
    const delivery = Number(sent[sent.indexOf('--timeout-seconds') + 1]);
    let exec = NaN;
    try {
      exec = Number(JSON.parse(sent[sent.indexOf('--parameters') + 1]).executionTimeout[0]);
    } catch {}
    const poll = Number((/waiting up to (\d+) s/.exec(r.stderr || '') || [])[1]);
    check(
      r.status === 0 && exec === Number(wait) && delivery === 30 && delivery + exec < poll && 60 + 60 + poll <= 600,
      `--wait ${wait}: delivery (${delivery} s) plus execution (${exec} s) end before the poller gives up (${poll} s), and a 60 s lookup, a 60 s dispatch and the poll fit an agent's 600 s call (exit ${r.status}: ${(r.stderr || '').slice(0, 200)})`,
    );
  }
  // --read sends exactly the check it accepted, as its words joined by single spaces, on a prod target too.
  {
    const r = spawnSync(process.execPath, [SCRIPT, '--read', 'prod', '  docker   logs  --tail 5 web '], { cwd: repo, env: { ...process.env, AGENT_TOOLING_AWS_CLI: process.execPath }, encoding: 'utf8', timeout: 30000 });
    let sent = null;
    try {
      const args = JSON.parse(fs.readFileSync(path.join(repo, 'aws-send-command.json'), 'utf8'));
      sent = JSON.parse(args[args.indexOf('--parameters') + 1]).commands;
    } catch {}
    check(r.status === 0 && JSON.stringify(sent) === JSON.stringify(['docker logs --tail 5 web']), `--read sends the accepted check and nothing else (exit ${r.status}, sent ${JSON.stringify(sent)})`);
  }

  // A cloud session has no key of its own: the scoped key the cloud environments once carried
  // (SSM_RUN_AWS_*) is never handed to the CLI any more, so the credentials stay exactly as they were.
  fs.writeFileSync(
    path.join(repo, 'ssm'),
    [
      "const fs = require('fs');",
      'const [sub] = process.argv.slice(2);',
      "const keys = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_PROFILE'];",
      "fs.writeFileSync('aws-env-' + sub + '.json', JSON.stringify(Object.fromEntries(keys.map((k) => [k, process.env[k] || null]))));",
      "if (sub === 'send-command') process.stdout.write('cmd-1\\n');",
      "else process.stdout.write(JSON.stringify({ Status: 'Success', ResponseCode: 0, StandardOutputContent: 'ok' }));",
    ].join('\n'),
  );
  const awsEnv = (extra) => {
    const e = { ...process.env, AGENT_TOOLING_AWS_CLI: process.execPath, AWS_PROFILE: 'laptop-sso', AWS_SESSION_TOKEN: 'old-token', AWS_ACCESS_KEY_ID: 'unknown-key', AWS_SECRET_ACCESS_KEY: 'laptop-secret', ...extra };
    for (const k of ['SSM_RUN_AWS_ACCESS_KEY_ID', 'SSM_RUN_AWS_SECRET_ACCESS_KEY', 'CLAUDE_CODE_REMOTE']) if (!(k in extra)) delete e[k];
    const r = spawnSync(process.execPath, [SCRIPT, 'prod', 'uptime'], { cwd: repo, env: e, encoding: 'utf8', timeout: 30000 });
    const seen = (sub) => JSON.parse(fs.readFileSync(path.join(repo, `aws-env-${sub}.json`), 'utf8'));
    return { status: r.status, send: seen('send-command'), poll: seen('get-command-invocation') };
  };
  let seen = awsEnv({ SSM_RUN_AWS_ACCESS_KEY_ID: 'AKIA-SCOPED', SSM_RUN_AWS_SECRET_ACCESS_KEY: 'scoped-secret', CLAUDE_CODE_REMOTE: 'true' });
  check(seen.status === 0 && seen.send.AWS_ACCESS_KEY_ID === 'unknown-key' && seen.send.AWS_SECRET_ACCESS_KEY === 'laptop-secret' && seen.send.AWS_PROFILE === 'laptop-sso' && seen.poll.AWS_ACCESS_KEY_ID === 'unknown-key', `the scoped key variables are ignored: the CLI gets the credentials it had (${JSON.stringify(seen.send)})`);
  seen = awsEnv({});
  check(seen.send.AWS_PROFILE === 'laptop-sso' && seen.send.AWS_SESSION_TOKEN === 'old-token', "a laptop's SSO profile is left alone");
  const lost = spawnSync(process.execPath, [SCRIPT, 'staging', 'uptime'], { cwd: repo, env: { ...env, CLAUDE_CODE_REMOTE: 'true' }, encoding: 'utf8', timeout: 30000 });
  check(lost.status === 1 && /never reaches the servers/.test(lost.stderr) && !/aws sso login|scoped key/.test(lost.stderr), `cloud: the error says a cloud session never reaches the servers, not to log in (${(lost.stderr || '').slice(0, 300)})`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`ssm-run: ${pass}/${total} cases passed`);
