#!/usr/bin/env node
// Run a shell command on one of this repo's EC2 instances via AWS SSM (no SSH, no inbound port).
// Vendored by Marshal's sync.js; change it upstream. The targets are this repo's own, in
// .agent-tooling/repo.json under `ec2`.
//
// Usage (from the repo root):
//   node .claude/scripts/ssm-run.js <target> [--wait <seconds>] "<shell command>"
//   node .claude/scripts/ssm-run.js --read <target> [--wait <seconds>] "<read-only check>"
//
// The command is bounded on the box and here by --wait: 120 s by default, up to 400. An agent's shell
// call times out at 10 minutes, and the run also spends up to 60 s finding a tagged target's
// instance, 60 s dispatching, 30 s on delivery and 30 s reading the result, so 400 keeps all of it
// inside the call (by 580 s). It is stopped on the box at that limit, so nothing an agent starts
// outlives the call that started it.
//
// The target alias in argv[2] is ALSO the safety gate: the generated permissions auto-allow a
// non-production target and require a confirmation for a `prod`-tier one (under Cursor, the
// git-policy guard asks for it by a one-time code). So the alias stays the first argument and a
// raw instance id is refused: it would dodge the gate.
//
// `--read`, the one word allowed before the alias, runs unasked on any target, production included
// (the developer's yes, 2026-11-11: read-only checks on production are fine). What makes that safe
// is READ_FORMS below, enforced here before anything is sent: the guards trust this script to refuse
// every command that is not one of its fixed read-only checks.
//
// How an alias becomes an instance, in repo.json `ec2.targets.<alias>`:
//   { "tier": "prod" | "staging" | ..., "name": "...", "filters": ["Name=tag:Name,Values=..."] }
//       resolved by tag at call time, so a replaced (ASG) instance never leaves a stale id behind;
//   { "tier": ..., "local": true }
//       the id lives in the gitignored file named by `ec2.localTargetsFile`, for repos that keep
//       instance inventory out of git: { "region": "...", "targets": { "<alias>": { "id": "i-..." } } }
//   { "tier": ..., "instanceId": "i-..." }
//       a fixed id written in repo.json itself. It goes stale when the instance is replaced and puts
//       the id in git, so prefer either form above.
//
// Requirements (one-time): AWS CLI v2, `aws configure sso` then `aws sso login` for the account that
// owns the boxes, and the instance SSM-managed (SSM agent + AmazonSSMManagedInstanceCore). Verify
// with `aws sts get-caller-identity`. A Claude Code cloud session has no SSO and never reaches the
// boxes: it is only a helper the laptop starts, and the laptop runs every server step.

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const { loadRepoConfig } = require('../hooks/lib/repo-config.js');

function die(msg) {
  console.error(msg);
  process.exit(1);
}

// The checks `--read` runs, each as [how a refusal shows it, the exact words it takes]: programs and
// flags that only read, so no exec, run, restart, rm, follow (it would hang) or format string.
// ponytail: a fixed list, not a model of each program's options. Add a form only once it provably
// cannot change the box, with its arguments held to shapes as tight as these.
const CONTAINER = '[A-Za-z0-9][A-Za-z0-9_.-]{0,127}'; // docker's own rule for a container name (or an id)
const SINCE = String.raw`(?:\d{1,4}[smh])+|\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})?)?`; // 10m, 1h30m, an ISO date or time
const COMPOSE_FILE = String.raw`(?:/[A-Za-z0-9_-][A-Za-z0-9_.-]*)+\.ya?ml`; // absolute, with no . or .. segment
const READ_FORMS = [
  ['docker ps [-a|--all|--no-trunc]', String.raw`docker ps(?: (?:-a|--all|--no-trunc))*`],
  ['docker logs [--tail <n>] [--since <10m|ISO time>] [-t|--timestamps] <container>', String.raw`docker logs(?: (?:--tail \d{1,6}|--since (?:${SINCE})|-t|--timestamps))* ${CONTAINER}`],
  ['docker stats --no-stream', 'docker stats --no-stream'],
  ['docker compose [-f </absolute/file.yml>] ps [-a|--all]', String.raw`docker compose(?: -f ${COMPOSE_FILE})* ps(?: (?:-a|--all))*`],
  ['uptime', 'uptime'],
  ['df -h', 'df -h'],
  ['free -m|-h', 'free (?:-m|-h)'],
].map(([shown, words]) => [shown, new RegExp(`^${words}$`)]);
// Every character a read check may use. Anything else is shell syntax (; & | < > ` $ ( ) { } \ ' " *
// ? ~ ! # [ ] or a line break) or could be, and would let a second command or an expansion ride along.
const READ_CHAR = /[A-Za-z0-9 ._:+\/-]/;

// The check to send, its words joined by single spaces; anything else exits 1 with nothing sent. The
// command is split into words here, with no shell, and only an exact form passes.
function readCheck(args) {
  if (args.length !== 1) die('--read takes the check as one quoted argument after the target (and any --wait): node .claude/scripts/ssm-run.js --read <target> "docker ps". Nothing was sent.');
  const bad = [...args[0]].find((c) => !READ_CHAR.test(c));
  if (bad !== undefined) die(`--read refuses ${JSON.stringify(bad)}: a read check is one plain command with no shell syntax (no ; & | < > \` $ ( ) { } \\ ' " * ? ~ ! # [ ] or line break), so nothing else can ride along. Nothing was sent.`);
  const check = args[0].trim().split(/ +/).join(' ');
  if (!READ_FORMS.some(([, re]) => re.test(check))) {
    die(`--read runs only these read-only checks: ${READ_FORMS.map(([shown]) => shown).join('; ')}. "${check}" is not one of them, so nothing was sent. Anything else runs without --read (and asks on production).`);
  }
  return check;
}

const USAGE = 'Usage: node .claude/scripts/ssm-run.js [--read] <target> [--wait <seconds>] "<shell command>"';
const READ = process.argv[2] === '--read';
const alias = process.argv[READ ? 3 : 2];
let rest = process.argv.slice(READ ? 4 : 3);
let waitSeconds = 120;
if (rest[0] === '--wait') {
  waitSeconds = Number(rest[1]);
  rest = rest.slice(2);
  if (!Number.isInteger(waitSeconds) || waitSeconds < 30 || waitSeconds > 400) {
    die('--wait takes whole seconds from 30 to 400 (with the target lookup, dispatch, delivery and the result, the run must end inside an agent shell call\'s 10 minutes).');
  }
}
if (!alias || !rest[0]) die(USAGE);
// The trust boundary for --read: checked before the repo config is even read, let alone AWS reached.
const command = READ ? readCheck(rest) : rest[0];
// Tests point this at a binary that does not exist, so no test can ever reach AWS.
const AWS_CLI = process.env.AGENT_TOOLING_AWS_CLI || 'aws';
// The AWS CLI is Python: on Windows it prints with the console code page and dies on any non-ASCII
// character in a command's output ('charmap' codec), though the command itself ran. Force UTF-8.
const AWS_ENV = { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' };
// A Claude Code cloud session has no AWS SSO login and no key: it never reaches the boxes.
const CLOUD = process.env.CLAUDE_CODE_REMOTE === 'true';

const loaded = loadRepoConfig(process.cwd());
if (!loaded.ok) die(`Cannot read this repo's EC2 targets: ${loaded.error}.`);
const ec2 = loaded.config.ec2;
if (!ec2 || !ec2.targets || typeof ec2.targets !== 'object') die('This repo declares no EC2 targets (.agent-tooling/repo.json `ec2.targets`).');

// hasOwnProperty, so an inherited key ("constructor") cannot resolve to a prototype member.
const entry = Object.prototype.hasOwnProperty.call(ec2.targets, alias) ? ec2.targets[alias] : undefined;
if (!entry || typeof entry !== 'object') {
  die(`Unknown target "${alias}". Use a registered alias: ${Object.keys(ec2.targets).join(', ')}. Raw instance ids are refused (they would dodge the prod gate).`);
}

let region = entry.region || ec2.region;
let local = null;
if (entry.local) {
  const file = ec2.localTargetsFile ? path.join(loaded.root, ec2.localTargetsFile) : null;
  try {
    local = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    die(
      `Target "${alias}" keeps its instance id in ${ec2.localTargetsFile || '(no ec2.localTargetsFile set)'}, which is gitignored and missing or unreadable here. ` +
        'Create it as { "region": "...", "targets": { "' + alias + '": { "id": "i-..." } } } with the real id (ask a teammate who has it).',
    );
  }
  region = region || local.region;
}
if (!region) die(`No AWS region for target "${alias}" (set ec2.region in .agent-tooling/repo.json).`);

// What fixes the credentials: nothing in a cloud session (the laptop runs server steps), the SSO login on a laptop.
const SSO_HINT = CLOUD
  ? "A cloud session has no AWS SSO login and never reaches the servers: note this step in your status for the laptop session, which runs it."
  : `Run \`aws sso login\` (region ${region}; first time: \`aws configure sso\`), check with \`aws sts get-caller-identity\`, then retry.`;

function aws(args, timeout = 60000) {
  try {
    return execFileSync(AWS_CLI, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: AWS_ENV });
  } catch (e) {
    const err = String((e && e.stderr) || e.message || e);
    if (e && (e.code === 'ETIMEDOUT' || e.killed || e.signal === 'SIGTERM')) die('AWS CLI call timed out with no response. Check connectivity/VPN and retry.');
    if (/not recognized|ENOENT|command not found/i.test(err)) die(`AWS CLI not found. Install AWS CLI v2, then: ${SSO_HINT}`);
    if (/token has expired|sso session|credentials|Unable to locate credentials|ExpiredToken/i.test(err)) die(`AWS credentials missing or expired. ${SSO_HINT}`);
    die(`aws error: ${err.slice(0, 500)}`);
  }
}

// Resolve the alias to one live instance. Zero matches fail loudly rather than falling back to
// anything: no box is a better outcome than the wrong box.
function resolveInstanceId() {
  if (entry.local) {
    const t = local.targets && Object.prototype.hasOwnProperty.call(local.targets, alias) ? local.targets[alias] : null;
    if (!t || typeof t.id !== 'string') die(`${ec2.localTargetsFile} has no "targets.${alias}.id".`);
    return t.id;
  }
  if (typeof entry.instanceId === 'string') return entry.instanceId;
  if (!Array.isArray(entry.filters) || !entry.filters.length) die(`Target "${alias}" has neither filters nor a local id in .agent-tooling/repo.json.`);
  const raw = aws([
    'ec2', 'describe-instances', '--region', region,
    '--filters', ...entry.filters, 'Name=instance-state-name,Values=running',
    '--query', 'Reservations[].Instances[].{id:InstanceId,launched:LaunchTime}', '--output', 'json',
  ]);
  let rows;
  try {
    rows = JSON.parse(raw);
  } catch {
    die(`Could not parse describe-instances output while resolving "${alias}".`);
  }
  if (!Array.isArray(rows) || !rows.length) {
    die(
      `No running instance matches target "${alias}" (${entry.filters.join(' ')}). The box may be stopped, or replaced and no longer carrying those tags. Check with:\n` +
        `  aws ec2 describe-instances --region ${region} --filters ${entry.filters.join(' ')} --query 'Reservations[].Instances[].{id:InstanceId,state:State.Name,tags:Tags}'`,
    );
  }
  rows.sort((a, b) => String(b.launched).localeCompare(String(a.launched)));
  if (rows.length > 1) {
    console.error(
      `[ssm-run] WARNING: ${rows.length} running instances match "${alias}" (${rows.map((r) => r.id).join(', ')}). Using the newest, ${rows[0].id}. ` +
        'Group members can differ from one another, so a clean result here does not clear the whole environment.',
    );
  }
  return rows[0].id;
}

const instanceId = resolveInstanceId();
// Reject a missing or placeholder id ("i-xxxx…") before it reaches AWS.
if (typeof instanceId !== 'string' || !/^i-[0-9a-f]{8,}$/i.test(instanceId)) die(`Target "${alias}" resolved to an invalid instance id: ${JSON.stringify(instanceId)}.`);
const label = `${alias} (${entry.name || alias} ${instanceId})`;

// Bound the remote command: --timeout-seconds is how long SSM may take to deliver it (30 s, SSM's
// shortest window; an online instance picks a command up within seconds) and executionTimeout how
// long it may then run. The poller below waits for both, so the command cannot outlive it. (Both
// were --wait once, which let a slow delivery push the end past the poller's deadline.)
const DELIVERY_S = 30;
const REMOTE_EXEC_TIMEOUT_S = waitSeconds;
const commandId = aws([
  'ssm', 'send-command', '--region', region, '--instance-ids', instanceId,
  '--document-name', 'AWS-RunShellScript',
  '--parameters', JSON.stringify({ commands: [command], executionTimeout: [String(REMOTE_EXEC_TIMEOUT_S)] }),
  '--timeout-seconds', String(DELIVERY_S),
  '--query', 'Command.CommandId', '--output', 'text',
]).trim();

// One monotonic deadline for the whole polling phase (not per retry): delivery plus execution plus
// 30 s to see the terminal status.
const POLL_DEADLINE_MS = (DELIVERY_S + REMOTE_EXEC_TIMEOUT_S + 30) * 1000;
console.error(`[ssm-run] ${label}: dispatched command ${commandId}; waiting up to ${POLL_DEADLINE_MS / 1000} s for output...`);

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const DONE = new Set(['Success', 'Failed', 'Cancelled', 'TimedOut', 'Undeliverable', 'Terminated']);
const start = performance.now();
let inv;
let done = false;
while (performance.now() - start < POLL_DEADLINE_MS) {
  sleep(2000);
  const remaining = Math.floor(POLL_DEADLINE_MS - (performance.now() - start));
  if (remaining <= 0) break;
  let raw;
  try {
    raw = execFileSync(AWS_CLI, ['ssm', 'get-command-invocation', '--region', region, '--command-id', commandId, '--instance-id', instanceId, '--output', 'json'], {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      timeout: Math.min(30000, remaining),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: AWS_ENV,
    });
  } catch (e) {
    const err = String((e && e.stderr) || e.message || e);
    if (e && (e.code === 'ETIMEDOUT' || e.killed || e.signal === 'SIGTERM')) continue; // one slow poll
    if (/InvocationDoesNotExist/i.test(err)) continue; // not registered yet (eventual consistency)
    if (/token has expired|sso session|credentials|Unable to locate credentials|ExpiredToken/i.test(err)) die(`AWS credentials missing or expired. ${SSO_HINT}`);
    die(`aws error: ${err.slice(0, 500)}`);
  }
  try {
    inv = JSON.parse(raw);
  } catch {
    continue;
  }
  if (DONE.has(inv.Status)) {
    done = true;
    break;
  }
}
// "Reached a terminal status" and "the loop ended while still InProgress" are different results.
if (!done) {
  die(
    `Timed out after ~${Math.round(POLL_DEADLINE_MS / 1000)}s waiting for command ${commandId} (last status: ${inv ? inv.Status : 'unknown'}). ` +
      `Re-check with: aws ssm get-command-invocation --region ${region} --command-id ${commandId} --instance-id ${instanceId} --output json`,
  );
}
const out = (inv.StandardOutputContent || '').trimEnd();
const errOut = (inv.StandardErrorContent || '').trimEnd();
console.error(`[ssm-run] status: ${inv.Status} (exit ${inv.ResponseCode})`);
if (out) console.log(out);
if (errOut) {
  console.error('--- stderr ---');
  console.error(errOut);
}
// AWS returns at most ~24000 chars of stdout / ~8000 of stderr inline.
if ((inv.StandardOutputContent || '').length >= 24000 || (inv.StandardErrorContent || '').length >= 8000) {
  console.error('[ssm-run] note: output may be truncated by AWS inline limits (~24k stdout / ~8k stderr).');
}
process.exit(inv.Status === 'Success' ? 0 : 1);
