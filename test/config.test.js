#!/usr/bin/env node
// repo.json `scripts`: each command up to its first flag or placeholder becomes an allow rule in every
// tool, so validation must hold that part to one fixed thing that runs (a repo file or a script name).
// Also the defaults a repo.json may leave out, and the unknown keys it refuses.
// A small suite of its own, so test/mutation.test.js can loosen a copy of lib/config.js (named by
// TOOLKIT_CONFIG_LIB) and watch it go red.

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { counter } = require('./helpers.js');

const { validate, withDefaults, scriptPrefix } = require(process.env.TOOLKIT_CONFIG_LIB || '../lib/config.js');

const t = counter('config');
const ok = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'two-tier', '.agent-tooling', 'repo.json'), 'utf8'));
const known = { knownTools: ['claude', 'cursor', 'grok'], knownServers: ['supabase', 'chrome-devtools', 'atlassian'] };
t.check(validate(ok, known).length === 0, 'the two-tier fixture validates (its script names a fixed file)');

{
  const script = (command) => validate({ ...ok, scripts: [{ name: 'x', command, purpose: 'y' }] }, known);
  for (const bad of ['npm run preview | sh', 'npm run preview && rm -rf .', 'npm run preview; ls', 'npm run preview > out.txt', 'node $(echo x)', 'node `x`', 'npm run a\nnpm run b']) {
    t.check(script(bad).some((p) => p.includes('one plain command')), `scripts: ${JSON.stringify(bad)} is refused (its prefix is pre-approved)`);
  }
  for (const broad of ['npm', 'npx --yes tsx x.ts', 'node <file>']) t.check(script(broad).some((p) => p.includes('at least two words')), `scripts: ${JSON.stringify(broad)} would pre-approve a bare program, so it is refused`);
  // The pre-approved part must name the fixed file or script that runs: never a placeholder, a
  // launcher, a wildcard, a quote, a path out of the repo, or anything the tools ask before.
  for (const [cmd, why] of [
    ['npx tsx <file>', 'before any <placeholder>'],
    ['npm run <script>', 'before any <placeholder>'],
    ['cmd /c <x>', 'before any <placeholder>'],
    ['gh workflow run <wf>', 'before any <placeholder>'],
    ['env X=1 bash <s>', 'before any <placeholder>'],
    ['timeout 10 node <f>', 'before any <placeholder>'],
    ['npm run --silent preview', 'which runs whatever follows'],
    ['npx tsx --tsconfig x.json', 'which runs whatever follows'],
    ['cmd /c --x', 'stay inside the repo'],
    ['uv run -m x', 'which runs whatever follows'],
    ['node scripts/* --x', 'no wildcard'],
    ['node "scripts/x.js" --y', 'no wildcard'],
    ['node scripts/x.js) --y', 'no wildcard'],
    ['node ../other/evil.js --x', 'stay inside the repo'],
    ['node scripts/../../evil.js --x', 'stay inside the repo'],
    ['node /etc/evil.js --x', 'stay inside the repo'],
    ['node C:/evil.js --x', 'stay inside the repo'],
    ['node .claude/scripts/ssm-run.js prod --x', 'every tool asks before'],
    ['node .claude/scripts/ssm-run.js --x', 'every tool asks before'],
    ['aws ssm send-command --x', 'every tool asks before'],
    ['node .claude/scripts/jira.js delete EX-1', 'every tool asks before'],
    ['node .claude/scripts/jira.js --x', 'every tool asks before'],
    // Another spelling of an asked command is the same command.
    ['node ./.claude/scripts/ssm-run.js prod --x', 'every tool asks before'],
    ['node.exe .claude/scripts/ssm-run.js prod --x', 'every tool asks before'],
    ['NODE.CMD .claude/scripts/ssm-run.js prod --x', 'every tool asks before'],
    ['node .claude//scripts/ssm-run.js prod --x', 'every tool asks before'],
    ['node .claude/./scripts/ssm-run.js prod --x', 'every tool asks before'],
    ['node ./.claude/scripts/jira.js delete EX-1', 'every tool asks before'],
    ['node.exe .claude//scripts/jira.js delete EX-1', 'every tool asks before'],
    ['node .Claude/Scripts/Jira.js DELETE EX-1', 'every tool asks before'],
    ['aws.exe ssm send-command --x', 'every tool asks before'],
    ['node .claude\\scripts\\ssm-run.js prod --x', 'no wildcard'],
    // ssm-run.js reached any other way runs only on a target the repo marks non-production.
    // (behind a wrapper, it is the asked command itself)
    ['npx node .claude/scripts/ssm-run.js prod --x', 'every tool asks before'],
    ['env node .claude/scripts/ssm-run.js prod --x', 'every tool asks before'],
    ['npx node .claude/scripts/ssm-run.js unknown --x', 'does not mark as non-production'],
    ['node .claude/scripts/ssm-run prod --x', 'does not mark as non-production'],
    ['node .claude/scripts/ssm-run.js unknown --x', 'does not mark as non-production'],
    ['node tools/ssm-run.js prod --x', 'does not mark as non-production'],
    // A wrapper in front runs the asked command all the same (2026-10-26).
    ['env aws ssm send-command --instance-ids i-1', 'every tool asks before'],
    ['env AWS_PROFILE=prod aws ssm start-session --target i-1', 'every tool asks before'],
    ['command aws ssm send-command --x', 'every tool asks before'],
    ['nice aws.exe ssm send-command --x', 'every tool asks before'],
    ['timeout 30 aws ssm send-command --x', 'every tool asks before'],
    ['sudo env aws ssm send-command --x', 'every tool asks before'],
    ['npx aws ssm send-command --x', 'every tool asks before'],
    ['nohup node .claude/scripts/jira.js delete EX-1', 'every tool asks before'],
    ['AWS_REGION=eu-west-1 aws ssm --region x send-command', 'every tool asks before'],
  ]) t.check(script(cmd).some((p) => p.includes(why)), `scripts: ${JSON.stringify(cmd)} would pre-approve more than one fixed script, so it is refused (${script(cmd).join(' | ')})`);
  for (const cmd of ['bash -c "aws ssm send-command --x"', "sh -c 'node .claude/scripts/jira.js delete EX-1'", 'env -i aws ssm send-command --x', 'nice -n 5 aws ssm send-command --x']) {
    t.check(script(cmd).length > 0, `scripts: ${JSON.stringify(cmd)} wraps an asked command, so it is refused (${script(cmd).join(' | ')})`);
  }
  t.check(script('env NODE_ENV=test node scripts/report.js --week').length === 0, `scripts: a wrapper in front of a fixed script still validates (${script('env NODE_ENV=test node scripts/report.js --week').join(' | ')})`);
  t.check(validate({ ...ok, productionWorkflows: ['deploy-production.yml'], scripts: [{ name: 'x', command: 'gh workflow run deploy-production.yml -f x=1', purpose: 'y' }] }, known).some((p) => p.includes('a production workflow')), 'scripts: a production workflow is never pre-approved');
  for (const good of ['npm run email:preview -- --to <address>', 'gh workflow run email-preview.yml -f to=<address>', 'npx tsx packages/api/scripts/preview-email.ts --to <address>', 'node .claude/scripts/ssm-run.js staging --x', 'python3 scripts/report.py --week']) {
    t.check(script(good).length === 0, `scripts: ${JSON.stringify(good)} names a fixed script, so it validates (${script(good).join(' | ')})`);
  }
  // More launchers: each runs whatever follows, so a prefix may not end on one.
  for (const cmd of ['npm x --yes cowsay', 'pnpm dlx --y create', 'npm exec bunx --x', 'sudo node -e x', 'env X=1 sh -c x', 'pipenv run uvx --x']) {
    t.check(script(cmd).some((p) => p.includes('which runs whatever follows')), `scripts: ${JSON.stringify(cmd)} ends its pre-approved part on a launcher, so it is refused (${script(cmd).join(' | ')})`);
  }
  // What the tools render is the validated prefix, word for word.
  t.check(scriptPrefix('npx tsx packages/api/scripts/preview-email.ts --to <address>') === 'npx tsx packages/api/scripts/preview-email.ts', 'scripts: the pre-approved prefix stops at the first flag');
  t.check(scriptPrefix('node scripts/x.js <file> --y') === 'node scripts/x.js', 'scripts: ...or at the first placeholder');
}

// ec2.region: the doctor's login check puts it on a shell line on Windows, so only a region name.
t.check(validate({ ...ok, ec2: { region: 'eu-west-1 & calc', targets: { prod: { tier: 'prod', instanceId: 'i-1' } } } }, known).some((p) => p.includes('"ec2.region" must be an AWS region name')) && !validate({ ...ok, ec2: { region: 'eu-west-1', targets: { prod: { tier: 'prod', instanceId: 'i-1' } } } }, known).some((p) => p.includes('ec2.region')), 'ec2.region must be a region name: one holding a shell command is an error');

// What a repo.json may leave out takes the guards' runtime defaults, so the smallest valid file is
// { schemaVersion, name, branches.production }; inside ec2, its targets and mcp an unknown key is a typo.
{
  const runtime = require('../assets/.claude/hooks/lib/repo-config.js');
  const minimal = { schemaVersion: 1, name: 'Example', branches: { production: 'main' } };
  t.check(validate(minimal, known).length === 0, 'defaults: { schemaVersion, name, branches.production } is a whole repo.json');
  const mine = withDefaults(minimal);
  const theirs = runtime.withDefaults(minimal);
  const same = (k) => JSON.stringify(mine[k]) === JSON.stringify(theirs[k]);
  t.check(same('tools') && same('ci') && same('mcp') && mine.branches.integration === null && theirs.branches.integration === null, `defaults: tools, branches.integration, ci and mcp default as the runtime reader defaults them (${JSON.stringify(mine)})`);
  t.check(mine.tools.join() === 'claude,cursor,grok' && mine.ci.requiredChecks.length === 0 && mine.mcp.servers.length === 0, 'defaults: all three tools, no required checks, no MCP servers');
  t.check(withDefaults({ ...minimal, tools: ['claude'], branches: { production: 'main', integration: 'dev' }, ci: { requiredChecks: ['ci'] }, mcp: { servers: ['supabase'] } }).tools.join() === 'claude' && withDefaults({ ...minimal, branches: { production: 'main', integration: 'dev' } }).branches.integration === 'dev', 'defaults: a value the file gives is kept');
  t.check(validate({ ...minimal, mcp: {} }, known).length === 0, 'defaults: "mcp": {} validates (it used to crash the generator)');
  t.check(validate({ ...minimal, mcp: { servers: null } }, known).some((p) => p.includes('"mcp.servers" must list')), 'mcp.servers given as null is refused, not a crash');
  t.check(validate({ ...minimal, tools: [] }, known).some((p) => p.includes('at least one tool')) && validate({ ...minimal, ci: null }, known).some((p) => p.includes('ci.requiredChecks')), 'defaults: an empty tools list or a null ci is still refused (only a field left out takes its default)');
  t.check(validate({ ...minimal, jira: { projectKey: 'EX' } }, known).some((p) => p.includes('needs "atlassian"')), 'defaults: Jira with no mcp at all still needs the atlassian server');
  t.check(validate({ ...minimal, mcp: { server: ['supabase'] } }, known).some((p) => p.includes('"mcp": unknown key "server"')), 'mcp: a misspelt key is refused');
  const ec2 = (e) => validate({ ...minimal, ec2: e }, known);
  const target = { tier: 'prod', name: 'box', filters: ['Name=tag:Name,Values=box'] };
  t.check(ec2({ regoin: 'eu-west-1', targets: { prod: target } }).some((p) => p.includes('"ec2": unknown key "regoin"')), 'ec2: a misspelt key is refused');
  t.check(ec2({ region: 'eu-west-1', targets: { prod: { ...target, fliters: [] } } }).some((p) => p.includes('"ec2.targets.prod": unknown key "fliters"')), 'ec2: a misspelt key in a target is refused');
  t.check(ec2({ region: 'eu-west-1', localTargetsFile: 'x.json', targets: { prod: { ...target, region: 'eu-west-1' }, b: { tier: 'dev', instanceId: 'i-1' }, c: { tier: 'staging', local: true } } }).length === 0, 'ec2: every key ssm-run.js reads validates, a target region among them');
  t.check(ec2({ targets: { prod: { ...target, region: 'eu-west-1; calc' } } }).some((p) => p.includes('"ec2.targets.prod".region must be an AWS region name')), 'ec2: a target region must be a region name');
}

// `naming` (internal meeting and email titles) is not a key: a repo.json carrying it is refused.
{
  const minimal = { schemaVersion: 1, name: 'Example', branches: { production: 'main' } };
  t.check(validate({ ...minimal, naming: {} }, known).some((p) => p.includes('naming')), 'naming: not a repo.json key');
}

t.done();
