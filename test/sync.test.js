#!/usr/bin/env node
// End to end: `update` into a throwaway repo, then prove `check` catches every kind of drift it
// exists for (and passes again once each is put right). Runs the VENDORED sync.js for render and
// check, exactly as a repo's CI does.

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ROOT, SYNC, counter, fixtureRepo, git, node, tmpdir } = require('./helpers.js');
const { walk } = require('../lib/fsutil.js');
const { frontmatterProblems, agentProblems } = require('../lib/check.js');
const { validate } = require('../lib/config.js');
const { parseMdc, claudeRule: claudeRuleText } = require('../lib/rules.js');
const { renderAgents } = require('../lib/agents.js');
const { renderTemplate, renderWorkflow, renderBugWorkflow, wantsBugWorkflow, agentsBlocks } = require('../lib/workflow.js');
const blocksLib = require('../lib/blocks.js');
const workflowText = (cfg) => renderWorkflow(cfg, ROOT).content;
const { doctor, grokTrusts, grokPathTooLong, grokAgentMessagesOn, claudeAgentsMdProblems, claudeSiblingDirsNote, claudeAdvisorNote } = require('../lib/doctor.js');

const t = counter('sync');
const cleanup = [];
try {
  const repo = fixtureRepo('two-tier', 'sync-e2e');
  cleanup.push(repo);
  const vend = path.join(repo, '.agent-tooling', 'sync.js');
  const check = () => node([vend, 'check'], { cwd: repo });
  const edit = (rel, fn) => fs.writeFileSync(path.join(repo, rel), fn(fs.readFileSync(path.join(repo, rel), 'utf8')));

  let r = node([SYNC, 'update', '--repo', repo]);
  t.check(r.status === 0, `update succeeds (${r.stderr})`);
  t.check(check().status === 0, 'a fresh sync checks clean');

  // CRLF from core.autocrlf is not drift.
  edit('.claude/settings.json', (s) => s.replace(/\n/g, '\r\n'));
  t.check(check().status === 0, 'CRLF line endings are not reported as an edit');
  r = node([vend, 'render'], { cwd: repo });
  t.check(r.status === 0 && fs.readFileSync(path.join(repo, '.claude/settings.json'), 'utf8').includes('\r\n'), 'render leaves a file unchanged apart from CRLF alone (no line-ending-only diff in git)');

  // A hand edit to a generated file: caught; render puts it right.
  edit('.claude/settings.json', (s) => s.replace('"timeout": 30', '"timeout": 5'));
  r = check();
  t.check(r.status === 1 && r.stderr.includes('.claude/settings.json'), `a hand-edited generated file fails check (${r.stderr.slice(0, 200)})`);
  t.check(node([vend, 'render'], { cwd: repo }).status === 0 && check().status === 0, 'render restores it');

  // A hand edit to an asset: caught; only update (from upstream) restores it.
  const guard = '.claude/hooks/check-destructive-sql.js';
  const original = fs.readFileSync(path.join(repo, guard), 'utf8');
  edit(guard, (s) => s.replace("return why ? out.ask(why) : out.allow();", 'return out.allow();'));
  r = check();
  t.check(r.status === 1 && r.stderr.includes(guard) && r.stderr.includes('fix it upstream'), 'a hand-edited guard fails check');
  fs.writeFileSync(path.join(repo, guard), original);

  // A hand edit to the vendored generator, and a file added to it.
  edit('.agent-tooling/lib/model.js', (s) => `${s}\n// local tweak\n`);
  t.check(check().stderr.includes('.agent-tooling/lib/model.js'), 'a hand-edited vendored generator fails check');
  t.check(node([SYNC, 'update', '--repo', repo]).status === 0 && check().status === 0, 'update restores it');
  fs.writeFileSync(path.join(repo, '.agent-tooling', 'lib', 'extra.js'), '');
  t.check(check().stderr.includes('extra.js'), 'a file added to the vendored generator fails check');
  fs.rmSync(path.join(repo, '.agent-tooling', 'lib', 'extra.js'));

  // A repo.json edit without a re-render: caught; render fixes it.
  edit('.agent-tooling/repo.json', (s) => s.replace('"bgIsolation": "none"', '"bgIsolation": "worktree"'));
  t.check(check().stderr.includes('not what repo.json renders to'), 'a repo.json edit without render fails check');
  t.check(node([vend, 'render'], { cwd: repo }).status === 0 && check().status === 0, 'render applies it');
  // Dropping chrome-devtools also drops the run-npx asset, which only update can do.
  edit('.agent-tooling/repo.json', (s) => s.replace('"supabase", "chrome-devtools", "atlassian"', '"supabase", "atlassian"'));
  r = check();
  t.check(r.status === 1 && r.stderr.includes('different set of assets'), `check reports the needed asset change (${r.stderr.slice(0, 200)})`);
  r = node([vend, 'render'], { cwd: repo });
  t.check(r.status === 1 && r.stderr.includes('run-npx.js'), 'a vendored render refuses a change that needs a different asset set');
  t.check(node([SYNC, 'update', '--repo', repo]).status === 0 && check().status === 0, 'update applies it');
  t.check(!fs.existsSync(path.join(repo, '.claude', 'scripts', 'run-npx.js')), 'and removes the asset no longer needed');
  // ...but not one changed by hand since the last sync (CodeRabbit, PR #1 round 1): it is kept and
  // reported, and only --adopt deletes it.
  const npx = path.join(repo, '.claude', 'scripts', 'run-npx.js');
  edit('.agent-tooling/repo.json', (s) => s.replace('"supabase", "atlassian"', '"supabase", "chrome-devtools", "atlassian"'));
  t.check(node([SYNC, 'update', '--repo', repo]).status === 0 && fs.existsSync(npx), 'putting chrome-devtools back brings the asset back');
  fs.appendFileSync(npx, '// a local fix\n');
  edit('.agent-tooling/repo.json', (s) => s.replace('"supabase", "chrome-devtools", "atlassian"', '"supabase", "atlassian"'));
  r = node([SYNC, 'update', '--repo', repo, '--dry-run']);
  let rep = JSON.parse(r.stdout);
  t.check(rep.keptModified.includes('.claude/scripts/run-npx.js') && !rep.removed.includes('.claude/scripts/run-npx.js'), `a hand-edited file no longer generated is kept, not removed (${r.stdout.slice(0, 200)})`);
  rep = JSON.parse(node([SYNC, 'update', '--repo', repo, '--adopt', '--dry-run']).stdout);
  t.check(rep.removed.includes('.claude/scripts/run-npx.js') && !rep.keptModified.length, 'with --adopt it is removed');
  r = node([SYNC, 'update', '--repo', repo]);
  t.check(r.status === 0 && fs.readFileSync(npx, 'utf8').includes('a local fix') && JSON.parse(r.stdout).note.includes('run-npx.js'), 'a real update keeps it and says so');
  fs.rmSync(npx);
  t.check(check().status === 0, 'and the repo checks clean once it is deleted by hand');

  // update deletes what the lock names, so a lock pointing outside the repository is refused, by `..`
  // or through a symlinked folder (CodeRabbit, PR #1 round 2).
  const lockFile = path.join(repo, '.agent-tooling', 'lock.json');
  const goodLock = fs.readFileSync(lockFile, 'utf8');
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-outside-'));
  cleanup.push(outsideDir);
  const victim = path.join(outsideDir, 'victim.txt');
  fs.writeFileSync(victim, 'not yours');
  const withKey = (key) => {
    const lock = JSON.parse(goodLock);
    lock.files[key] = { kind: 'asset', sha256: 'x' };
    fs.writeFileSync(lockFile, JSON.stringify(lock, null, 2));
  };
  withKey(path.relative(repo, victim).split(path.sep).join('/'));
  r = node([SYNC, 'update', '--repo', repo, '--adopt']);
  t.check(r.status === 1 && r.stderr.includes('outside the repository') && fs.existsSync(victim), `a lock naming ../ paths is refused, and nothing outside is touched (${r.stderr.slice(0, 160)})`);
  fs.symlinkSync(outsideDir, path.join(repo, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  withKey('linked/victim.txt');
  r = node([SYNC, 'update', '--repo', repo, '--adopt']);
  t.check(r.status === 1 && r.stderr.includes('outside the repository') && fs.existsSync(victim), `a lock reaching out through a symlinked folder is refused (${r.stderr.slice(0, 160)})`);
  fs.rmSync(path.join(repo, 'linked'), { recursive: false, force: true });
  fs.writeFileSync(lockFile, goodLock);
  t.check(check().status === 0, 'the restored lock checks clean');

  // update and render write only regular files inside the repository: an output folder that links
  // elsewhere, or an output file that is itself a link, is refused before the first write, even where
  // the lock names nothing yet (CodeRabbit, PR #1 round 3).
  const outsideNow = () => fs.readdirSync(outsideDir).sort().join();
  const seen = outsideNow();
  const linkedRepo = fixtureRepo('two-tier', 'sync-linked');
  cleanup.push(linkedRepo);
  fs.symlinkSync(outsideDir, path.join(linkedRepo, '.grok'), process.platform === 'win32' ? 'junction' : 'dir');
  r = node([SYNC, 'update', '--repo', linkedRepo]);
  t.check(r.status === 1 && r.stderr.includes('symbolic link') && outsideNow() === seen && !fs.existsSync(path.join(linkedRepo, '.agent-tooling', 'lock.json')), `a first update refuses to write through a linked folder, and writes nothing (${r.stderr.slice(0, 160)})`);
  // A linked output file, only where this OS lets an unprivileged user make one (CI's Ubuntu leg).
  const settings = path.join(repo, '.claude', 'settings.json');
  let fileLink = false;
  try {
    fs.renameSync(settings, `${settings}.real`);
    fs.symlinkSync(victim, settings, 'file');
    fileLink = true;
  } catch {
    if (!fs.existsSync(settings)) fs.renameSync(`${settings}.real`, settings);
  }
  if (fileLink) {
    r = node([SYNC, 'update', '--repo', repo]);
    t.check(r.status === 1 && r.stderr.includes('symbolic link') && fs.readFileSync(victim, 'utf8') === 'not yours', `update refuses to write through a linked output file (${r.stderr.slice(0, 160)})`);
    r = node([vend, 'render'], { cwd: repo });
    t.check(r.status === 1 && r.stderr.includes('symbolic link') && fs.readFileSync(victim, 'utf8') === 'not yours', `render refuses it too (${r.stderr.slice(0, 160)})`);
    fs.rmSync(settings);
    fs.renameSync(`${settings}.real`, settings);
  }
  t.check(check().status === 0, 'the repository checks clean again');

  // Forbidden second copies.
  fs.mkdirSync(path.join(repo, '.agents'), { recursive: true });
  t.check(check().stderr.includes('.agents: must not exist'), 'a .agents folder fails check');
  fs.rmSync(path.join(repo, '.agents'), { recursive: true });
  // A skill left in .cursor/skills/ would shadow the shared one in Cursor; OpenSpec's own are fine.
  fs.mkdirSync(path.join(repo, '.cursor', 'skills', 'tdd'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.cursor', 'skills', 'openspec-propose'), { recursive: true });
  r = check();
  t.check(r.status === 1 && r.stderr.includes('.cursor/skills/tdd: move it to .claude/skills/tdd') && !r.stderr.includes('openspec-propose'), `a non-OpenSpec .cursor/skills folder fails check, an OpenSpec one does not (${r.stderr.slice(0, 200)})`);
  fs.rmSync(path.join(repo, '.cursor', 'skills'), { recursive: true });

  // Any committed CLAUDE.md, at the root or nested, switches AGENTS.md off in Claude Code; an
  // uncommitted CLAUDE.local.md is the developer's own (doctor warns about it, check does not).
  fs.writeFileSync(path.join(repo, 'CLAUDE.local.md'), 'my notes\n');
  t.check(check().status === 0, 'an uncommitted CLAUDE.local.md does not fail check');
  fs.mkdirSync(path.join(repo, 'apps', 'web'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'apps', 'web', 'CLAUDE.md'), '@AGENTS.md\n');
  git(repo, 'add', 'apps/web/CLAUDE.md', 'CLAUDE.local.md');
  r = check();
  t.check(r.status === 1 && r.stderr.includes('apps/web/CLAUDE.md: must not be committed') && r.stderr.includes('CLAUDE.local.md: must not be committed'), `a committed CLAUDE.md or CLAUDE.local.md fails check (${r.stderr.slice(0, 200)})`);
  git(repo, 'rm', '-q', '--cached', 'apps/web/CLAUDE.md', 'CLAUDE.local.md');
  fs.rmSync(path.join(repo, 'apps'), { recursive: true });
  fs.rmSync(path.join(repo, 'CLAUDE.local.md'));

  // The scout and verifier: present, and with the frontmatter every tool needs.
  const scout = path.join(repo, '.claude', 'agents', 'scout.md');
  const goodScout = fs.readFileSync(scout, 'utf8');
  fs.writeFileSync(scout, goodScout.replace('readonly: true\n', '').replace('model: sonnet\n', '').replace('effort: medium\n', ''));
  r = check();
  t.check(r.status === 1 && r.stderr.includes('needs "readonly: true"') && r.stderr.includes('needs "model: sonnet"') && r.stderr.includes('needs "effort: medium"'), `a scout without readonly, pinned to the wrong model and with no effort fails check (${r.stderr.slice(0, 300)})`);
  fs.writeFileSync(scout, goodScout);
  fs.renameSync(path.join(repo, '.claude', 'agents', 'verifier.md'), path.join(repo, 'verifier.md.bak'));
  r = check();
  t.check(r.status === 1 && r.stderr.includes('.claude/agents/verifier.md: missing'), 'a missing verifier fails check');
  fs.renameSync(path.join(repo, 'verifier.md.bak'), path.join(repo, '.claude', 'agents', 'verifier.md'));
  t.check(check().status === 0, 'and the repo checks clean once both are right');

  // The vendored lead and reviewer pin opus: their shapes pass. Written here only where this checkout does not ship them yet; once it does,
  // sync installed them and the test uses those.
  const vendoredAgents = {
    lead: '---\nname: lead\ndescription: Builds one task of an orchestrated run in its own worktree.\nmodel: opus\neffort: xhigh\n---\n\nBuild the task.\n',
    reviewer: '---\nname: reviewer\ndescription: Read-only reviewer for one task of an orchestrated run.\ntools: Read, Grep, Glob, Bash\nreadonly: true\nmodel: opus\neffort: high\n---\n\nReview the diff.\n',
  };
  for (const [name, text] of Object.entries(vendoredAgents)) {
    const file = path.join(repo, '.claude', 'agents', `${name}.md`);
    if (!fs.existsSync(file)) fs.writeFileSync(file, text);
  }
  t.check(check().status === 0, 'a repo carrying the lead and the reviewer checks clean');
  t.check(check().status === 0 && !fs.readFileSync(path.join(repo, '.cursor', 'agents', 'lead.md'), 'utf8').includes('model:') && !fs.readFileSync(path.join(repo, '.grok', 'agents', 'reviewer.md'), 'utf8').includes('model:'), 'and they get a Cursor and a Grok copy with no model (Cursor has no verified Opus id: the session model)');

  // Agents that pin a model get a Cursor copy (the model translated) and a Grok copy (no model line),
  // rendered from .claude/agents/ and locked like any generated file.
  const at = (...p) => path.join(repo, ...p);
  const read = (...p) => (fs.existsSync(at(...p)) ? fs.readFileSync(at(...p), 'utf8') : null);
  const note = (src) => `---\n<!-- Generated by Marshal from ${src}. Change that file, then run: node .agent-tooling/sync.js render -->\n`;
  t.check(read('.cursor', 'agents', 'scout.md').includes('\nmodel: claude-sonnet-5[effort=medium]\n') && read('.cursor', 'agents', 'verifier.md').includes('\nmodel: claude-sonnet-5[effort=low]\n') && !/^model:/m.test(read('.cursor', 'agents', 'lead.md')), 'agents: the Cursor copies carry real Cursor model ids (Sonnet with its effort), and none for an Opus pin');
  t.check(!/^model:/m.test(read('.grok', 'agents', 'scout.md')) && !/^model:/m.test(read('.grok', 'agents', 'verifier.md')) && read('.grok', 'agents', 'scout.md').includes('effort: medium'), 'agents: the Grok copies have no model line, and keep the rest of the frontmatter');
  t.check(['.cursor', '.grok'].every((d) => read(d, 'agents', 'scout.md').includes(note('.claude/agents/scout.md')) && read(d, 'agents', 'verifier.md').includes(note('.claude/agents/verifier.md'))), 'agents: each copy names its source right after its frontmatter');
  const lockNow = () => JSON.parse(fs.readFileSync(at('.agent-tooling', 'lock.json'), 'utf8')).files;
  t.check(['.cursor/agents/scout.md', '.cursor/agents/verifier.md', '.grok/agents/scout.md', '.grok/agents/verifier.md'].every((f) => lockNow()[f] && lockNow()[f].kind === 'generated'), 'agents: the copies are in the lock');
  // Only a file with a model line gets copies.
  const helper = at('.claude', 'agents', 'helper.md');
  fs.writeFileSync(helper, '---\nname: helper\ndescription: Helps.\n---\n\nHelp.\n');
  t.check(node([vend, 'render'], { cwd: repo }).status === 0 && read('.cursor', 'agents', 'helper.md') === null && read('.grok', 'agents', 'helper.md') === null && check().status === 0, 'agents: a file without a model line gets no copy, and needs no tools line');
  edit('.claude/agents/helper.md', (s) => s.replace('description: Helps.\n', 'description: Helps.\nmodel: sonnet\neffort: high\n'));
  r = check();
  t.check(r.status === 1 && r.stderr.includes('.cursor/agents/helper.md: not what .claude/agents/helper.md renders to') && r.stderr.includes('.grok/agents/helper.md: not what .claude/agents/helper.md renders to'), `agents: pinning a model without a render fails check, naming the source (${r.stderr.slice(0, 300)})`);
  t.check(node([vend, 'render'], { cwd: repo }).status === 0 && read('.cursor', 'agents', 'helper.md').includes('\nmodel: claude-sonnet-5[effort=high]\n') && read('.grok', 'agents', 'helper.md') !== null && check().status === 0, 'agents: render makes its copies');
  // An edited source, or a hand-edited copy, is drift.
  edit('.claude/agents/helper.md', (s) => `${s}Then report.\n`);
  r = check();
  t.check(r.status === 1 && r.stderr.includes('.cursor/agents/helper.md: not what .claude/agents/helper.md renders to'), `agents: an edited source without a render fails check (${r.stderr.slice(0, 200)})`);
  t.check(node([vend, 'render'], { cwd: repo }).status === 0 && read('.grok', 'agents', 'helper.md').includes('Then report.') && check().status === 0, 'agents: render carries the edit into the copies');
  edit('.cursor/agents/helper.md', (s) => s.replace('claude-sonnet-5[effort=high]', 'claude-opus-5'));
  r = check();
  t.check(r.status === 1 && r.stderr.includes('.cursor/agents/helper.md: differs from the lock'), `agents: a hand-edited copy fails check (${r.stderr.slice(0, 200)})`);
  t.check(node([vend, 'render'], { cwd: repo }).status === 0 && check().status === 0, 'agents: render restores it');
  // A source that stops pinning a model takes its copies with it.
  edit('.claude/agents/helper.md', (s) => s.replace('model: sonnet\n', ''));
  r = check();
  t.check(r.status === 1 && r.stderr.includes('.cursor/agents/helper.md: no longer rendered (.claude/agents/helper.md pins no model now'), `agents: a copy whose source no longer pins a model fails check (${r.stderr.slice(0, 200)})`);
  t.check(node([vend, 'render'], { cwd: repo }).status === 0 && read('.cursor', 'agents', 'helper.md') === null && read('.grok', 'agents', 'helper.md') === null && !lockNow()['.grok/agents/helper.md'] && check().status === 0, 'agents: render removes the stale copies and unlocks them');
  // An Opus pin has no verified Cursor id: rather than guess one, its Cursor copy names no model.
  edit('.claude/agents/helper.md', (s) => s.replace('description: Helps.\n', 'description: Helps.\nmodel: opus\n'));
  r = node([vend, 'render'], { cwd: repo });
  t.check(r.status === 0 && read('.cursor', 'agents', 'helper.md') !== null && !/^model:/m.test(read('.cursor', 'agents', 'helper.md')) && check().status === 0, `agents: an Opus pin gets a Cursor copy with no model, the session model (${r.stderr.slice(0, 200)})`);
  fs.rmSync(helper);
  node([vend, 'render'], { cwd: repo });
  // A hand-made Cursor or Grok agent is refused: Cursor would read it in place of .claude/agents/.
  fs.writeFileSync(at('.cursor', 'agents', 'mine.md'), '---\nname: mine\ndescription: Mine.\nmodel: gpt-6-luna\n---\n');
  fs.mkdirSync(at('.grok', 'agents', 'nested'), { recursive: true });
  fs.writeFileSync(at('.grok', 'agents', 'nested', 'x.md'), 'x\n');
  r = check();
  t.check(r.status === 1 && r.stderr.includes('.cursor/agents/mine.md: a hand-made agent copy. Write the agent as .claude/agents/mine.md') && r.stderr.includes('.grok/agents/nested/x.md: a hand-made agent copy'), `agents: a hand-made Cursor or Grok agent fails check (${r.stderr.slice(0, 300)})`);
  fs.rmSync(at('.cursor', 'agents', 'mine.md'));
  fs.rmSync(at('.grok', 'agents', 'nested'), { recursive: true });
  t.check(check().status === 0, 'agents: and the repo checks clean once they are gone');

  // An owned path that .gitignore hides never reaches the repo.
  fs.writeFileSync(path.join(repo, '.gitignore'), '.claude/*\n!.claude/settings.json\n');
  r = check();
  t.check(r.status === 1 && r.stderr.includes('.claude/hooks/check-pr-sync.js: gitignored'), 'an ignored owned path fails check');
  fs.rmSync(path.join(repo, '.gitignore'));

  // The other way round: what must stay local (worktrees, the EC2 targets file) must BE ignored. The
  // generated block ignores it; a rule after the block that re-includes it is caught.
  t.check(node([vend, 'render'], { cwd: repo }).status === 0 && check().status === 0, 'render writes the local-only .gitignore block');
  t.check(fs.readFileSync(path.join(repo, '.gitignore'), 'utf8').includes('/.claude/worktrees/'), 'the block ignores the worktrees directory');
  edit('.gitignore', (s) => `${s}!/.claude/worktrees/\n`);
  r = check();
  t.check(r.status === 1 && r.stderr.includes('.claude/worktrees/: must be gitignored'), `a re-included local-only path fails check (${r.stderr.slice(0, 200)})`);
  edit('.gitignore', (s) => s.replace('!/.claude/worktrees/\n', ''));
  t.check(check().status === 0, 'and passes once it is ignored again');

  // A broken managed block is refused, not guessed at.
  edit('.gitattributes', (s) => s.replace(/# <<< agent-tooling owned-files\n?/, ''));
  t.check(check().stderr.includes('no matching end marker'), 'a managed block missing its end marker is reported');
  fs.writeFileSync(path.join(repo, '.gitattributes'), '');
  t.check(node([vend, 'render'], { cwd: repo }).status === 0 && check().status === 0, 'render recreates the block');

  // Everything outside a managed block is the repo's own.
  edit('.gitattributes', (s) => `*.sh text eol=lf\n${s}`);
  t.check(node([vend, 'render'], { cwd: repo }).status === 0 && check().status === 0 && fs.readFileSync(path.join(repo, '.gitattributes'), 'utf8').startsWith('*.sh text eol=lf'), "the repo's own lines survive a render");

  // The workflow is generated from repo.json: a changed check command needs a render, which carries it in.
  const wf = path.join(repo, '.claude', 'workflow.md');
  t.check(fs.readFileSync(wf, 'utf8').includes('`npm run format:check`') && fs.readFileSync(wf, 'utf8').includes('## Running commands on EC2 (SSM)'), "the workflow carries the repo's checks and its EC2 section");
  edit('.agent-tooling/repo.json', (s) => s.replace('"npm run format:check"', '"npm run format:verify"'));
  r = check();
  t.check(r.status === 1 && r.stderr.includes('.claude/workflow.md: not what repo.json renders to'), `a check command changed without a render fails check (${r.stderr.slice(0, 200)})`);
  t.check(node([vend, 'render'], { cwd: repo }).status === 0 && check().status === 0 && fs.readFileSync(wf, 'utf8').includes('`npm run format:verify`'), 'render carries it into the workflow');

  // AGENTS.md: the shared policy and the repo facts are managed blocks; everything else is the repo's.
  const agents = path.join(repo, 'AGENTS.md');
  const policyOf = (s) => blocksLib.read(s, 'markdown', 'policy');
  t.check(policyOf(fs.readFileSync(agents, 'utf8')).startsWith('## Agent policy') && blocksLib.read(fs.readFileSync(agents, 'utf8'), 'markdown', 'repo-facts').includes('`Dev`'), 'AGENTS.md carries the policy and the repo facts');
  const policyText = policyOf(fs.readFileSync(agents, 'utf8'));
  t.check(policyText.includes("**Every open task** means every task on this session's list") && policyText.includes('**"What other tasks are there?"** means the developer\'s To Do and Backlog'), 'AGENTS.md policy: the status covers every task on the session\'s list, and "other tasks" means To Do and Backlog');
  t.check(policyText.includes('`git config --global agent.features`') && ['tasks', 'autopilot', 'cloud', 'jira', 'ship', 'parallel', 'grill', 'lean'].every((k) => policyText.includes(`### Only with \`${k}\` ticked`)) && policyText.includes('~/.claude/CLAUDE.md'), 'AGENTS.md policy: a section per feature, each headed "Only with <key> ticked", and personal preferences kept outside the repo');
  const flat = policyText.replace(/\s+/g, ' ');
  t.check(
    flat.includes('### Research The agent sizes research itself, by what the answer is for, never by how the developer worded the ask') &&
      ['**A fact in a known file:**', '**One focused codebase question:** one `scout`', '**Several independent questions**', 'built-in `/deep-research` workflow', 'one ready line to paste, `/deep-research <question>`', 'the decision it informs, the scope and what to leave out, the sources to prefer or avoid, and the exact shape of the answer', 'researches only what `/deep-research` cannot see'].every((x) => flat.includes(x)),
    'AGENTS.md policy: the research sizing rule renders, /deep-research handed to the developer as one ready line',
  );
  t.check(flat.includes('**Every task gets its own worktree,** even when it is the repo\'s only task') && flat.includes('**One combined PR per repo,** by default') && flat.includes('combined branch `wt/<run>/pr`') && flat.includes('No long-lived personal branch.'), 'AGENTS.md policy: a worktree per task, one combined PR per repo, and no personal branch');
  edit('AGENTS.md', (s) => s.replace('A merge that deploys production', 'A merge that deploys nothing'));
  r = check();
  t.check(r.status === 1 && r.stderr.includes('AGENTS.md: a Marshal block'), `a hand edit inside the policy fails check (${r.stderr.slice(0, 200)})`);
  t.check(node([vend, 'render'], { cwd: repo }).status === 0 && check().status === 0 && fs.readFileSync(agents, 'utf8').includes('A merge that deploys production'), 'render restores it');
  // The repo's own text around the blocks, and where someone moved them, survive a render.
  edit('AGENTS.md', (s) => `# Example\n\nOur own rules.\n\n${s.replace(/\n+$/, '')}\n\n## More of our own\n`);
  t.check(node([vend, 'render'], { cwd: repo }).status === 0 && check().status === 0, 'the repo can move the blocks and add its own text');
  const moved = fs.readFileSync(agents, 'utf8');
  t.check(moved.startsWith('# Example\n\nOur own rules.\n\n<!-- agent-tooling:begin policy -->') && moved.endsWith('## More of our own\n'), 'and render keeps both where they are');

  // skills.exclude: an excluded skill is not shipped. Excluding one later needs update, which removes it.
  t.check(fs.existsSync(path.join(repo, '.claude', 'skills', 'tdd', 'SKILL.md')), 'the shared skills are installed');
  edit('.agent-tooling/repo.json', (s) => s.replace('"schemaVersion": 1,', '"schemaVersion": 1,\n  "skills": { "exclude": ["tdd"] },'));
  r = node([vend, 'render'], { cwd: repo });
  t.check(r.status === 1 && r.stderr.includes('the tdd skill (no longer needed: skills.exclude)'), `a vendored render refuses a newly excluded skill (${r.stderr.slice(0, 200)})`);
  t.check(node([SYNC, 'update', '--repo', repo]).status === 0 && !fs.existsSync(path.join(repo, '.claude', 'skills', 'tdd')) && check().status === 0, 'update removes the excluded skill');
  edit('.agent-tooling/repo.json', (s) => s.replace('"exclude": ["tdd"]', '"exclude": ["no-such-skill"]'));
  r = node([SYNC, 'update', '--repo', repo]);
  t.check(r.status === 1 && r.stderr.includes('does not ship: no-such-skill'), 'excluding a skill the toolkit does not ship is refused (a typo)');
  edit('.agent-tooling/repo.json', (s) => s.replace('  "skills": { "exclude": ["no-such-skill"] },\n', ''));
  t.check(node([SYNC, 'update', '--repo', repo]).status === 0 && fs.existsSync(path.join(repo, '.claude', 'skills', 'tdd', 'SKILL.md')) && check().status === 0, 'dropping the exclusion brings the skill back');

  // Jira (PR 3b): jira.js, its suite and the jira skill come with `jira`, and the suite passes in place.
  const JIRA_ASSETS = ['.claude/scripts/jira.js', '.claude/scripts/jira.test.js', '.claude/skills/jira/SKILL.md'];
  t.check(JIRA_ASSETS.every((rel) => fs.existsSync(path.join(repo, rel))), 'jira: jira.js, its suite and the skill are installed where repo.json sets jira');
  r = node([path.join(repo, '.claude', 'scripts', 'jira.test.js')], { cwd: repo });
  t.check(r.status === 0, `jira: its suite passes inside the synced repo (${r.stdout.slice(-300)}${r.stderr.slice(-300)})`);
  // A Jira repo may exclude the skill: render refuses until update, which removes the skill alone.
  edit('.agent-tooling/repo.json', (s) => s.replace('"schemaVersion": 1,', '"schemaVersion": 1,\n  "skills": { "exclude": ["jira"] },'));
  r = node([vend, 'render'], { cwd: repo });
  t.check(r.status === 1 && r.stderr.includes('the jira skill (no longer needed: skills.exclude)'), `jira: a vendored render refuses the newly excluded skill (${r.stderr.slice(0, 200)})`);
  t.check(node([SYNC, 'update', '--repo', repo]).status === 0 && !fs.existsSync(path.join(repo, '.claude', 'skills', 'jira')) && fs.existsSync(path.join(repo, '.claude', 'scripts', 'jira.js')), 'jira: update removes the skill, and keeps jira.js');
  r = check();
  t.check(r.status === 0 && node([vend, 'render'], { cwd: repo }).status === 0, `jira: with the skill excluded, the repo checks clean and renders (${r.stderr.slice(0, 300)})`);
  edit('.agent-tooling/repo.json', (s) => s.replace('  "skills": { "exclude": ["jira"] },\n', ''));
  t.check(node([SYNC, 'update', '--repo', repo]).status === 0 && fs.existsSync(path.join(repo, '.claude', 'skills', 'jira', 'SKILL.md')) && check().status === 0, 'jira: dropping the exclusion brings the skill back');

  // productionWorkflows: the guard matches the list by file name, so a listed workflow that
  // .github/workflows lacks (renamed, say) fails check.
  edit('.agent-tooling/repo.json', (s) => s.replace('"schemaVersion": 1,', '"schemaVersion": 1,\n  "productionWorkflows": ["deploy-production.yml"],'));
  r = check();
  t.check(r.status === 1 && r.stderr.includes('deploy-production.yml: listed in productionWorkflows but .github/workflows/ has no such file'), `productionWorkflows: a listed workflow that does not exist fails check (${r.stderr.slice(0, 300)})`);
  fs.mkdirSync(path.join(repo, '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.github', 'workflows', 'deploy-production.yml'), 'name: Deploy to production\non: workflow_dispatch\n');
  t.check(check().status === 0, 'productionWorkflows: the repo checks clean once the workflow exists');
  edit('.agent-tooling/repo.json', (s) => s.replace('  "productionWorkflows": ["deploy-production.yml"],\n', ''));
  fs.rmSync(path.join(repo, '.github'), { recursive: true });
  t.check(check().status === 0, 'productionWorkflows: and with no list, as before');

  // Rules: every Cursor rule, the repo's own and the shared ones, is rendered for Claude Code and Grok.
  // An edited, added or deleted Cursor rule needs a render; a hand-made Claude rule is refused.
  const claudeRule = (name) => path.join(repo, '.claude', 'rules', `${name}.md`);
  t.check(fs.readFileSync(claudeRule('layers'), 'utf8').includes('  - "packages/api/**"') && fs.existsSync(claudeRule('ponytail')) && fs.existsSync(claudeRule('api/naming')), 'every Cursor rule, nested ones included, has a Claude copy, scoped by its globs');
  edit('.cursor/rules/layers.mdc', (s) => s.replace('client package.', 'client package, never directly.'));
  r = check();
  t.check(r.status === 1 && r.stderr.includes('.claude/rules/layers.md: not what .cursor/rules/layers.mdc renders to'), `an edited Cursor rule without a render fails check (${r.stderr.slice(0, 200)})`);
  t.check(node([vend, 'render'], { cwd: repo }).status === 0 && check().status === 0 && fs.readFileSync(claudeRule('layers'), 'utf8').includes('never directly'), 'render carries the edit over');
  fs.writeFileSync(path.join(repo, '.cursor', 'rules', 'added.mdc'), '---\ndescription: New.\nalwaysApply: true\n---\n\nA new rule.\n');
  t.check(check().status === 1, 'a new Cursor rule without a render fails check');
  t.check(node([vend, 'render'], { cwd: repo }).status === 0 && check().status === 0 && fs.readFileSync(claudeRule('added'), 'utf8').includes('A new rule.'), 'render adds its Claude copy');
  fs.rmSync(path.join(repo, '.cursor', 'rules', 'added.mdc'));
  t.check(node([vend, 'render'], { cwd: repo }).status === 0 && !fs.existsSync(claudeRule('added')) && check().status === 0, 'a deleted Cursor rule takes its Claude copy with it');
  fs.writeFileSync(claudeRule('mine'), 'A rule only Claude Code and Grok would see.\n');
  r = check();
  t.check(r.status === 1 && r.stderr.includes('.claude/rules/mine.md: a hand-made Claude rule') && r.stderr.includes('.cursor/rules/mine.mdc'), `a hand-made Claude rule fails check and names where it belongs (${r.stderr.slice(0, 200)})`);
  fs.rmSync(claudeRule('mine'));
  t.check(check().status === 0, 'and passes once it is gone');

  // Adoption: an existing hand-made file is never replaced without --adopt.
  const fresh = fixtureRepo('single-flow', 'sync-adopt');
  cleanup.push(fresh);
  fs.mkdirSync(path.join(fresh, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(fresh, '.claude', 'settings.json'), '{"hand":"made"}\n');
  // An older copy of a shared rule, as the repos had before the toolkit owned it.
  fs.mkdirSync(path.join(fresh, '.cursor', 'rules'), { recursive: true });
  fs.writeFileSync(path.join(fresh, '.cursor', 'rules', 'ponytail.mdc'), '---\ndescription: Ponytail.\nalwaysApply: true\n---\n\nAn older ponytail.\n');
  r = node([SYNC, 'update', '--repo', fresh]);
  t.check(r.status === 1 && r.stderr.includes('--adopt') && r.stderr.includes('.cursor/rules/ponytail.mdc') && fs.readFileSync(path.join(fresh, '.claude', 'settings.json'), 'utf8').includes('hand'), 'update refuses to replace an unowned file');
  r = node([SYNC, 'update', '--repo', fresh, '--adopt']);
  t.check(r.status === 0 && JSON.parse(r.stdout).adopted.includes('.claude/settings.json'), 'with --adopt it replaces it and says so');
  const adoptedRule = fs.readFileSync(path.join(fresh, '.claude', 'rules', 'ponytail.md'), 'utf8');
  t.check(adoptedRule.includes('Does it already exist in this codebase?') && !adoptedRule.includes('An older ponytail'), "the Claude copy of a shared rule comes from the toolkit's version, not the older one it replaced");
  t.check(node([path.join(fresh, '.agent-tooling', 'sync.js'), 'check'], { cwd: fresh }).status === 0, 'the adopted repo checks clean');
  git(fresh, 'add', '-A');
  t.check(git(fresh, 'status', '--porcelain').split('\n').every((l) => l.startsWith('A ')), 'every synced file is addable (nothing ignored)');

  // The repo's own suites pass inside the synced repo, through the single CI entry point. Every suite,
  // one after another, outgrows the helper's 5 minutes on Windows: each keeps its own 5 within it.
  r = node([path.join(fresh, '.claude', 'hooks', 'run-tests.js')], { cwd: fresh, timeout: 900000 });
  t.check(r.status === 0, `run-tests passes inside a synced repo:\n${r.stdout.slice(-1500)}`);
} finally {
  for (const d of cleanup) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // a Windows handle can linger; the OS cleans its temp dir
    }
  }
}

// A repo new to the toolkit: the smallest repo.json syncs, and update writes a starter scout and
// verifier only where the repo has none, then leaves them to the repo (never overwritten, not locked).
{
  const tmp = [];
  try {
    const repo = tmpdir('sync-minimal');
    tmp.push(repo);
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'root');
    fs.mkdirSync(path.join(repo, '.agent-tooling'));
    fs.writeFileSync(path.join(repo, '.agent-tooling', 'repo.json'), JSON.stringify({ schemaVersion: 1, name: 'Minimal', branches: { production: 'main' } }));
    const starters = ['.claude/agents/scout.md', '.claude/agents/verifier.md'];
    let r = node([SYNC, 'update', '--repo', repo, '--dry-run']);
    t.check(r.status === 0 && JSON.parse(r.stdout).starters.join() === starters.join() && !fs.existsSync(path.join(repo, '.claude')), `starters: a dry run names the starter scout and verifier, and writes nothing (${r.stderr.slice(0, 200)})`);
    r = node([SYNC, 'update', '--repo', repo]);
    t.check(r.status === 0, `defaults: a repo.json of schemaVersion, name and branches.production syncs (${r.stderr.slice(0, 300)})`);
    t.check(['.claude/settings.json', '.cursor/hooks.json', '.grok/config.toml'].every((f) => fs.existsSync(path.join(repo, f))), 'defaults: a repo.json naming no tools gets all three');
    const lock = JSON.parse(fs.readFileSync(path.join(repo, '.agent-tooling', 'lock.json'), 'utf8'));
    t.check(starters.every((f) => fs.existsSync(path.join(repo, f)) && !(f in lock.files)) && lock.files['.cursor/agents/scout.md'] && lock.files['.grok/agents/verifier.md'], 'starters: update writes the scout and verifier the repo lacks, keeps them out of the lock, and renders their tool copies');
    const vend = path.join(repo, '.agent-tooling', 'sync.js');
    r = node([vend, 'check'], { cwd: repo });
    t.check(r.status === 0, `starters: a minimal repo with its starters checks clean (${r.stderr.slice(0, 300)})`);
    const scout = path.join(repo, starters[0]);
    fs.writeFileSync(scout, fs.readFileSync(scout, 'utf8').replace('You answer ONE', 'The app lives in app/.\n\nYou answer ONE'));
    fs.rmSync(path.join(repo, starters[1]));
    r = node([SYNC, 'update', '--repo', repo]);
    t.check(r.status === 0 && JSON.parse(r.stdout).starters.join() === starters[1] && fs.readFileSync(scout, 'utf8').includes('The app lives in app/.') && fs.existsSync(path.join(repo, starters[1])), "starters: a later update never overwrites the repo's own scout, and writes only the missing verifier");
    t.check(node([vend, 'check'], { cwd: repo }).status === 0, 'starters: ...and the repo still checks clean');
  } finally {
    for (const d of tmp) {
      try {
        fs.rmSync(d, { recursive: true, force: true });
      } catch {
        // a Windows handle can linger; the OS cleans its temp dir
      }
    }
  }
}

// init: a repo's first repo.json, read from the repo itself (gh is stubbed: no network), shown without
// --yes and written with it, never over an existing file.
{
  const { init, detect } = require('../lib/init.js');
  const ctx = require('../lib/render.js').toolContext(ROOT);
  const tmp = [];
  try {
    const repo = tmpdir('sync-init');
    tmp.push(repo);
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'root');
    git(repo, 'update-ref', 'refs/remotes/origin/trunk', 'HEAD');
    git(repo, 'update-ref', 'refs/remotes/origin/Dev', 'HEAD');
    git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
    const write = (rel, text = '') => {
      fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
      fs.writeFileSync(path.join(repo, rel), text);
    };
    for (const f of ['ci.yml', 'Deploy-Production.yml', 'rollback.yaml', 'terraform-notes.txt']) write(`.github/workflows/${f}`);
    write('package.json', JSON.stringify({ scripts: { 'type-check': 'tsc --noEmit', lint: 'eslint .', test: 'echo "Error: no test specified" && exit 1', build: 'tsc' } }));
    write('pnpm-lock.yaml');
    write('pyproject.toml', '[project]\nname = "x"\n\n[tool.ruff]\nline-length = 100\n');
    write('uv.lock');
    write('tests/test_x.py');
    write('.gitignore', '.claude/*\n');
    const calls = [];
    const gh = (args, cwd) => {
      calls.push(`${args.join(' ')} @ ${cwd === repo}`);
      if (args[1] === 'repos/{owner}/{repo}/branches/trunk') return JSON.stringify({ protection: { required_status_checks: { contexts: ['ci', 'lint'] } } });
      if (args[1] === 'repos/{owner}/{repo}/rules/branches/Dev') return JSON.stringify([{ type: 'deletion' }, { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'ci' }, { context: 'e2e' }] } }]);
      return null;
    };
    const cfg = detect(repo, { gh });
    t.check(cfg.name === path.basename(repo) && cfg.branches.production === 'trunk' && cfg.branches.integration === 'Dev', `init: the production branch is origin/HEAD's, the integration branch keeps git's spelling (${JSON.stringify(cfg.branches)})`);
    t.check(cfg.ci.requiredChecks.join() === 'ci,e2e,lint' && calls.includes('api repos/{owner}/{repo}/branches/trunk @ true') && calls.includes('api repos/{owner}/{repo}/rules/branches/Dev @ true'), `init: the required checks come from branch protection and rulesets on both branches, once each (${cfg.ci.requiredChecks}; ${calls.join(' | ')})`);
    t.check(detect(repo, { gh: () => null }).ci.requiredChecks.length === 0, 'init: no required checks when gh cannot tell');
    t.check(cfg.productionWorkflows.join() === 'Deploy-Production.yml,rollback.yaml' && cfg.branches.productionDeploysOnMerge === true, `init: the deploy, release, rollback and terraform workflows are production ones, so a merge into production asks (${cfg.productionWorkflows})`);
    t.check(JSON.stringify(cfg.checks) === JSON.stringify({ packages: { node: { label: 'Node (package.json)', verify: ['pnpm run type-check', 'pnpm run lint'] }, python: { label: 'Python (pyproject.toml)', verify: ['uv run ruff check .', 'uv run pytest'] } }, full: ['pnpm run build'] }), `init: starter checks from package.json (not npm's placeholder test) and pyproject.toml (${JSON.stringify(cfg.checks)})`);

    const files = ['.agent-tooling/repo.json', '.claude/agents/scout.md', '.claude/agents/verifier.md'];
    let r = init(ctx, repo, { gh });
    t.check(r.ok && files.every((f) => r.text.includes(`would write  ${f}`) && !fs.existsSync(path.join(repo, f))) && r.text.includes('re-run with --yes'), `init: without --yes it shows the files and writes nothing (${r.text.slice(-300)})`);
    r = init(ctx, repo, { gh, yes: true });
    const written = JSON.parse(fs.readFileSync(path.join(repo, files[0]), 'utf8'));
    t.check(r.ok && JSON.stringify(written) === JSON.stringify(cfg) && files.every((f) => fs.existsSync(path.join(repo, f))), `init --yes: writes the repo.json it showed and the starter agents (${r.text.slice(-400)})`);
    t.check(r.text.includes('run: node .agent-tooling/sync.js check') && r.text.includes('run: node .claude/hooks/run-tests.js') && /update --dry-run: \d+ files to write, 0 existing ones/.test(r.text), 'init --yes: prints the CI steps and the update dry run');
    const unignore = r.text.split('\n').filter((l) => /^\s+!\//.test(l)).map((l) => l.trim());
    t.check(unignore.includes('!/.claude/hooks/') && unignore.includes('!/.claude/workflows/') && !unignore.some((l) => l.startsWith('!/.grok')), `init --yes: names the .gitignore lines that re-include what git would hide (${unignore.join(' ')})`);
    fs.appendFileSync(path.join(repo, '.gitignore'), `${unignore.join('\n')}\n`);
    written.name = 'Renamed by hand';
    fs.writeFileSync(path.join(repo, files[0]), JSON.stringify(written, null, 2));
    r = init(ctx, repo, { gh, yes: true });
    t.check(r.ok && files.every((f) => r.text.includes(`kept         ${f}`)) && JSON.parse(fs.readFileSync(path.join(repo, files[0]), 'utf8')).name === 'Renamed by hand' && r.text.includes('nothing the toolkit writes is gitignored'), `init --yes again: replaces nothing, and the .gitignore lines it gave were enough (${r.text.slice(-500)})`);
    r = node([SYNC, 'update', '--repo', repo]);
    t.check(r.status === 0 && node([path.join(repo, '.agent-tooling', 'sync.js'), 'check'], { cwd: repo }).status === 0, `init: the repo it set up syncs and checks clean (${r.stderr.slice(0, 300)})`);
    r = node([path.join(repo, '.agent-tooling', 'sync.js'), 'init', '--repo', repo]);
    t.check(r.status === 1 && r.stderr.includes('init runs from a Marshal checkout'), 'init: the vendored copy refuses (only a toolkit checkout has the templates and update)');
    // The CLI, with the real gh: a repo with no remote gives it nothing to ask about.
    const bare = tmpdir('sync-init-cli');
    tmp.push(bare);
    git(bare, 'init', '-q', '-b', 'main');
    r = node([SYNC, 'init', '--repo', bare]);
    t.check(r.status === 0 && r.stdout.includes('"production": "main"') && r.stdout.includes('"integration": null') && r.stdout.includes('Nothing written') && !fs.existsSync(path.join(bare, '.agent-tooling')), `init CLI: previews a single-flow repo and writes nothing (${r.stdout.slice(0, 300)} ${r.stderr.slice(0, 200)})`);
  } finally {
    for (const d of tmp) {
      try {
        fs.rmSync(d, { recursive: true, force: true });
      } catch {
        // a Windows handle can linger; the OS cleans its temp dir
      }
    }
  }
}

// Frontmatter: what Cursor's line-by-line parser can and cannot read.
t.check(frontmatterProblems('a.md', '---\nname: scout\ndescription: Maps code.\ntools: Read\n---\nbody').length === 0, 'single-line frontmatter is fine');
t.check(frontmatterProblems('a.md', '---\nname: scout\ndescription: Maps\n  code across lines.\n---\n').length === 1, 'a folded continuation line is reported');
t.check(frontmatterProblems('a.md', '---\nname: scout\ndescription: >\n  Maps.\n---\n').length >= 1, 'a block scalar is reported');
t.check(frontmatterProblems('a.md', 'no frontmatter').length === 1, 'missing frontmatter is reported');
// The agents lint, case by case.
const agent = (stem, fm) => agentProblems(`.claude/agents/${stem}.md`, `---\n${fm}\n---\nbody\n`);
const SCOUT = 'name: scout\ndescription: Maps.\ntools: Read, Grep, Glob\nreadonly: true\nmodel: sonnet\neffort: medium';
const VERIFIER = 'name: verifier\ndescription: Checks.\ntools: Bash, Read\nmodel: sonnet\neffort: low';
t.check(agent('scout', SCOUT).length === 0 && agent('verifier', VERIFIER).length === 0, 'agents: a well-formed scout and verifier pass');
t.check(agent('scout', SCOUT.replace('Glob', 'Glob, Bash')).some((p) => p.includes('may only use')), 'agents: a scout with Bash is reported');
t.check(agent('verifier', VERIFIER.replace('effort: low', 'effort: high')).some((p) => p.includes('effort: low')), 'agents: a verifier with the wrong effort is reported');
t.check(agent('verifier', VERIFIER.replace('name: verifier', 'name: checker')).some((p) => p.includes('must match the file name')), 'agents: a name that differs from the file is reported');
t.check(agent('scout', SCOUT.replace('model: sonnet\n', '')).some((p) => p.includes('needs "model: sonnet" (found none)')) && agent('scout', SCOUT.replace('model: sonnet', 'model: opus')).some((p) => p.includes('needs "model: sonnet" (found "opus")')), 'agents: a scout not pinned to sonnet is reported');
t.check(agent('scout', SCOUT.replace('model: sonnet\n', '')).some((p) => p.includes('add the line "model: sonnet"') && !p.includes('set the line')) && agent('scout', SCOUT.replace('model: sonnet', 'model: haiku')).some((p) => p.includes('set the line "model: haiku"') && !p.includes('add the line')), 'agents: a missing model line is told to add it, a wrong one to replace it');
t.check(agent('scout', SCOUT.replace('model: sonnet', 'model: haiku')).some((p) => p.includes('One-line fix') && p.includes('to "model: sonnet"') && p.includes('sync.js render')), 'agents: a scout still on the old model is told the one-line fix');
t.check(agent('verifier', VERIFIER.replace('model: sonnet\n', '')).some((p) => p.includes('needs "model: sonnet" (found none)')) && agent('verifier', VERIFIER.replace('model: sonnet', 'model: haiku')).some((p) => p.includes('needs "model: sonnet"')), 'agents: a verifier not pinned to sonnet is reported');
t.check(['sonnet', 'haiku', 'opus'].every((m) => agent('helper', `name: helper\ndescription: Helps.\nmodel: ${m}`).length === 0), 'agents: any agent may pin sonnet, haiku or opus');
t.check(['claude-opus-5-5', 'inherit', 'Sonnet', '"sonnet"', ''].every((m) => agent('helper', `name: helper\ndescription: Helps.\nmodel: ${m}`).some((p) => p.includes('is not a model every tool can be given'))), 'agents: any other model value is reported');
t.check(agent('lead', 'name: lead\ndescription: Builds.\nmodel: opus\neffort: xhigh').length === 0 && agent('reviewer', 'name: reviewer\ndescription: Reviews.\ntools: Read, Grep, Glob, Bash\nreadonly: true\nmodel: opus\neffort: high').length === 0, 'agents: the shipped lead (no tools line) and reviewer pin opus and pass');
t.check(agent('scout', SCOUT.replace('tools: Read, Grep, Glob\n', '')).some((p) => p.includes('lacks "tools"')) && agent('helper', 'name: helper\ndescription: Helps.').length === 0, 'agents: tools is required of the scout and verifier only');
// The per-tool copies, unit by unit.
{
  const src = (name, fm) => ({ rel: `.claude/agents/${name}.md`, text: `---\nname: ${name}\ndescription: D.\n${fm}---\n\nBody.\n` });
  const all = ['claude', 'cursor', 'grok'];
  const out = renderAgents([src('a', 'model: sonnet\neffort: low\n'), src('b', 'model: haiku\neffort: max\n'), src('c', 'effort: high\n'), { rel: '.claude/agents/sub/d.md', text: '---\nmodel: haiku\n---\n' }, { rel: '.claude/agents/notes.txt', text: '---\nmodel: haiku\n---\n' }], all);
  t.check(JSON.stringify(out.map((o) => o.path)) === JSON.stringify(['.cursor/agents/a.md', '.cursor/agents/b.md', '.grok/agents/a.md', '.grok/agents/b.md']), `agents: copies only of top-level .md files with a model line (${out.map((o) => o.path)})`);
  t.check(out[0].content === '---\nname: a\ndescription: D.\nmodel: claude-sonnet-5[effort=low]\neffort: low\n---\n<!-- Generated by Marshal from .claude/agents/a.md. Change that file, then run: node .agent-tooling/sync.js render -->\n\nBody.\n' && out[0].source === '.claude/agents/a.md', 'agents: the Cursor copy, byte for byte');
  t.check(out[1].content.includes('\nmodel: claude-haiku-4-5\neffort: max\n'), 'agents: Haiku gets no effort suffix, whatever the effort');
  t.check(out[2].content === '---\nname: a\ndescription: D.\neffort: low\n---\n<!-- Generated by Marshal from .claude/agents/a.md. Change that file, then run: node .agent-tooling/sync.js render -->\n\nBody.\n', 'agents: the Grok copy, byte for byte');
  t.check(renderAgents([{ rel: '.claude/agents/a.md', text: '---\r\nname: a\r\nmodel: haiku\r\n---\r\nBody.\r\n' }], ['cursor'])[0].content === '---\nname: a\nmodel: claude-haiku-4-5\n---\n<!-- Generated by Marshal from .claude/agents/a.md. Change that file, then run: node .agent-tooling/sync.js render -->\nBody.\n', 'agents: a CRLF source renders as LF');
  t.check(renderAgents([src('a', 'model: haiku\n')], ['claude']).length === 0 && renderAgents([src('a', 'model: haiku\n')], ['claude', 'grok']).map((o) => o.path).join() === '.grok/agents/a.md', 'agents: copies only for the tools the repo has');
  const refusal = (sources, tools) => {
    try {
      renderAgents(sources, tools);
      return '';
    } catch (e) {
      return e.message;
    }
  };
  const opus = renderAgents([src('a', 'model: opus\neffort: high\n')], all);
  t.check(opus.length === 2 && opus.every((o) => !/^model:/m.test(o.content) && o.content.includes('\neffort: high\n')), 'agents: an Opus pin has no verified Cursor id, so its Cursor copy names no model (the session model), as its Grok copy does');
  t.check(refusal([src('a', 'model: sonnet\n')], all).includes('needs an "effort:"') && refusal([src('a', 'model: sonnet\neffort: extreme\n')], all).includes('found "extreme"') && refusal([src('a', 'model: sonnet\n')], ['grok']) === '', "agents: a Sonnet pin for Cursor needs an effort Cursor's id can carry");
  t.check(refusal([src('a', 'model: claude-opus-5-5\n')], ['claude']).includes('is not a model every tool can be given'), 'agents: render refuses any other model value');
}

// Shipped shell scripts are LF: bash under WSL stops at the first CR (`$'\r': command not found`).
for (const f of walk(path.join(ROOT, 'assets')).filter((f) => f.endsWith('.sh'))) {
  t.check(!fs.readFileSync(path.join(ROOT, 'assets', f), 'utf8').includes('\r'), `assets/${f} has LF line endings`);
}
// Every shipped skill has frontmatter all three tools can read.
for (const f of walk(path.join(ROOT, 'assets', '.claude', 'skills')).filter((f) => /^[^/]+\/SKILL\.md$/.test(f))) {
  const problems = frontmatterProblems(f, fs.readFileSync(path.join(ROOT, 'assets', '.claude', 'skills', f), 'utf8'));
  t.check(problems.length === 0, `skill ${f} frontmatter is readable everywhere (${problems.join('; ')})`);
}
// The jira skill writes the text people read in Jira: no em or en dashes there.
t.check(!/[\u2013\u2014]/.test(fs.readFileSync(path.join(ROOT, 'assets', '.claude', 'skills', 'jira', 'SKILL.md'), 'utf8')), 'the jira skill has no em or en dashes');
// Cursor rule frontmatter, every way Cursor accepts globs.
const mdc = (fm) => parseMdc(`---\n${fm}\n---\n\nBody.\n`);
t.check(JSON.stringify(mdc('globs: src/**/*.{ts,tsx}, docs/**').globs) === '["src/**/*.{ts,tsx}","docs/**"]', 'rules: comma-separated globs split outside braces');
t.check(JSON.stringify(mdc('globs: ["a/**", \'b/{x,y}/**\']').globs) === '["a/**","b/{x,y}/**"]', 'rules: an inline list of quoted globs');
t.check(JSON.stringify(mdc('globs:\n  - a/**\n  - "b/**"\nalwaysApply: false').globs) === '["a/**","b/**"]', 'rules: a YAML list of globs');
t.check(mdc('globs:\nalwaysApply: true').globs.length === 0 && mdc('globs:\nalwaysApply: true').alwaysApply, 'rules: an empty globs key is no globs');
t.check(parseMdc('---\r\ndescription: "Quoted."\r\nalwaysApply: true\r\n---\r\n\r\nBody.\r\n').description === 'Quoted.', 'rules: CRLF and a quoted description');
t.check(parseMdc('Just a body.\n').body === 'Just a body.', 'rules: a rule with no frontmatter keeps its text');
t.check(!claudeRuleText('.cursor/rules/a.mdc', '---\nglobs: a/**\nalwaysApply: true\n---\nX\n').includes('paths:'), 'rules: alwaysApply wins over globs (always loaded)');
t.check(!claudeRuleText('.cursor/rules/a.mdc', '---\ndescription: Only when relevant.\nalwaysApply: false\n---\nX\n').includes('paths:'), 'rules: a description-only rule is always loaded (Claude has no agent-decides mode)');
t.check(claudeRuleText('.cursor/rules/a.mdc', '---\nglobs: a/"b"/**\n---\nX\n').includes('  - "a/\\"b\\"/**"'), 'rules: a glob is written as a quoted YAML string');

// Grok trust is one folder's own table saying trusted = true: never a substring of another path.
const toml = String.raw`[folders.'C:\Users\dev\repos\my-repo-old']
trusted = true

[folders.'C:\Users\dev\repos\my-repo']
trusted = false
`;
t.check(!grokTrusts(toml, String.raw`C:\Users\dev\repos\my-repo`), 'doctor: a trusted sibling folder and a trusted = false entry are not trust');
t.check(grokTrusts(toml.replace('trusted = false', 'trusted = true'), 'c:/users/dev/repos/my-repo/'), "doctor: the folder's own trusted = true entry is trust (any slash or case)");
t.check(grokTrusts('[folders."/home/dev/repo"]\ntrusted = true\ndecided_at = 1\n', '/home/dev/repo'), 'doctor: a double-quoted entry is read too');
// Grok on Windows loads no project hooks from a path of 187 characters or more (live QA,
// 2026-10-07: a QA copy at 190 ran with every guard off while `grok inspect` looked normal).
const atLength = (n) => 'C:\\' + 'x'.repeat(n - 3);
t.check(!grokPathTooLong(atLength(186), 'win32'), 'doctor: a 186-character path loads Grok hooks');
t.check(grokPathTooLong(atLength(187), 'win32'), 'doctor: a 187-character path is reported (Grok loads no hooks there)');
t.check(!grokPathTooLong(atLength(186) + '\\', 'win32'), 'doctor: a trailing slash is not counted');
t.check(!grokPathTooLong('/' + 'x'.repeat(300), 'linux'), 'doctor: off Windows the limit was not seen, so it is not reported');
// Grok's subagent messages (optional: an orchestrated run waits on its children and resumes them instead).
t.check(!grokAgentMessagesOn('[cli]\ninstaller = "internal"\n', {}), 'doctor: Grok subagent messages are off by default');
t.check(grokAgentMessagesOn('[cli]\nx = 1\n\n[features]\nactive_agent_messages = true\n', {}), 'doctor: [features] active_agent_messages = true turns them on');
t.check(!grokAgentMessagesOn('[features]\nother = true\n\n[cli]\nactive_agent_messages = true\n', {}), 'doctor: the key counts only under [features]');
t.check(grokAgentMessagesOn('', { GROK_ACTIVE_AGENT_MESSAGES: '1' }), 'doctor: ...or the environment variable');
// Claude Code reads AGENTS.md only when nothing switches it off; the doctor names each silent cause.
{
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-claude-'));
  const dRepo = path.join(home, 'repo');
  fs.mkdirSync(path.join(dRepo, '.claude'), { recursive: true });
  const mine = (opts = {}) => claudeAgentsMdProblems({ repoRoot: dRepo, home, version: '2.1.290 (Claude Code)', ...opts }).filter(([what]) => !/stops Claude/.test(what) || what.includes(home));
  t.check(mine().length === 0, 'doctor: a current Claude Code with no CLAUDE.md reads AGENTS.md');
  fs.writeFileSync(path.join(dRepo, 'CLAUDE.local.md'), 'mine\n');
  t.check(mine().some(([what, how]) => what.includes('CLAUDE.local.md') && how.includes('claude-md-and-agents-md')), "doctor: a developer's CLAUDE.local.md is reported, with the setting that fixes it");
  t.check(mine({ userSettings: { pluginConfigs: { 'cc-plugin-agents-md@builtin': { options: { instructionFiles: 'claude-md-and-agents-md' } } } } }).length === 0, 'doctor: ...and not once Project instructions reads both');
  fs.rmSync(path.join(dRepo, 'CLAUDE.local.md'));
  fs.writeFileSync(path.join(dRepo, '.claude', 'CLAUDE.md'), 'x\n');
  t.check(mine().some(([what]) => what.includes(path.join('.claude', 'CLAUDE.md'))), 'doctor: a .claude/CLAUDE.md is reported');
  fs.rmSync(path.join(dRepo, '.claude', 'CLAUDE.md'));
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'user memory\n');
  t.check(mine().length === 0, "doctor: the developer's own ~/.claude/CLAUDE.md does not count");
  t.check(mine({ userSettings: { pluginConfigs: { 'agents-md@builtin': { options: { instructionFiles: 'claude-md' } } } } }).some(([what]) => what.includes('"claude-md"')), 'doctor: Project instructions set to claude-md is reported (old plugin id too)');
  t.check(mine({ userSettings: { enabledPlugins: { 'cc-plugin-agents-md@builtin': false } } }).some(([what]) => what.includes('disabled')), 'doctor: a disabled AGENTS.md plugin is reported');
  t.check(mine({ version: '2.1.280 (Claude Code)' }).some(([what]) => what.includes('2.1.280')), 'doctor: Claude Code before 2.1.281 is reported');
  t.check(mine({ version: '2.2.0' }).length === 0 && mine({ version: '3.0.1' }).length === 0 && mine({ version: null }).length === 0, 'doctor: later versions pass, and an unknown version is not guessed at');
  fs.rmSync(home, { recursive: true, force: true });
}
// A session that works across sibling repos asks before every file outside the working directory,
// until ~/.claude/settings.json lets the folder holding them in: the doctor suggests it, as a note.
{
  const base = path.join(os.tmpdir(), 'doctor-siblings');
  const repos = path.join(base, 'repos');
  const note = (dirs, repoRoot = path.join(repos, 'a-repo')) => claudeSiblingDirsNote({ repoRoot, home: base, userSettings: dirs === undefined ? {} : { permissions: { additionalDirectories: dirs } } });
  const none = note();
  t.check(Boolean(none) && none.includes('permissions.additionalDirectories') && none.includes(JSON.stringify(repos)), `doctor: no entry names the setting and the folder holding the repos (${none})`);
  t.check(note([repos]) === null && note([base]) === null, 'doctor: the folder holding the repos, or one above it, covers it');
  t.check(note([path.join(repos, 'a-repo')]) !== null && note([`${repos}-old`]) !== null, 'doctor: the repo itself, or a folder that merely shares the prefix, does not');
  t.check(note(['~/repos']) === null, 'doctor: a ~ entry is read from the home folder');
  t.check(claudeSiblingDirsNote({ repoRoot: path.join(repos, 'a-repo'), home: base, userSettings: null }) !== null, 'doctor: settings that are not an object still get the note');
  const dHome = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-home-'));
  const dRepo = path.join(dHome, 'repos', 'a-repo');
  fs.mkdirSync(path.join(dHome, '.claude'), { recursive: true });
  fs.mkdirSync(dRepo, { recursive: true });
  const lines = doctor({}, dRepo, { home: dHome });
  t.check(lines.some((l) => l.startsWith('  note  Claude Code: no permissions.additionalDirectories')) && !lines.some((l) => /TODO.*additionalDirectories/.test(l)), `doctor: the suggestion is a note, not a TODO (${lines.join(' | ').slice(0, 300)})`);
  fs.rmSync(dHome, { recursive: true, force: true });
}
// The recommended main-session setup (Sonnet, Opus as its advisor) is a note, once, when the developer's
// own ~/.claude/settings.json has no advisorModel (a missing or empty file sets none); an invalid file says
// nothing more than its own note, and nothing crashes.
{
  const note = claudeAdvisorNote({ userSettings: {} });
  t.check(Boolean(note) && note.includes('"model": "sonnet[1m]"') && note.includes('"advisorModel": "opus"') && note.includes('/advisor opus') && note.includes('Bedrock') && note.includes('2.1.260') && note.includes('transcript'), `doctor advisor: a settings file with no advisorModel gets the two settings and the facts (${note})`);
  t.check(claudeAdvisorNote({ userSettings: { advisorModel: 'opus' } }) === null && claudeAdvisorNote({ userSettings: { model: 'opus', advisorModel: 'sonnet' } }) === null, 'doctor advisor: an advisorModel already set needs no note');
  t.check(claudeAdvisorNote({ userSettings: null }) === null && claudeAdvisorNote() === null && claudeAdvisorNote({ userSettings: [] }) === null && claudeAdvisorNote({ userSettings: 'x' }) === null, 'doctor advisor: settings that were not read, or are not an object, say nothing');
  const run = (content) => {
    const aHome = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-advisor-'));
    const aRepo = path.join(aHome, 'repos', 'a-repo');
    fs.mkdirSync(path.join(aHome, '.claude'), { recursive: true });
    fs.mkdirSync(aRepo, { recursive: true });
    if (content !== null) fs.writeFileSync(path.join(aHome, '.claude', 'settings.json'), content);
    let lines;
    try {
      lines = doctor({}, aRepo, { home: aHome });
    } catch (e) {
      lines = [`threw: ${e.message}`];
    }
    fs.rmSync(aHome, { recursive: true, force: true });
    return lines;
  };
  const noted = (lines) => lines.some((l) => l.startsWith('  note  Claude Code: ~/.claude/settings.json has no advisorModel'));
  const empty = run('{}');
  t.check(noted(empty) && !empty.some((l) => /TODO.*advisorModel/.test(l)), `doctor advisor: a settings file with no advisorModel is a note, not a TODO (${empty.join(' | ').slice(0, 200)})`);
  t.check(!noted(run('{"advisorModel":"opus"}')), 'doctor advisor: ...and no note once advisorModel is set');
  const missing = run(null);
  t.check(noted(missing) && !missing.some((l) => l.startsWith('threw')), 'doctor advisor: a missing settings file sets nothing, so it gets the note, and does not crash');
  const blank = run('');
  t.check(noted(blank) && !blank.some((l) => l.startsWith('threw')), 'doctor advisor: an empty settings file sets nothing, so it gets the note');
  const invalid = run('{ not json');
  t.check(!noted(invalid) && !invalid.some((l) => l.startsWith('threw')) && invalid.some((l) => l.includes('~/.claude/settings.json is not valid JSON')), 'doctor advisor: an invalid settings file says nothing more than its own note and does not crash');
}
// A malformed repo permissions file is reported, and the rest of the report still runs (CodeRabbit,
// PR #1 round 1: it threw and ended the doctor).
{
  const dRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-repo-'));
  const dHome = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-home-'));
  fs.mkdirSync(path.join(dRepo, '.cursor'));
  fs.writeFileSync(path.join(dRepo, '.cursor', 'permissions.json'), '{ not json');
  fs.mkdirSync(path.join(dHome, '.cursor'));
  let lines = null;
  try {
    lines = doctor({}, dRepo, { home: dHome });
  } catch (e) {
    lines = [`threw: ${e.message}`];
  }
  const text = [].concat(lines).join('\n');
  t.check(text.includes(".cursor/permissions.json is not valid JSON") && !text.includes('threw'), `doctor: a malformed repo permissions file is a TODO, not a crash (${text.slice(0, 160)})`);
  // --fix copies only read-only tools to the home file, which reaches every workspace: no tool that carries
  // SQL and no Jira write. Read from a real rendered allowlist, so a write added to the model later and
  // missed by the doctor's filter fails here.
  fs.copyFileSync(path.join(__dirname, 'golden', 'two-tier', '.cursor', 'permissions.json'), path.join(dRepo, '.cursor', 'permissions.json'));
  fs.writeFileSync(path.join(dHome, '.cursor', 'permissions.json'), '{}');
  doctor({}, dRepo, { home: dHome, fix: true });
  const homeList = JSON.parse(fs.readFileSync(path.join(dHome, '.cursor', 'permissions.json'), 'utf8')).mcpAllowlist || [];
  t.check(homeList.includes('supabase:list_tables') && homeList.includes('atlassian:getJiraIssue') && !homeList.some((e) => /:(execute_sql|apply_migration|create_notebook|(create|edit|update|delete|transition|add|deploy|apply|execute|merge|reset|pause|restore|rebase)\w*)$/i.test(e)), `doctor --fix: the home allowlist gets the read-only tools only, never a tool that writes (${homeList.join()})`);
  // Cursor's auto-run instructions say what the policy says: merges into production under the merge
  // rule and the worktree sweep run; a push to production, a force push and deleting by hand do not.
  const render = require('../lib/render.js');
  const cursorPerms = render.plan(render.toolContext(ROOT), path.join(__dirname, 'fixtures', 'two-tier')).generated.find((o) => o.path === '.cursor/permissions.json');
  const cursorBlock = JSON.parse(cursorPerms.content).autoRun.block_instructions.join(' ');
  t.check(!/merge into the main/.test(cursorBlock) && cursorBlock.includes('Never push to or delete the main branch') && cursorBlock.includes('Never force-push without the developer') && cursorBlock.includes('worktree.js sweep') && !/Never delete data, branches or worktrees/.test(cursorBlock), `cursor: the block instructions follow the policy's merge rule and sweep (${cursorBlock})`);
  fs.rmSync(dRepo, { recursive: true, force: true });
  fs.rmSync(dHome, { recursive: true, force: true });
}

// PR 3b's doctor checks: each pure helper, then whole doctor() runs on a temporary home (never the
// machine's own Cursor store or credentials).
{
  const d = require('../lib/doctor.js');
  const merged = require('../assets/.claude/hooks/lib/merged.js');

  // The merge-guard identity, read as the guards read it. The false positive (live, 2026-10-16): a gh
  // login that differs from the commit name, with user.email the noreply address the commits carry.
  const ids = (extra = []) => new Set(['devone-acme', '61021504+devone1234@users.noreply.github.com', ...extra]);
  const by = (email, body = '') => ({ email, name: 'DevOne1234', body });
  const unknown = (commits, extra) => d.identityFindings({ commits, ids: ids(extra), merged });
  t.check(unknown([by('61021504+DevOne1234@users.noreply.github.com')]).length === 0, 'doctor identity: a noreply commit email that is your user.email is yours, whatever your gh login');
  t.check(unknown([by('devone@old-laptop.invalid'), by('61021504+DevOne1234@users.noreply.github.com')]).join() === 'devone@old-laptop.invalid', 'doctor identity: a commit under your name with another email is reported, by email');
  t.check(unknown([by('devone@old-laptop.invalid')], ['devone@old-laptop.invalid']).length === 0, 'doctor identity: ...and not once agent.identity names it');
  t.check(unknown([by('61021504+DevOne1234@users.noreply.github.com', 'x\n\nCo-authored-by: Someone <someone@example.invalid>\n')]).length === 0, 'doctor identity: a co-author trailer is not your identity, so it is not reported');
  t.check(unknown([by('devone1234@users.noreply.github.com')]).join() === 'devone1234@users.noreply.github.com', 'doctor identity: a bare noreply address is reported, as merged.strangers judges it');

  // Claude Code workflows.
  const wf = (o) => d.claudeWorkflowProblems({ version: '2.1.296 (Claude Code)', ...o });
  t.check(wf({ version: '2.1.295 (Claude Code)' }).some(([what, how]) => what.includes('2.1.295') && how.includes('claude update')), 'doctor workflows: Claude Code before 2.1.296 is a TODO');
  t.check(wf({}).length === 0 && wf({ version: '2.2.0' }).length === 0 && wf({ version: null }).length === 0, 'doctor workflows: 2.1.296 and later pass, and an unknown version is not guessed at');
  for (const where of ['~/.claude/settings.json', '.claude/settings.json', '.claude/settings.local.json']) {
    t.check(wf({ settings: [[where, { disableWorkflows: true }]] }).some(([what, how]) => what.includes(where) && how.includes('disableWorkflows')), `doctor workflows: disableWorkflows in ${where} is a TODO naming the file`);
  }
  t.check(wf({ settings: [['x', { disableWorkflows: false }], ['y', null]] }).length === 0, 'doctor workflows: disableWorkflows false, or no settings, is fine');
  t.check(wf({ env: { CLAUDE_CODE_DISABLE_WORKFLOWS: '1' } }).some(([what]) => what.includes('CLAUDE_CODE_DISABLE_WORKFLOWS')) && wf({ env: { CLAUDE_CODE_DISABLE_WORKFLOWS: '' } }).length === 0, 'doctor workflows: CLAUDE_CODE_DISABLE_WORKFLOWS=1 is a TODO');
  for (const where of ['~/.claude/settings.json', '.claude/settings.local.json']) {
    t.check(wf({ settings: [[where, { env: { CLAUDE_CODE_DISABLE_WORKFLOWS: 'true' } }]] }).some(([what, how]) => what.includes('CLAUDE_CODE_DISABLE_WORKFLOWS') && what.includes(where) && how.includes('"env" block')), `doctor workflows: CLAUDE_CODE_DISABLE_WORKFLOWS in the env block of ${where} is a TODO naming the file`);
  }
  t.check(wf({ settings: [['x', { env: { CLAUDE_CODE_DISABLE_WORKFLOWS: '0' } }], ['y', { env: null }], ['z', { env: 'odd' }]] }).length === 0, 'doctor workflows: an env block that leaves workflows on, or none, is fine');

  // Cursor attribution: on unless explicitly off, in the IDE and in the CLI.
  const ca = d.cursorAttributionProblems;
  const cliOn = { attribution: { attributeCommitsToAgent: true, attributePRsToAgent: true } };
  const cliOff = { attribution: { attributeCommitsToAgent: false, attributePRsToAgent: false } };
  t.check(ca({ cli: cliOn }).todos.some(([what, how]) => what.startsWith('Cursor CLI') && how.includes('"attributeCommitsToAgent": false') && how.includes('admin')), 'doctor Cursor: CLI attribution on is a TODO with the setting');
  t.check(ca({ cli: cliOff }).todos.length === 0, 'doctor Cursor: CLI attribution off passes');
  t.check(ca({ cli: {} }).todos.length === 1 && ca({ cli: { attribution: { attributeCommitsToAgent: false } } }).todos.length === 1, 'doctor Cursor: a CLI config without the keys is on (the default)');
  t.check(ca({ ide: {} }).todos.some(([, how]) => how.includes('Commit Attribution') && how.includes('PR Attribution')), 'doctor Cursor: IDE rows absent is on, a TODO naming both toggles');
  t.check(ca({ ide: { commits: 'false', prs: 'false' } }).todos.length === 0 && ca({ ide: { commits: 'false', prs: 'true' } }).todos.length === 1, 'doctor Cursor: both IDE toggles must be off');
  const unreadable = ca({ ide: null, cli: null });
  t.check(unreadable.todos.length === 0 && unreadable.notes.length === 2, 'doctor Cursor: an unreadable store or CLI config is a note, not a TODO');
  t.check(ca({}).todos.length === 0 && ca({}).notes.length === 0, 'doctor Cursor: no IDE store and no CLI config, nothing to say');
  t.check(d.readCursorIdeAttribution(path.join(os.tmpdir(), 'doctor-no-such-dir', 'state.vscdb')) === null, 'doctor Cursor: a missing store reads as null');
  let sqlite = null;
  try {
    sqlite = require('node:sqlite'); // loaded quietly by the call above, where it exists
  } catch {}
  if (sqlite) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-vscdb-'));
    const file = path.join(dir, 'state.vscdb');
    const db = new sqlite.DatabaseSync(file);
    db.exec('CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
    db.prepare('INSERT INTO ItemTable VALUES (?, ?)').run('cursor/attributeCommitsToAgent', Buffer.from('false'));
    db.close();
    const got = d.readCursorIdeAttribution(file);
    t.check(got && got.commits === 'false' && got.prs === undefined && ca({ ide: got }).todos.length === 1, `doctor Cursor: the store is read as Cursor writes it, and a missing row is on (${JSON.stringify(got)})`);
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // The Jira credentials: checked as jira.js reads them, and never printed.
  const SECRET = 'SENTINEL-TOKEN-do-not-print';
  const good = JSON.stringify({ email: 'dev@example.invalid', token: SECRET, site: 'https://example.atlassian.net' });
  const jc = (o) => d.jiraCredentialsProblems({ platform: 'linux', mode: 0o100600, ...o });
  t.check(jc({ text: good }).length === 0, 'doctor Jira: a complete file passes');
  t.check(jc({ text: null }).join() === 'it does not exist' && jc({ readError: 'EACCES' }).join().includes('EACCES'), 'doctor Jira: a missing or unreadable file is named');
  t.check(jc({ text: good, mode: 0o100644 }).includes('other users can read it') && jc({ text: good, mode: 0o100644, platform: 'win32' }).length === 0, 'doctor Jira: a file others can read is a problem off Windows');
  const broken = [jc({ text: `{ "token": "${SECRET}` }), jc({ text: JSON.stringify({ email: 'nope', token: ' ', site: 'https://example.com', extra: SECRET }) })];
  t.check(broken[0].join() === 'it is not valid JSON' && broken[1].length === 4, `doctor Jira: bad JSON, a bad email, an empty token, a foreign site and an extra key are each named (${broken[1].join('; ')})`);
  t.check(!broken.flat().join(' ').includes(SECRET), 'doctor Jira: a problem never quotes the file');
  const noSite = JSON.stringify({ email: 'dev@example.invalid', token: SECRET });
  t.check(jc({ text: noSite }).some((p) => p.includes('"site" is missing')) && jc({ text: noSite, repoSite: true }).length === 0, 'doctor Jira: "site" may be left out only when repo.json sets jira.site');
  // The same file, and the same verdicts, as jira.js itself.
  const jira = require('../assets/.claude/scripts/jira.js');
  const jHome = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-jira-'));
  t.check(jira.credentialsPath(jHome) === path.join(jHome, d.JIRA_CREDENTIALS), 'doctor Jira: the doctor checks the very file jira.js reads');
  fs.mkdirSync(path.dirname(jira.credentialsPath(jHome)), { recursive: true });
  for (const sample of [good, noSite, '[]', '{', JSON.stringify({ email: 'dev@example.invalid', token: 'x', site: 'https://a.b.atlassian.net' })]) {
    fs.writeFileSync(jira.credentialsPath(jHome), sample, { mode: 0o600 });
    const theirs = jira.checkCredentials(jHome, 'win32').ok;
    t.check(theirs === (jc({ text: sample, platform: 'win32', repoSite: true }).length === 0), `doctor Jira: the doctor and jira.js agree on ${sample.replace(SECRET, '<token>').slice(0, 60)}`);
  }
  fs.rmSync(jHome, { recursive: true, force: true });

  // Grok across sibling repos, and the room left for run worktree names on Windows.
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-siblings-'));
  for (const r of ['self', 'served', 'plain']) fs.mkdirSync(path.join(parent, r, '.agent-tooling'), { recursive: true });
  fs.writeFileSync(path.join(parent, 'self', '.agent-tooling', 'repo.json'), '{}');
  fs.writeFileSync(path.join(parent, 'served', '.agent-tooling', 'repo.json'), '{}');
  fs.writeFileSync(path.join(parent, 'a-file'), 'x');
  t.check(d.siblingRepos(path.join(parent, 'self')).join() === path.join(parent, 'served'), 'doctor Grok: the sibling repos are the folders beside this one that hold .agent-tooling/repo.json');
  const runs = path.join(parent, 'self', 'agent-worktrees');
  for (const w of ['run-a', 'run-b']) {
    fs.mkdirSync(path.join(runs, w, '.agent-tooling'), { recursive: true });
    fs.writeFileSync(path.join(runs, w, '.agent-tooling', 'repo.json'), '{}');
  }
  t.check(d.siblingRepos(path.join(runs, 'run-a')).length === 0, "doctor Grok: from inside a run worktree, the run's other worktrees are not sibling repos");
  fs.rmSync(parent, { recursive: true, force: true });
  const trust = (p) => `[folders.'${p}']\ntrusted = true\n`;
  const g = d.grokRepoProblems({ self: 'C:\\r\\self', siblings: ['C:\\r\\a', 'C:\\r\\b'], toml: trust('C:\\r\\a'), platform: 'win32' });
  t.check(g.todos.length === 1 && g.todos[0][0].includes('C:\\r\\b') && !g.todos[0][0].includes('C:\\r\\a') && g.todos[0][1].includes('grok --trust inspect'), 'doctor Grok: an untrusted sibling repo is listed, a trusted one is not');
  const far = atLength(187);
  t.check(d.grokRepoProblems({ self: 'C:\\r\\self', siblings: [far], toml: trust(far), platform: 'win32' }).todos.some(([what]) => what.includes(far) && what.includes('187')), 'doctor Grok: a sibling path of 187 characters is listed on Windows');
  t.check(d.grokRepoProblems({ self: '/r/self', siblings: ['/' + 'x'.repeat(300)], toml: trust('/' + 'x'.repeat(300)), platform: 'linux' }).todos.length === 0, 'doctor Grok: ...and not elsewhere');
  const room = (len) => d.grokRepoProblems({ self: atLength(len), toml: '', platform: 'win32' }).notes.length;
  t.check(room(131) === 1 && room(130) === 0 && d.grokRepoProblems({ self: atLength(131), toml: '', platform: 'linux' }).notes.length === 0, 'doctor Grok: the worktree-name note appears only when fewer than 40 characters are left, on Windows');

  // agent.branchStyle and core.longpaths.
  t.check(d.branchStyleLine(null)[0] === 'note' && d.branchStyleLine('')[1].includes('the working style') && d.branchStyleLine('')[1].includes('one combined branch') && d.branchStyleLine('')[1].includes('git config --global agent.branchStyle per-task'), 'doctor git: an unset agent.branchStyle is a note (the working style, with the per-task opt-out)');
  t.check(d.branchStyleLine('working')[0] === 'ok' && d.branchStyleLine('per-task')[0] === 'ok', 'doctor git: working and per-task pass');
  t.check(d.branchStyleLine('bogus')[0] === 'todo' && d.branchStyleLine('bogus')[1].includes('"bogus"'), 'doctor git: any other value is a TODO (worktree.js refuses it)');
  t.check(d.featuresLine(null)[0] === 'note' && d.featuresLine('')[1].includes('shows the checklist at its first reply') && d.featuresLine('')[1].includes('git config --global agent.features <keys, comma-separated>'), 'doctor git: an unset agent.features is a note that points at the checklist and says how to set it');
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-home-'));
    const none = d.personalSettingsLine(home);
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), '# Mine\n');
    const some = d.personalSettingsLine(home);
    fs.rmSync(home, { recursive: true, force: true });
    t.check(none[0] === 'note' && none[1].includes('no ~/.claude/CLAUDE.md') && none[1].includes('User Rules') && some[0] === 'ok' && some[1].includes('~/.claude/CLAUDE.md exists'), `doctor: whether ~/.claude/CLAUDE.md exists, read only (${none[1]} / ${some[1]})`);
  }
  t.check(d.featuresLine('tasks, jira')[0] === 'ok' && d.featuresLine('tasks, jira')[1] === 'git: agent.features is tasks, jira', 'doctor git: a set agent.features is shown as it is');
  t.check(d.longPathsProblem(null, 'win32')[1].includes('git config --global core.longpaths true') && d.longPathsProblem('false', 'win32') !== null, 'doctor git: core.longpaths off on Windows is a TODO with the fix');
  t.check(d.longPathsProblem('true', 'win32') === null && d.longPathsProblem(null, 'linux') === null, 'doctor git: ...on, or off Windows, is fine');

  // The AWS login (only for a repo that reaches AWS), installed dependencies, and the admin notes.
  const ec2Cfg = { ec2: { region: 'eu-west-1', targets: { prod: { tier: 'prod' } } } };
  const awsSecretCfg = { secrets: [{ name: 'app', store: 'AWS Secrets Manager app (eu-west-1)', purpose: 'x' }] };
  t.check(d.needsAwsLogin(ec2Cfg) && d.needsAwsLogin(awsSecretCfg) && !d.needsAwsLogin({}) && !d.needsAwsLogin({ ec2: null, secrets: [{ name: 'k', store: 'GitHub environment secret', purpose: 'x' }] }), 'doctor AWS: only a repo with EC2 targets or an AWS secret needs the login');
  let aws = d.awsLoginProblem(ec2Cfg, { installed: true, identity: null });
  t.check(aws && aws[0].startsWith('AWS login missing or expired') && aws[1].includes('aws sso login') && aws[1].includes('region eu-west-1') && aws[1].includes('aws configure sso'), `doctor AWS: no identity is a TODO with the SSO fix and repo.json's region (${aws})`);
  aws = d.awsLoginProblem(awsSecretCfg, { installed: false, identity: null });
  t.check(aws && aws[0].startsWith('AWS CLI not found') && aws[1].includes('Install AWS CLI v2') && aws[1].includes('region eu-west-1'), `doctor AWS: no CLI says to install it, with the secret's region (${aws})`);
  t.check(d.awsLoginProblem(ec2Cfg, { installed: true, identity: '{"Account":"1"}' }) === null && d.awsLoginProblem({}, { installed: false, identity: null }) === null, 'doctor AWS: logged in, or no AWS in the repo, is fine');
  // The CLI as ssm-run.js resolves it, run in repo.json's region; through the shell on Windows (aws.cmd).
  const calls = [];
  const fake = (answers) => (cmd, args, cwd, opts = {}) => {
    calls.push({ cmd, args, shell: Boolean(opts.shell) });
    return answers[cmd] === undefined ? null : answers[cmd];
  };
  let login = d.awsLogin(ec2Cfg, { env: {}, platform: 'win32', run: fake({ where: 'C:/Program Files/Amazon/AWSCLIV2/aws.exe', '"aws"': '{"Account":"1"}' }) });
  const sts = calls.find((c) => c.args[0] === 'sts');
  t.check(login.installed && login.identity === '{"Account":"1"}' && sts && sts.shell && sts.cmd === '"aws"' && sts.args.join(' ').endsWith('--region eu-west-1'), `doctor AWS: on Windows the CLI runs through the shell, in repo.json's region (${JSON.stringify(calls)})`);
  calls.length = 0;
  login = d.awsLogin(awsSecretCfg, { env: {}, platform: 'linux', run: fake({ which: '/usr/bin/aws', aws: '{"Account":"1"}' }) });
  t.check(login.identity && calls[1] && calls[1].cmd === 'aws' && !calls[1].shell && calls[1].args.includes('eu-west-1'), `doctor AWS: elsewhere it runs directly, in the secret's region (${JSON.stringify(calls)})`);
  calls.length = 0;
  login = d.awsLogin(ec2Cfg, { env: { AGENT_TOOLING_AWS_CLI: 'C:/no/such/aws.cmd' }, platform: 'win32', run: fake({}), exists: () => false });
  t.check(!login.installed && calls.length === 0, 'doctor AWS: AGENT_TOOLING_AWS_CLI names the CLI, and a missing one is never run');
  login = d.awsLogin(ec2Cfg, { env: { AGENT_TOOLING_AWS_CLI: 'C:/tools/aws.cmd' }, platform: 'win32', run: fake({ '"C:/tools/aws.cmd"': '{"Account":"2"}' }), exists: () => true });
  t.check(login.installed && login.identity === '{"Account":"2"}', 'doctor AWS: ...and an existing one is run through the shell, quoted');
  calls.length = 0;
  login = d.awsLogin(ec2Cfg, { env: { AGENT_TOOLING_AWS_CLI: 'aws" & calc & "' }, platform: 'win32', run: fake({}), exists: () => true });
  t.check(!login.installed && calls.length === 0, 'doctor AWS: a CLI path holding a shell character is never run');
  // A region from repo.json is put on the shell line too: only a region-shaped one is used.
  calls.length = 0;
  const injected = { ec2: { region: 'eu-west-1 & calc', targets: { prod: { tier: 'prod' } } } };
  login = d.awsLogin(injected, { env: {}, platform: 'win32', run: fake({ where: 'C:/aws.exe', '"aws"': '{"Account":"1"}' }) });
  const stsLine = calls.find((c) => c.args[0] === 'sts');
  t.check(login.identity && stsLine && !stsLine.args.includes('--region') && !stsLine.args.join(' ').includes('calc'), `doctor AWS: a region holding a shell command never reaches the shell line (${JSON.stringify(calls)})`);
  aws = d.awsLoginProblem(injected, { installed: true, identity: null });
  t.check(aws && !aws[1].includes('calc') && !aws[1].includes('region '), `doctor AWS: ...nor the login hint (${aws})`);
  t.check(d.awsRegion({ ec2: { region: 'x & calc' }, secrets: [{ store: 'AWS Secrets Manager app (eu-west-1)' }] }) === 'eu-west-1' && d.awsRegion({ ec2: { region: 'us-gov-west-1' } }) === 'us-gov-west-1', 'doctor AWS: a bad ec2.region reads as none, so a secret\'s region is used; a real one is kept');
  const has = (...present) => (p) => present.some((x) => p.endsWith(x));
  const inst = d.installsProblem('/r', has('package-lock.json'));
  t.check(inst && inst[0].includes('dependencies not installed') && inst[1].includes('npm ci'), 'doctor installs: a package-lock.json with no node_modules is a TODO: npm ci');
  t.check(d.installsProblem('/r', has('package-lock.json', 'node_modules')) === null && d.installsProblem('/r', has()) === null, 'doctor installs: installed, or no lock file, is fine');

  // A Claude Code cloud session is only a helper: its own short checks (identity, installs), never a laptop's.
  {
    const cHome = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-cloud-'));
    const lines = doctor({}, cHome, { home: cHome, env: { CLAUDE_CODE_REMOTE: 'true' } }).join('\n');
    t.check(/Cloud: /.test(lines) && /helper the laptop session started/.test(lines) && !/Grok: |Cursor: |aws sso login|jira\.js cannot|state repo|scoped/.test(lines), `doctor(): in a cloud session, the identity and a note that the rest stays on the laptop, no laptop check raising a false alarm (${lines.slice(0, 300)})`);
    t.check(!('cloudChecks' in d), 'doctor: no cloud check for a state repo, a token or a scoped SSM key any more');
    fs.rmSync(cHome, { recursive: true, force: true });
  }

  // doctor() itself: a temporary home with Cursor's CLI attribution on, a repo with Jira and no
  // credentials file, then the file with a token that must never be printed.
  const dHome = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-home-'));
  const dRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-repo-'));
  fs.mkdirSync(path.join(dHome, '.cursor'));
  fs.writeFileSync(path.join(dHome, '.cursor', 'cli-config.json'), JSON.stringify(cliOn));
  fs.mkdirSync(path.join(dRepo, '.agent-tooling'));
  fs.writeFileSync(path.join(dRepo, '.agent-tooling', 'repo.json'), JSON.stringify({ schemaVersion: 1, jira: { projectKey: 'EX' } }));
  const run = () => {
    try {
      return doctor({}, dRepo, { home: dHome }).join('\n');
    } catch (e) {
      return `threw: ${e.message}`;
    }
  };
  let text = run();
  t.check(!text.startsWith('threw') && /TODO {2}Cursor CLI: attribution is on/.test(text), `doctor(): Cursor CLI attribution on is a TODO (${text.slice(0, 200)})`);
  t.check(/TODO {2}Jira: jira\.js cannot use .*it does not exist/.test(text) && text.includes('id.atlassian.com/manage-profile/security/api-tokens') && text.includes('chmod 600'), 'doctor(): a Jira repo with no credentials file gets the setup steps');
  const cred = path.join(dHome, d.JIRA_CREDENTIALS);
  fs.mkdirSync(path.dirname(cred), { recursive: true });
  fs.writeFileSync(cred, good, { mode: 0o600 });
  text = run();
  t.check(/ok {4}Jira: .* is set up for jira\.js deletes/.test(text) && !text.includes(SECRET), 'doctor(): a complete credentials file is ok, and its token is never printed');
  fs.writeFileSync(cred, `{ "token": "${SECRET}" `, { mode: 0o600 });
  text = run();
  t.check(text.includes('it is not valid JSON') && !text.includes(SECRET), 'doctor(): nor is it when the file is broken');
  fs.writeFileSync(path.join(dRepo, '.agent-tooling', 'repo.json'), JSON.stringify({ schemaVersion: 1, jira: null }));
  t.check(!run().includes('Jira'), 'doctor(): a repo without Jira gets no Jira line');

  // The identity check end to end, in a git repo: only the unknown email of the developer's own
  // commits is named, and a namesake's commits by another name are not read.
  const gRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-git-'));
  git(gRepo, 'init', '-q', '-b', 'main');
  git(gRepo, 'config', 'user.name', 'Doctor Test');
  git(gRepo, 'config', 'user.email', 'dev@example.invalid');
  git(gRepo, 'commit', '-q', '--allow-empty', '--author=Doctor Test <dev@example.invalid>', '-m', 'mine\n\nCo-authored-by: Pal <pal@example.invalid>');
  git(gRepo, 'commit', '-q', '--allow-empty', '--author=Doctor Test <old@laptop.invalid>', '-m', 'mine, older laptop');
  git(gRepo, 'commit', '-q', '--allow-empty', '--author=Doctor Tester <other@example.invalid>', '-m', 'a namesake');
  const iText = doctor({ upstream: true, assetsDir: path.join(ROOT, 'assets') }, gRepo, { home: dHome }).join('\n');
  t.check(/TODO {2}git: your recent commits as Doctor Test carry old@laptop\.invalid,/.test(iText) && iText.includes('git config --global --add agent.identity old@laptop.invalid') && iText.includes('Only for an address that is yours'), `doctor(): an unknown email on your own commits is a TODO with the alias command (${iText.slice(-600)})`);
  t.check(!/carry[^\n]*(dev@|pal@|other@)/.test(iText), 'doctor(): your own email, a co-author and a namesake are not named');
  fs.rmSync(gRepo, { recursive: true, force: true });
  fs.rmSync(dRepo, { recursive: true, force: true });
  fs.rmSync(dHome, { recursive: true, force: true });
}

// The workflow template: values and sections per repo, and a broken template is an error, never a gap.
{
  const fixtureCfg = (f) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', f, '.agent-tooling', 'repo.json'), 'utf8'));
  const two = workflowText(fixtureCfg('two-tier'));
  const one = workflowText(fixtureCfg('single-flow'));
  t.check(two.includes('## Back-merge after a promotion') && !one.includes('Back-merge after a promotion'), 'workflow: only a two-tier repo gets the back-merge');
  t.check([two, one].every((w) => w.includes('gh pr merge <n> --merge --match-head-commit <head sha>') && w.includes('into `main` too') && w.includes('productionDeploysOnMerge')), 'workflow: agents merge under the rule in every repo, into production too, asking once where that deploys it');
  t.check([two, one].every((w) => w.includes('When the developer says the approval is in, rerun') && w.includes("the guard's\nprompt is that one ask")), 'workflow: an approval the developer relays is merged without asking again; the guard prompt is the only ask');
  t.check([two, one].every((w) => w.includes("with `tasks` ticked, every task the developer names is kept moving to Done on this session's own") && w.includes('`.agent-tooling/state/tasks/<session id>.json`') && w.includes('with `jira` ticked') && !/main session|focused session|session\.js/.test(w)), 'workflow: the task list and Jira point at their features, one list per session, with no main or focused session');
  t.check(two.includes('`Waiting: promotion to main`') && !one.includes('Waiting: promotion to'), 'workflow: only a two-tier repo waits for the promotion');
  t.check([two, one].every((w) => w.includes('With `ship` ticked, nobody needs to say "make a PR"') && w.includes('holds only with `ship` ticked') && w.includes('says to "hold"') && !w.includes('opening a PR: an explicit go-ahead')), 'workflow: PRs open themselves once ready, and "hold" keeps a task off one');
  t.check([[two, 'Dev'], [one, 'main']].every(([w, base]) => w.includes(`gh pr create --base ${base} --head wt/<run>/pr`) && w.includes('**One combined PR per repo,** by default') && w.includes('**Every task in its own worktree,**') && !/working branch/i.test(w)), 'workflow: every task in a worktree, one combined PR from the run\'s combined branch, no working branch');
  t.check([two, one].every((w) => w.includes('/deep-research <question>') && w.includes('**Size research by what the answer is for**')), 'workflow: research is sized by what it is for, /deep-research handed to the developer');
  t.check(two.includes('`bug-workflow` skill (Jira `EX`)') && !one.includes('bug-workflow'), 'workflow: the bug-workflow exemption only where Jira is set');
  t.check(!/\{\{|<!--/.test(two) && !/\{\{|<!--/.test(one), 'workflow: no template syntax survives a render');
  t.check(!/[\u2014\u2013]/.test(two) && !/[\u2014\u2013]/.test(one), 'workflow: no em or en dashes');
  t.check(two.includes('## 5. Ship') && two.includes('### Pre-PR sync') && two.includes('## Running commands on EC2 (SSM)'), 'workflow: the headings the guards and AGENTS.md cite stay put');
  const twoPaths = fixtureCfg('two-tier');
  twoPaths.checks.packages.shared.paths = ['apps/', 'packages/', 'libs/'];
  t.check(workflowText(twoPaths).includes('**shared**, when `apps/`, `packages/` or `libs/` changed:'), 'workflow: a check runs when any one of its paths changed, so they read as alternatives');
  const noOpenspec = workflowText({ ...fixtureCfg('two-tier'), workflow: { openspec: false } });
  t.check(!noOpenspec.includes('OpenSpec') && !noOpenspec.includes('openspec'), 'workflow: a repo without OpenSpec gets no OpenSpec steps');
  const { values } = require('../lib/workflow.js');
  const throws = (tpl) => {
    try {
      renderTemplate(tpl, values(fixtureCfg('two-tier')));
      return false;
    } catch {
      return true;
    }
  };
  t.check(throws('<!-- if:noSuchFlag -->\nx\n<!-- endif -->') && throws('{{noSuchValue}}') && throws('<!-- if:twoTier -->\nx') && throws('x\n<!-- endif -->'), 'workflow: an unknown flag or value, or an unbalanced section, is an error');

  // The policy block is the same text in every repo; the facts differ.
  const blocksOf = (f) => {
    const cfg = fixtureCfg(f);
    const [policy, facts] = agentsBlocks(cfg, ROOT);
    return { policy: policy.body, facts: facts.body };
  };
  t.check(blocksOf('two-tier').policy === blocksOf('single-flow').policy && blocksOf('two-tier').facts !== blocksOf('single-flow').facts, 'AGENTS.md: the policy is byte-identical across repos, the facts are not');
  t.check(!/[\u2014\u2013]/.test(blocksOf('two-tier').policy) && !/\{\{|<!--/.test(blocksOf('two-tier').policy + blocksOf('single-flow').facts), 'AGENTS.md: no em dashes and no template syntax in the blocks');
  t.check(blocksOf('single-flow').facts.includes('the agent merges each PR once it is ready') && blocksOf('two-tier').facts.includes('`Dev` is promoted to `main`'), 'AGENTS.md: the facts state each branch flow');
  {
    const cfg = fixtureCfg('two-tier');
    const held = { ...cfg, jira: { ...cfg.jira, onHoldStatus: 'Pending' } };
    const facts = agentsBlocks(held, ROOT)[1].body;
    const wf = renderWorkflow(held, ROOT).content;
    t.check(facts.includes('On-hold status `Pending`: only people move an issue there') && !blocksOf('two-tier').facts.includes('On-hold'), 'AGENTS.md: the facts name the on-hold status only when repo.json sets it');
    t.check(wf.includes('statusCategory = "In Progress" AND status != "Pending" AND') && wf.includes('on-hold status `Pending`') && !renderWorkflow(cfg, ROOT).content.includes('on-hold'), 'workflow: the In Progress parents search leaves the on-hold status out, and the rule shows, only when it is set');
    const quoted = renderWorkflow({ ...cfg, jira: { ...cfg.jira, onHoldStatus: 'On "hold" \\ x' } }, ROOT).content;
    t.check(quoted.includes('AND status != "On \\"hold\\" \\\\ x" AND'), 'workflow: the on-hold status is escaped as a JQL string (double quotes and backslashes)');
  }
  // First placement: the policy goes below the file's title, the facts right after the policy.
  {
    const placed = blocksLib.upsert(blocksLib.upsert('# Title\n\nIntro.\n', 'markdown', 'policy', 'P', { position: 'top' }), 'markdown', 'repo-facts', 'F', { after: 'policy' });
    t.check(/^# Title\n\n<!-- agent-tooling:begin policy -->\n<!-- prettier-ignore-start -->\nP\n\n<!-- prettier-ignore-end -->\n<!-- agent-tooling:end policy -->\n\n<!-- agent-tooling:begin repo-facts -->[\s\S]*<!-- agent-tooling:end repo-facts -->\n\nIntro\.\n$/.test(placed), `AGENTS.md: first placement below the title, facts after the policy (${JSON.stringify(placed)})`);
    t.check(blocksLib.read(placed, 'markdown', 'policy') === 'P', 'blocks: reading a markdown block leaves out the Prettier markers');
    // A body ending in a list: without a blank line, Prettier reads the range end as part of the last
    // list item and indents it with the block's end marker, and check then fails (found adopting a repo).
    const listy = blocksLib.upsert('# T\n', 'markdown', 'repo-facts', '## Facts\n\n- one\n- two', {});
    t.check(listy.includes('- two\n\n<!-- prettier-ignore-end -->\n<!-- agent-tooling:end repo-facts -->'), `blocks: a blank line always precedes the Prettier range end (${JSON.stringify(listy)})`);
    const oldForm = '# T\n\n<!-- agent-tooling:begin x -->\n<!-- prettier-ignore-start -->\n- a\n<!-- prettier-ignore-end -->\n<!-- agent-tooling:end x -->\n';
    t.check(blocksLib.read(oldForm, 'markdown', 'x') === '- a' && blocksLib.upsert(oldForm, 'markdown', 'x', '- a', {}).includes('- a\n\n<!-- prettier-ignore-end -->'), 'blocks: a block in the old form still reads, and the next render adds the blank line');
    // A file that opens with another tool's managed region (next dev writes one into AGENTS.md, with
    // its own `# ` heading inside): the block goes above it, never inside it (dry adoption, 2026-10-07).
    const nextjs = '<!-- BEGIN:nextjs-agent-rules -->\n# This is NOT the Next.js you know\n\nRead the docs.\n<!-- END:nextjs-agent-rules -->\n\n# Our repo\n';
    const above = blocksLib.upsert(nextjs, 'markdown', 'policy', 'P', { position: 'top' });
    t.check(above.startsWith('<!-- agent-tooling:begin policy -->') && above.includes('<!-- agent-tooling:end policy -->\n\n<!-- BEGIN:nextjs-agent-rules -->\n# This is NOT the Next.js you know\n\nRead the docs.\n<!-- END:nextjs-agent-rules -->'), `blocks: never inside another tool's region at the top of the file (${JSON.stringify(above.slice(0, 160))})`);
  }

  // bug-workflow: rendered with the repo's Jira values, only where Jira is set and not excluded.
  const bug = (jira, extra = {}) => renderBugWorkflow({ ...fixtureCfg('two-tier'), jira, ...extra }, ROOT).content;
  const withReview = bug({ projectKey: 'EX', bugIssueType: 'Error', reviewStatus: 'In Review' });
  const without = bug({ projectKey: 'EX' });
  t.check(withReview.includes('move the ticket to In Review') || withReview.includes('### 7. Link the PR back to Jira, and move the ticket to In Review'), 'bug-workflow: a review status gets its own transition step');
  t.check(withReview.includes('issue type **`Error`**') && without.includes('issue type **`Bug`**'), 'bug-workflow: the issue type comes from repo.json, Bug by default');
  t.check(without.includes('stays in **In Progress**') && !without.includes('In Review'), 'bug-workflow: without a review status the ticket stays In Progress');
  t.check(frontmatterProblems('SKILL.md', withReview).length === 0 && withReview.startsWith('---\nname: bug-workflow\n'), 'bug-workflow: its frontmatter is readable by every tool');
  t.check(!/[\u2014\u2013]/.test(withReview) && !/audit/i.test(withReview) && !/Composer/.test(withReview), 'bug-workflow: no em dashes, no audit checkpoint, no single-tool driver');
  t.check(withReview.includes('gh pr merge <n> --squash --delete-branch --match-head-commit <head sha>') && withReview.includes('gh pr create --base Dev --head <that branch>'), 'bug-workflow: the agent merges under the rule, and names the PR head');
  // Its own worktree, never the main checkout, and the PR into the integration branch (production
  // where there is none), never "the branch you are on".
  const single = bug({ projectKey: 'EX' }, { branches: { production: 'main', integration: null } });
  t.check(without.includes('node .claude/scripts/worktree.js new-run') && without.includes('node .claude/scripts/worktree.js add <run> fix') && !/git switch -c|working branch/.test(without), 'bug-workflow: the fix gets its own worktree');
  t.check(single.includes('gh pr create --base main --head') && single.includes('production branch (it has no integration branch)'), 'bug-workflow: without an integration branch the PR goes into production');
  t.check(wantsBugWorkflow(fixtureCfg('two-tier')) && !wantsBugWorkflow(fixtureCfg('single-flow')) && !wantsBugWorkflow({ ...fixtureCfg('two-tier'), skills: { exclude: ['bug-workflow'] } }), 'bug-workflow: installed only with Jira, unless excluded');
}

// The new repo.json fields.
{
  const base = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'two-tier', '.agent-tooling', 'repo.json'), 'utf8'));
  const known = { knownTools: ['claude', 'cursor', 'grok'], knownServers: ['supabase', 'chrome-devtools', 'atlassian'] };
  const withChecks = (packages, extra = {}) => validate({ ...base, checks: { packages, ...extra } }, known);
  t.check(validate(base, known).length === 0, 'checks: the two-tier fixture, with its checks, validates');
  t.check(withChecks({ a: { verify: ['cd x && npm test'] } }).some((p) => p.includes('chains commands')), 'checks: a chained command is refused (PowerShell 5.1 rejects &&)');
  t.check(withChecks({ a: { verify: ['npm test'], needs: ['b'] } }).some((p) => p.includes('"b" is not another package')), 'checks: needs must name another package');
  t.check(withChecks({ a: { verify: [] } }).some((p) => p.includes('non-empty list')), 'checks: verify is required');
  t.check(withChecks({ a: { verify: [{ run: 'npm test', cwd: '../elsewhere' }] } }).some((p) => p.includes('cwd must be a repo-relative')), 'checks: a cwd outside the repo is refused');
  t.check(withChecks({ a: { verify: ['npm test'], quik: ['x'] } }).some((p) => p.includes('unknown key "quik"')), 'checks: a misspelt key is refused');
  t.check(withChecks({ a: { verify: ['npm test'] } }, { run: { command: 'npm run dev; npm run x' } }).some((p) => p.includes('checks.run.command')), 'checks: the run command is one command');
  t.check(validate({ ...base, workflow: { passes: [] } }, known).some((p) => p.includes('workflow.passes')), 'workflow: passes must list something');
  t.check(validate({ ...base, jira: { projectKey: 'EX', bugIssueType: 'Bug', reviewStatus: 'In Review' } }, known).length === 0 && validate({ ...base, jira: { projectKey: 'EX', bugType: 'Bug' } }, known).some((p) => p.includes('unknown key "bugType"')), 'jira: bugIssueType and reviewStatus are known; a misspelt key is refused');
  t.check(validate({ ...base, jira: { projectKey: 'EX', onHoldStatus: 'Pending' } }, known).length === 0 && [' ', '', 7, null].every((s) => validate({ ...base, jira: { projectKey: 'EX', onHoldStatus: s } }, known).some((p) => p.includes('"jira.onHoldStatus" must be the name Jira uses'))), 'jira: onHoldStatus takes a status name, and an empty or non-string value is refused');
  t.check(validate({ ...base, mcp: { servers: ['supabase'] } }, known).some((p) => p.includes('needs "atlassian"')), 'jira: Jira without the Atlassian MCP server is refused (bug-workflow could not work)');

  // productionWorkflows (PR 3b): the generator and the guards' runtime reader agree on every sample.
  const runtime = require('../assets/.claude/hooks/lib/repo-config.js');
  const withList = (list) => validate({ ...base, productionWorkflows: list }, known);
  const runtimeRefuses = (list) => runtime.validate({ schemaVersion: 1, branches: { production: 'main' }, productionWorkflows: list }).length > 0;
  for (const good of [[], ['deploy-production.yml'], ['rollback.yaml', 'Terraform.yml']]) {
    t.check(withList(good).length === 0 && !runtimeRefuses(good), `productionWorkflows ${JSON.stringify(good)} validates, in the generator and at run time`);
  }
  for (const bad of [['deploy'], ['ci/deploy.yml'], 'deploy.yml', ['.hidden.yml'], [7], [null]]) {
    t.check(withList(bad).some((p) => p.includes('productionWorkflows')) && runtimeRefuses(bad), `productionWorkflows ${JSON.stringify(bad)} is refused, in the generator and at run time`);
  }
  t.check(withList(['deploy.yml', 'Deploy.yml']).some((p) => p.includes('more than once')), 'productionWorkflows: a name listed twice is refused');
  // jira.site: jira.js sends the developer's token there, so only an Atlassian site.
  const withSite = (site) => validate({ ...base, jira: { projectKey: 'EX', site } }, known);
  for (const good of ['https://example.atlassian.net', 'https://example-co.atlassian.net/', 'https://Example.atlassian.net']) {
    t.check(withSite(good).length === 0, `jira.site ${good} validates`);
  }
  for (const bad of ['http://example.atlassian.net', 'https://example.com', 'https://example.atlassian.net.evil.example', 'https://evilatlassian.net', 'https://a.b.atlassian.net', 'https://example.atlassian.net/jira', 'https://user@example.atlassian.net', 'https://example.atlassian.net:8443', 7]) {
    t.check(withSite(bad).some((p) => p.includes('jira.site')), `jira.site ${JSON.stringify(bad)} is refused`);
  }
  // jira.epics, jira.sprintField and branches.productionDeploysOnMerge: the generator and the guards'
  // runtime reader agree.
  const rtJira = (jira) => runtime.validate({ schemaVersion: 1, branches: { production: 'main' }, jira });
  const withJira = (extra) => validate({ ...base, jira: { projectKey: 'EX', ...extra } }, known);
  for (const good of [{ epics: [{ key: 'EX-1', name: 'App' }] }, { epics: [] }, { sprintField: 'customfield_10020' }]) {
    t.check(withJira(good).length === 0 && rtJira({ projectKey: 'EX', ...good }).length === 0, `jira ${JSON.stringify(good)} validates, in the generator and at run time`);
  }
  for (const bad of [{ epics: [{ key: 'ex-1', name: 'App' }] }, { epics: [{ key: 'EX-1' }] }, { epics: 'EX-1' }, { sprintField: 'Sprint' }, { sprintField: 10020 }]) {
    t.check(withJira(bad).some((p) => p.includes('jira.')) && rtJira({ projectKey: 'EX', ...bad }).length > 0, `jira ${JSON.stringify(bad)} is refused, in the generator and at run time`);
  }
  t.check(withJira({ epics: [{ key: 'EX-1', name: 'App' }, { key: 'EX-1', name: 'Other' }] }).some((p) => p.includes('more than once')), 'jira.epics: an epic listed twice is refused');
  const withDeploy = (v) => validate({ ...base, branches: { ...base.branches, productionDeploysOnMerge: v } }, known);
  const rtDeploy = (v) => runtime.validate({ schemaVersion: 1, branches: { production: 'main', productionDeploysOnMerge: v } });
  t.check(withDeploy(true).length === 0 && withDeploy(false).length === 0 && rtDeploy(true).length === 0, 'branches.productionDeploysOnMerge true or false validates');
  t.check(withDeploy('yes').some((p) => p.includes('productionDeploysOnMerge')) && rtDeploy('yes').length > 0, 'branches.productionDeploysOnMerge "yes" is refused, in the generator and at run time');
}

// The doctor's notes on repo.json defaults that change what an agent does.
{
  const d = require('../lib/doctor.js');
  const notes = (cfg) => d.repoConfigNotes(cfg).join('\n');
  t.check(/no jira\.epics/.test(notes({ jira: { projectKey: 'EX' }, branches: { production: 'main' } })) && /no jira\.sprintField/.test(notes({ jira: { projectKey: 'EX' } })), 'doctor: Jira with no epics or no sprint field is a note');
  t.check(!/jira\./.test(notes({ jira: { projectKey: 'EX', epics: [{ key: 'EX-1', name: 'App' }], sprintField: 'customfield_1' } })) && !/jira\./.test(notes({ jira: null })), 'doctor: ...and nothing when both are set, or there is no Jira');
  t.check(/deploys nothing, so an agent merges there without asking .*; if the merge itself deploys production, set branches.productionDeploysOnMerge to true \(a build on merge that a separate dispatch promotes stays false\)/.test(notes({ branches: { production: 'main' } })) && /into main deploys production \(branches\.productionDeploysOnMerge is true\), so an agent's merge there asks once/.test(notes({ branches: { production: 'main', productionDeploysOnMerge: true } })), 'doctor: whether a merge into production deploys it, by branches.productionDeploysOnMerge');
}

// Config validation catches the typos that would change what a guard allows.
const ok = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'two-tier', '.agent-tooling', 'repo.json'), 'utf8'));
const known = { knownTools: ['claude', 'cursor', 'grok'], knownServers: ['supabase', 'chrome-devtools', 'atlassian'] };
t.check(validate(ok, known).length === 0, 'the two-tier fixture validates');
t.check(validate({ ...ok, branchez: {} }, known).some((p) => p.includes('unknown key "branchez"')), 'an unknown top-level key is an error');
t.check(validate({ ...ok, ec2: { targets: { prod: { tier: 'production', filters: [] } } } }, known).some((p) => p.includes('tier')), 'a tier outside prod/staging/dev is an error');
t.check(validate({ ...ok, ec2: { targets: { prod: { tier: 'prod' } } } }, known).some((p) => p.includes('exactly one')), 'a target with no way to resolve it is an error');
// The local targets file is gitignored by path and read from the repo root (CodeRabbit, PR #1 round 1).
const withLocal = (f) => validate({ ...ok, ec2: { region: 'eu-west-1', localTargetsFile: f, targets: { staging: { tier: 'staging', local: true } } } }, known);
t.check(withLocal('.claude/scripts/ssm-targets.json').length === 0, 'a repo-relative localTargetsFile is fine');
for (const bad of ['', '/etc/targets.json', 'C:\\targets.json', 'c:/targets.json', '../targets.json', 'a/../../targets.json']) {
  t.check(withLocal(bad).some((p) => p.includes('localTargetsFile')), `localTargetsFile ${JSON.stringify(bad)} is refused`);
}
t.check(validate({ ...ok, claude: { settings: { permissions: {} } } }, known).some((p) => p.includes('generated')), 'passing generated keys through is an error');
t.check(validate({ ...ok, claude: { settings: { autoCompactWindow: 500000 } } }, known).some((p) => p.includes('autoCompactWindow') && p.includes('generated')), 'passing autoCompactWindow through is an error (the autopilot range sets it)');
t.check(validate({ ...ok, claude: { settings: { attribution: { commit: 'x' } } } }, known).some((p) => p.includes('attribution') && p.includes('generated')), 'passing attribution through is an error (no AI attribution, ever)');
t.check(validate({ ...ok, tools: ['claude', 'vscode'] }, known).some((p) => p.includes('no adapter')), 'an unknown tool is an error');
// The context autopilot's range (claude.compaction).
const withRange = (compaction) => validate({ ...ok, claude: { compaction } }, known);
t.check(withRange({ start: 600000, deadline: 700000 }).length === 0, 'compaction: a range validates');
t.check(withRange({ start: 700000, deadline: 700000 }).some((p) => p.includes('above "start"')), 'compaction: the deadline must be above the start');
t.check(withRange({ start: 90000, deadline: 150000 }).some((p) => p.includes('at least 100000')), 'compaction: a start below 100k is refused');
t.check(withRange({ start: 970000, deadline: 980000 }).some((p) => p.includes('at most 967000')), 'compaction: a start the 1M window cannot reach is refused');
t.check(withRange({ start: 800000, deadline: 995000 }).some((p) => p.includes('990000')), 'compaction: a deadline at the 1M limit is refused');
t.check(withRange({ start: 800000, deadline: 900000, window: 1 }).some((p) => p.includes('unknown key "claude.compaction.window"')), 'compaction: an unknown key is refused');
t.check(withRange({ start: '800k', deadline: 900000 }).some((p) => p.includes('whole numbers')), 'compaction: a number given as text is refused');
t.check(withRange('800000-900000').some((p) => p.includes('must be an object')), 'compaction: a range given as text is refused');
t.check(validate({ ...ok, claude: { compacton: {} } }, known).some((p) => p.includes('unknown key "claude.compacton"')), 'claude: a misspelt key is refused');
{
  const { claudeCompactionProblems } = require('../lib/doctor.js');
  const none = claudeCompactionProblems({});
  t.check(none.todos.length === 0 && none.notes.length === 0, 'doctor: automatic compaction on and no override: nothing to say');
  t.check(claudeCompactionProblems({ userSettings: { autoCompactEnabled: false } }).todos.some(([what]) => /compaction is off.*autopilot cannot run/.test(what)), 'doctor: auto-compaction switched off is a TODO');
  t.check(claudeCompactionProblems({ localSettings: { autoCompactEnabled: false } }).todos.some(([what]) => what.includes('settings.local.json')), 'doctor: ...in the repo-local settings too');
  t.check(claudeCompactionProblems({ env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '600k' } }).notes.some((n) => n.includes('600k')), "doctor: a developer's window variable is a note");
  t.check(claudeCompactionProblems({ userSettings: { modelSettings: { 'claude-opus-5-5': { autoCompactWindow: 500000 } } } }).notes.some((n) => n.includes('claude-opus-5-5: 500000')), "doctor: a developer's /autocompact window is a note");
}
{
  // Amendment 24 (O2) and 27: both engines, and the developer's own overrides, are notes.
  const { claudeEngineNotes, claudeOverrideNotes, activeEngineVersion, claudeWorkflowProblems, appUpdatePath } = require('../lib/doctor.js');
  t.check(claudeEngineNotes({ cliVersion: '2.1.296 (Claude Code)', env: { AI_AGENT: 'claude-code/2.1.309/desktop' }, platform: 'win32' }).some((n) => n.includes('2.1.296') && n.includes('2.1.309') && n.includes('Check for Updates')), 'doctor: two different engine versions are named, with the app update path');
  t.check(claudeEngineNotes({ cliVersion: '2.1.296 (Claude Code)', env: { AI_AGENT: 'claude-code_2-1-309_agent' } }).some((n) => n.includes('2.1.296') && n.includes('2.1.309')), "doctor: the app's hyphenated AI_AGENT version is read too");
  t.check(activeEngineVersion('2.1.296 (Claude Code)', { AI_AGENT: 'claude-code_2-1-280_agent' }) === '2.1.280' && claudeWorkflowProblems({ version: activeEngineVersion('2.1.296 (Claude Code)', { AI_AGENT: 'claude-code_2-1-280_agent' }) }).length === 1 && activeEngineVersion('2.1.296 (Claude Code)', {}) === '2.1.296 (Claude Code)', "doctor: the version checks judge the app's engine when the session runs in it, else the terminal's");
  t.check(claudeEngineNotes({ cliVersion: '2.1.309 (Claude Code)', env: { AI_AGENT: 'claude-code/2.1.309/desktop' } }).length === 0, 'doctor: equal engine versions need no note');
  t.check(claudeEngineNotes({ cliVersion: '2.1.296', env: { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' } }).some((n) => n.includes('desktop app')), 'doctor: inside the app with no version passed, it still says so');
  t.check(claudeEngineNotes({ cliVersion: '2.1.296', env: {} }).length === 0, 'doctor: terminal only, no note');
  t.check(claudeOverrideNotes({ userSettings: { model: 'opus' } }).some((n) => n.includes('sets model "opus"')), "doctor: the developer's own model is a note");
  t.check(claudeOverrideNotes({ localSettings: { autoCompactWindow: 800000 } }).some((n) => n.includes('replaces this repo')), "doctor: the developer's own compaction window in settings.local.json is a note");
  t.check(claudeOverrideNotes({ userSettings: { autoCompactWindow: 800000 } }).length === 0, "doctor: a window in ~/.claude/settings.json is no note (the repo's settings.json outranks it)");
  t.check(claudeOverrideNotes({ env: { CLAUDE_CODE_SUBAGENT_MODEL: 'opus' } }).length === 0 && claudeOverrideNotes({ localSettings: { env: { CLAUDE_CODE_SUBAGENT_MODEL: 'opus' } } }).length === 0, 'doctor: CLAUDE_CODE_SUBAGENT_MODEL alone is only a default (the agent files win), so no note');
  t.check(claudeOverrideNotes({ env: { CLAUDE_CODE_SUBAGENT_MODEL: 'opus', CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1' } }).some((n) => n.includes('every helper on CLAUDE_CODE_SUBAGENT_MODEL (opus)')) && claudeOverrideNotes({ localSettings: { env: { CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1' } } }).some((n) => n.includes("the main session's model")), 'doctor: CLAUDE_CODE_SUBAGENT_MODEL_FORCE is the note, naming the forced model or the main session\'s');
  t.check(claudeOverrideNotes({ userSettings: {}, env: {} }).length === 0, 'doctor: no overrides, no note');
  t.check(claudeOverrideNotes({ localSettings: { env: { CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '0' } }, userSettings: { env: { CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1' } } }).length === 0, 'doctor: a local FORCE of 0 outranks a user FORCE of 1, so no note');
  t.check(claudeOverrideNotes({ projectSettings: { env: { CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1' } } }).some((n) => n.includes('(.claude/settings.json)')), "doctor: a FORCE set only in the project's settings.json is the note");
  t.check(claudeOverrideNotes({ projectSettings: { env: { ANTHROPIC_MODEL: 'opus' } } }).some((n) => n.startsWith('Claude Code: .claude/settings.json sets ANTHROPIC_MODEL=opus')), "doctor: an ANTHROPIC_MODEL set only in the project's settings.json is a note");
  t.check(activeEngineVersion('2.1.296 (Claude Code)', { AI_AGENT: 'cursor_2-1-280_agent' }) === '2.1.296 (Claude Code)' && claudeEngineNotes({ cliVersion: '2.1.296', env: { AI_AGENT: 'cursor_2-1-280_agent' } }).length === 0, "doctor: an AI_AGENT without Claude Code's prefix is never read as its engine");
  t.check(appUpdatePath('darwin') === 'Claude > Check for Updates' && appUpdatePath('win32') === 'Help > Check for Updates' && claudeEngineNotes({ cliVersion: '2.1.296', env: { AI_AGENT: 'claude-code_2-1-309_agent' }, platform: 'darwin' }).some((n) => n.includes('Claude > Check for Updates')), "doctor: the app's update menu is Claude on macOS and Help on Windows");
  t.check(appUpdatePath('linux') === 'sudo apt update && sudo apt upgrade' && claudeEngineNotes({ cliVersion: '2.1.296', env: { AI_AGENT: 'claude-code_2-1-309_agent' }, platform: 'linux' }).some((n) => n.includes('desktop app: sudo apt update && sudo apt upgrade')), "doctor: on Linux the app updates with the system's packages, not a menu");
}
// doctor() itself judges the AGENTS.md and workflow versions by the engine the session runs on: a
// stubbed terminal `claude` at 2.1.299 passes both, the app's AI_AGENT at 2.1.280 fails both. The
// app's AI_AGENT comes from the injected env: the process's own (2.1.309, which would pass) is ignored.
{
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-bin-'));
  const dHome = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-home-'));
  const dRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-repo-'));
  fs.writeFileSync(path.join(bin, 'claude.cmd'), '@echo 2.1.299 (Claude Code)\r\n');
  fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\necho "2.1.299 (Claude Code)"\n', { mode: 0o755 });
  const saved = { PATH: process.env.PATH, AI_AGENT: process.env.AI_AGENT };
  let text = '';
  try {
    process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
    process.env.AI_AGENT = 'claude-code_2-1-309_agent';
    text = doctor({}, dRepo, { home: dHome, env: { ...process.env, AI_AGENT: 'claude-code_2-1-280_agent' } }).join('\n');
  } catch (e) {
    text = `threw: ${e.message}`;
  } finally {
    process.env.PATH = saved.PATH;
    if (saved.AI_AGENT === undefined) delete process.env.AI_AGENT;
    else process.env.AI_AGENT = saved.AI_AGENT;
  }
  t.check(/TODO {2}Claude Code 2\.1\.280 does not read AGENTS\.md/.test(text) && /TODO {2}Claude Code 2\.1\.280 has no workflows/.test(text) && text.includes('the terminal runs 2.1.299'), `doctor(): the AGENTS.md and workflow checks use the app's engine, not the terminal's (${text.slice(0, 300)})`);
  for (const d of [bin, dHome, dRepo]) fs.rmSync(d, { recursive: true, force: true });
}

// The temp-branch prefixes live in two places (the guards read repo-config.js; the rendered workflow
// and repo facts read lib/workflow.js), so they must never drift apart.
{
  const fromHooks = require('../assets/.claude/hooks/lib/repo-config.js').DEFAULT_TEMP_PREFIXES;
  const fromWorkflow = require('../lib/workflow.js').DEFAULT_TEMP_PREFIXES;
  t.check(JSON.stringify(fromHooks) === JSON.stringify(fromWorkflow), `temp prefixes: repo-config.js and workflow.js list the same defaults (${fromHooks} / ${fromWorkflow})`);
  t.check(['feature/', 'fix/', 'chore/'].every((p) => fromHooks.includes(p)), 'temp prefixes: feature/, fix/ and chore/ are short-lived branches');
}

// EX-766 follow-ups: the lead's suite-lock rule (CO-8) and the reference's known gaps from the other lanes.
{
  const flat = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\s+/g, ' ');
  const section = (text, heading) => (text.split(`## ${heading} `)[1] || '').split(' ## ')[0];
  const checks = section(flat('assets/.claude/agents/lead.md'), 'Checks');
  t.check(/busy lock gives up after 8 minutes with exit 75/.test(checks) && /report that check as not run, never as passed/.test(checks), 'lead.md Checks: a busy suite lock gives up after 8 minutes with exit 75, and the check is reported as not run');
  const gaps = section(flat('docs/REFERENCE.md'), 'Known gaps');
  t.check(gaps.includes('says "skipped"') && gaps.includes('fails closed'), 'reference known gaps: the skip detector counts a summary saying "skipped" as not run (fails closed)');
  t.check(/Task briefs are not hash-bound to the approved plan/.test(gaps) && gaps.includes("plan file's sha256") && gaps.includes('task id'), 'reference known gaps: task briefs are not hash-bound; the guard binds the plan file and the task ids');
  t.check(/quoted local S3 source starting with `<` or `>`/.test(gaps) && gaps.includes('redirection'), 'reference known gaps: a quoted local S3 source starting with < or > reads as a redirection');
}

// The README holds one copy of itself: a replacement string carrying "$`" once pasted the whole file
// into a table row, which only a repeated heading gives away.
{
  const readme = fs.readFileSync(path.join(ROOT, 'docs', 'REFERENCE.md'), 'utf8');
  const seen = new Map();
  for (const h of readme.split(/\r?\n/).filter((l) => /^#{1,2} /.test(l))) seen.set(h, (seen.get(h) || 0) + 1);
  const twice = [...seen].filter(([, n]) => n > 1).map(([h]) => h);
  t.check(twice.length === 0, `reference: no top-level heading appears twice (${twice.join(', ') || 'none'})`);
  t.check(!/`\.\*__createJiraIssue`?#/.test(readme), 'reference: the Jira create guard row is whole');
}

// The Claude adapter keeps a Claude-only hook on Stop next to the open-tasks check (it appends).
{
  const { buildModel } = require('../lib/model.js');
  const catalog = { mcpServers: JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog', 'mcp-servers.json'), 'utf8')), guards: JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog', 'guards.json'), 'utf8')) };
  catalog.guards.claudeHooks = [...catalog.guards.claudeHooks, { script: '.claude/hooks/other-stop.js', events: { Stop: null } }];
  const cfg = require('../assets/.claude/hooks/lib/repo-config.js').withDefaults({ schemaVersion: 1, name: 'Example', branches: { production: 'main' }, mcp: { servers: [] } });
  const model = buildModel(cfg, { catalog, supabaseTools: require('../assets/.claude/hooks/lib/supabase-tools.js') });
  const settings = JSON.parse(require('../adapters/claude.js').render(model).find((f) => f.path === '.claude/settings.json').content);
  const stop = JSON.stringify(settings.hooks.Stop || []);
  t.check(stop.includes('other-stop.js') && stop.includes('check-open-tasks.js'), `claude adapter: a Claude-only Stop hook and the open-tasks check both stay on Stop (${stop})`);
  // repo.json `scripts`: each one's command up to its first flag is pre-approved, and nothing broader.
  const withScripts = buildModel({ ...cfg, scripts: [{ name: 'Email preview', command: 'npm run email:preview -- --to <address>', purpose: 'one preview' }] }, { catalog, supabaseTools: require('../assets/.claude/hooks/lib/supabase-tools.js') });
  const allow = JSON.parse(require('../adapters/claude.js').render(withScripts).find((f) => f.path === '.claude/settings.json').content).permissions.allow;
  t.check(allow.includes('Bash(npm run email:preview:*)') && allow.includes('PowerShell(npm run email:preview:*)') && !allow.some((r) => /^(Bash|PowerShell)\(npm(?: run)?:\*\)$/.test(r)), `scripts: the ready-made script's exact prefix is pre-approved, nothing broader (${allow.filter((r) => r.includes('npm')).join(', ')})`);
  const grokAllow = require('../adapters/grok.js').render(withScripts).find((f) => f.path === '.grok/config.toml').content;
  t.check(grokAllow.includes('"Bash(npm run email:preview:*)"'), 'scripts: Grok pre-approves it too');
  // PRs open themselves: opening one stops at no permission prompt (the PR guard judges each).
  t.check(allow.includes('Bash(gh pr create:*)') && allow.includes('PowerShell(gh pr create:*)') && grokAllow.includes('"Bash(gh pr create:*)"'), 'PRs open themselves: gh pr create is pre-approved in Claude Code and Grok');
  // Sessions message each other unasked (Claude Code only): send_message and the four read-only session
  // tools; starting, interrupting or archiving a session and the scheduled tasks stay asked.
  const sessionTools = ['send_message', 'list_sessions', 'get_session', 'list_events', 'get_event'].map((tool) => `mcp__claude-code-remote__${tool}`);
  t.check(sessionTools.every((r) => allow.includes(r)) && !allow.some((r) => /claude-code-remote__(create_session|archive_session|interrupt_session|\w*trigger|send_later)/.test(r)), `sessions: send_message and the read-only session tools are pre-approved in Claude Code, nothing that starts, stops or schedules (a scheduled message could carry a confirmation code) (${allow.filter((r) => r.includes('claude-code-remote')).join(', ')})`);
  // The cloud helper's flow reaches every repo's AGENTS.md (read from a rendered golden), and none of what
  // only the cloud-as-main design needed (check-ins, the 12-hour takeover, the state repo's token).
  const agentsMd = fs.readFileSync(path.join(__dirname, 'golden', 'two-tier', 'AGENTS.md'), 'utf8').replace(/\s+/g, ' ');
  t.check(/the cloud helper \(Claude Code\)/.test(agentsMd) && /I need the cloud for a bit/.test(agentsMd) && /Status for the laptop session/.test(agentsMd) && /I'm back/.test(agentsMd) && /cloud-helper-brief\.md/.test(agentsMd) && /forwards or relays a one-time code/.test(agentsMd), 'cloud helper: the rendered AGENTS.md carries the four-step flow, the brief and the no-relay rule');
  t.check(/it deletes the cloud session it started/.test(agentsMd) && /it asks the developer to delete it, in one line of its reply/.test(agentsMd), 'cloud helper: on return the laptop deletes the cloud session it started, or asks the developer to');
  // Only a session with nothing left unpushed is deleted: the helper pushes every task branch before
  // its final status, which says so; otherwise the laptop keeps the session and names what is unpushed.
  const brief = fs.readFileSync(path.join(__dirname, '..', 'assets', '.claude', 'templates', 'cloud-helper-brief.md'), 'utf8').replace(/\s+/g, ' ');
  t.check(/tells the helper to push every task branch and post its final status/.test(agentsMd) && /says the helper has stopped and nothing is left unpushed, it deletes the cloud session/.test(agentsMd) && /otherwise it keeps the session and tells the developer what is left unpushed/.test(agentsMd) && /push every task branch first, then post your final status/.test(brief) && /"Nothing left unpushed" or else what is left unpushed/.test(brief), 'cloud helper: the session is deleted only when the final status says nothing is left unpushed, else kept');
  // Every Jira write is the `jira` feature's: the cloud helper's return writes to Jira only with it
  // ticked, a stored issue key or not.
  t.check(/updates Jira \(with `jira` ticked; without it, nothing is written to Jira, even for a task with a stored key\)/.test(agentsMd), 'the cloud return writes to Jira only with `jira` ticked');
  t.check(!/send_later/.test(agentsMd) && !/12 hours/.test(agentsMd) && !/AGENT_STATE_(TOKEN|LOGIN)/.test(agentsMd) && !/scoped key/.test(agentsMd) && !/one-time code there too/.test(agentsMd), 'cloud helper: no check-ins, no 12-hour takeover, no state repo token or scoped key in the rendered AGENTS.md');
  const cursorPerm = require('../adapters/cursor.js').render(withScripts).find((f) => f.path === '.cursor/permissions.json').content;
  t.check(!grokAllow.includes('claude-code-remote') && !cursorPerm.includes('claude-code-remote'), 'sessions: Cursor and Grok, which have no session server, get no such rule');
  // The GitHub PR read runs unasked in Claude Code, and nothing else on that server: a PR reply or a
  // thread resolve (past coderabbit-prompt.js's checks) stays asked. Cursor and Grok get none.
  const onThose = allow.filter((r) => /^mcp__(claude_ai_)?(Slack|Microsoft_365|github)__/.test(r));
  t.check(onThose.join() === 'mcp__github__pull_request_read', `connectors: only the PR read is pre-approved on those servers (${onThose.join(', ')})`);
  t.check(!/Slack|Microsoft_365|pull_request_read/.test(grokAllow + cursorPerm), 'connectors: Cursor and Grok get no such rule');
  // A --read check on any box runs unasked in all three tools (the developer's yes, 2026-11-11), and no
  // production ask rule matches it; the production form without --read still meets its ask rule.
  const READ_RULE = 'node .claude/scripts/ssm-run.js --read';
  const t2 = buildModel({ ...cfg, ec2: { region: 'eu-west-1', targets: { prod: { tier: 'prod', filters: ['Name=tag:Name,Values=p'] }, host: { tier: 'prod', filters: ['Name=tag:Name,Values=h'] }, staging: { tier: 'staging', filters: ['Name=tag:Name,Values=s'] } } } }, { catalog, supabaseTools: require('../assets/.claude/hooks/lib/supabase-tools.js') });
  const ec2Perm = JSON.parse(require('../adapters/claude.js').render(t2).find((f) => f.path === '.claude/settings.json').content).permissions;
  const ec2Grok = require('../adapters/grok.js').render(t2).find((f) => f.path === '.grok/config.toml').content;
  const ec2Cursor = JSON.parse(require('../adapters/cursor.js').render(t2).find((f) => f.path === '.cursor/permissions.json').content).autoRun.allow_instructions;
  t.check(ec2Perm.allow.includes(`Bash(${READ_RULE}:*)`) && ec2Perm.allow.includes(`PowerShell(${READ_RULE}:*)`) && !ec2Grok.includes(READ_RULE) && ec2Cursor.some((l) => l.startsWith(`\`${READ_RULE} …\` may run`)), 'ssm-run --read: pre-approved in Claude Code (Bash and PowerShell) and Cursor, not in Grok (no guard ties it to the synced script there)');
  // Claude Code and Grok match a `prefix:*` rule against the start of the command.
  const prefixes = (rules) => rules.map((r) => (/^(?:Bash|PowerShell)\((.*):\*\)$/.exec(r) || [])[1]).filter(Boolean);
  const grokAsk = prefixes([...(/^ask = \[([\s\S]*?)\]/m.exec(ec2Grok) || ['', ''])[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]));
  const matches = (cmd, p) => cmd === p || cmd.startsWith(`${p} `);
  for (const read of [`${READ_RULE} prod "docker ps -a"`, `${READ_RULE} host --wait 60 "docker logs --tail 50 web"`]) {
    const hit = [...prefixes(ec2Perm.ask), ...grokAsk].filter((p) => matches(read, p));
    t.check(hit.length === 0, `ssm-run --read: no production ask rule matches ${read} (${hit.join(', ') || 'none'})`);
  }
  t.check(grokAsk.length > 0 && ['prod', 'host'].every((a) => [prefixes(ec2Perm.ask), grokAsk].every((list) => list.some((p) => matches(`node .claude/scripts/ssm-run.js ${a} "docker ps"`, p)))), `ssm-run: the production form without --read still meets its ask rule in Claude Code and Grok (${grokAsk.join(', ')})`);
  t.check(!allow.some((r) => r.includes('--read')) && !grokAllow.includes('--read'), 'ssm-run --read: a repo with no EC2 targets gets no such rule');
}

// repo.json `secrets` and `scripts`: strictly shaped, one plain command each, rendered into the repo facts.
{
  t.check(validate({ ...ok, secrets: [{ name: 'app', store: 'AWS Secrets Manager (eu-west-1)', purpose: 'the email key' }], scripts: [{ name: 'Preview', command: 'gh workflow run email-preview.yml -f to=<address>', purpose: 'one preview' }] }, known).length === 0, 'secrets and scripts: well-formed lists validate');
  t.check(validate({ ...ok, secrets: [{ name: 'app', store: 'AWS' }] }, known).some((p) => p.includes('"secrets" must list')), 'secrets: a missing field is refused');
  t.check(validate({ ...ok, secrets: [{ name: 'app', store: 'AWS', purpose: 'x', value: 'hunter2' }] }, known).some((p) => p.includes('"secrets" must list')), 'secrets: an unknown field (a value, say) is refused');
  t.check(validate({ ...ok, secrets: [{ name: 'app', store: 'a', purpose: 'x' }, { name: 'App', store: 'b', purpose: 'y' }] }, known).some((p) => p.includes('more than once')), 'secrets: a name listed twice is refused');
  // Each script command's own validation (what its pre-approved prefix may name): test/config.test.js.
  const facts = agentsBlocks({ ...ok, secrets: [{ name: 'app', store: 'AWS Secrets Manager (eu-west-1)', purpose: 'the email key' }], scripts: [{ name: 'Email preview', command: 'npm run email:preview', purpose: 'sends one preview' }] }, ROOT).find((b) => b.id === 'repo-facts').body;
  t.check(facts.includes('- **Secrets:**') && facts.includes('`app`, in AWS Secrets Manager (eu-west-1): the email key.') && facts.includes('**Email preview:** `npm run email:preview`; sends one preview.'), `secrets and scripts render into the repo facts (${facts.slice(-400)})`);
  const plain = agentsBlocks({ ...ok, secrets: undefined, scripts: undefined }, ROOT).find((b) => b.id === 'repo-facts').body;
  t.check(!plain.includes('**Secrets:**') && !plain.includes('Ready-made scripts'), 'with neither list, the repo facts name neither');
}

t.done();
