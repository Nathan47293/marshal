#!/usr/bin/env node
// `sync.js install`: one command puts the toolkit into a repo, as a new user would run it, and running
// it again changes nothing. It does every safe step itself (repo.json, .gitignore, old copies, the sync,
// the scout's and verifier's pins), and stops with one plain step only where a person must decide.
// Then `doctor --fix`: what it now fixes by itself, and the line that says what is left.

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { ROOT, SYNC, counter, git, node, tmpdir } = require('./helpers.js');
const { walk } = require('../lib/fsutil.js');
const { install, gitHolds } = require('../lib/install.js');
const { doctor, FIXABLE } = require('../lib/doctor.js');
const render = require('../lib/render.js');

const t = counter('install');
const ctx = render.toolContext(ROOT);
const noGh = () => null;
const tmp = [];
// Every git call here, the install's own included, runs away from this machine's global and system
// git config (an excludes file, commit signing, core.autocrlf); the doctor case sets its own home.
const gitHome = tmpdir('install-git-home');
tmp.push(gitHome);
fs.writeFileSync(path.join(gitHome, '.gitconfig'), '');
Object.assign(process.env, { GIT_CONFIG_GLOBAL: path.join(gitHome, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1', HOME: gitHome, USERPROFILE: gitHome, XDG_CONFIG_HOME: path.join(gitHome, '.config') });
const repo =(prefix, { commit = true } = {}) => {
  const dir = tmpdir(prefix);
  tmp.push(dir);
  git(dir, 'init', '-q', '-b', 'main');
  if (commit) git(dir, 'commit', '-q', '--allow-empty', '-m', 'root');
  return dir;
};
const write = (dir, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
};
const read = (dir, rel) => fs.readFileSync(path.join(dir, rel), 'utf8');
const exists = (dir, rel) => fs.existsSync(path.join(dir, rel));
const commitAll = (dir, msg = 'x') => {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', msg);
};
const vendoredCheck = (dir) => node([path.join(dir, '.agent-tooling', 'sync.js'), 'check'], { cwd: dir });
// Whether git ignores `rel` (check-ignore exits 1 when it does not, which git() would throw on); any
// other exit is a git failure, never "not ignored".
const ignored = (dir, rel) => {
  const { status } = spawnSync('git', ['check-ignore', '--no-index', '-q', rel], { cwd: dir });
  if (status !== 0 && status !== 1) throw new Error(`git check-ignore ${rel} failed with status ${status}`);
  return status === 0;
};
// Every file's bytes, outside .git: a second run must leave each one exactly as it was.
const snapshot = (dir) => Object.fromEntries(walk(dir, { skip: (rel) => rel === '.git' }).map((f) => [f, crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, f))).digest('hex')]));

try {
  // A new user: a repo with its first commit (as GitHub makes it), the one command, check, and the same
  // command again.
  {
    const dir = repo('install-new');
    let r = node([SYNC, 'install', '--repo', '.'], { cwd: dir });
    t.check(r.status === 0 && r.stdout.includes('Result: installed, and the repo checks clean.'), `a new repo installs in one command (${r.stdout.slice(-600)} ${r.stderr.slice(0, 300)})`);
    const cfg = JSON.parse(read(dir, '.agent-tooling/repo.json'));
    t.check(cfg.branches.production === 'main' && cfg.branches.productionDeploysOnMerge === true, `it writes repo.json, counting a merge into production as a deploy (${JSON.stringify(cfg.branches)})`);
    t.check(['.claude/agents/scout.md', '.claude/agents/verifier.md', '.agent-tooling/lock.json', 'AGENTS.md'].every((f) => exists(dir, f)), 'it writes the starter scout and verifier, the lock and AGENTS.md');
    t.check(r.stdout.includes('Check these settings') && r.stdout.includes('set "productionDeploysOnMerge" to false') && r.stdout.includes('doctor --fix') && r.stdout.includes('no GitHub Actions workflow yet'), 'its report names the settings to check, the doctor and the CI steps, in plain words');
    t.check(vendoredCheck(dir).status === 0, 'the installed repo checks clean');
    t.check(r.stdout.includes('Commit what the install changed') && r.stdout.includes('git switch -c marshal-install') && /git add -- \.agent-tooling \.claude .*AGENTS\.md/.test(r.stdout) && r.stdout.includes('git commit -m "chore: install Marshal"'), `its report says to commit what it changed, with the exact commands (${r.stdout.slice(r.stdout.indexOf('Next:'), r.stdout.indexOf('Next:') + 700)})`);
    t.check(!r.stdout.includes('git push') && r.stdout.includes('no GitHub remote (origin)') && !r.stdout.includes('did not write'), 'with no origin, it names no push, and every new file is the toolkit\'s');
    const before = snapshot(dir);
    r = node([SYNC, 'install', '--repo', dir]);
    t.check(r.status === 0 && r.stdout.includes('nothing new to sync') && r.stdout.includes('Check these settings') && r.stdout.includes('Commit what the install changed') && !r.stdout.includes('did not write'), `running it again syncs nothing new, and until the work is committed it still shows the settings and the commit step, the starters counted as the toolkit's (${r.stdout.slice(0, 700)})`);
    t.check(JSON.stringify(snapshot(dir)) === JSON.stringify(before), 'and changes no file');
    // The printed commands, run as printed, commit everything the install changed.
    const printed = r.stdout.split('\n').map((l) => l.trim()).filter((l) => /^git (switch|add|commit) /.test(l));
    for (const cmd of printed) {
      const args = cmd.slice(4).match(/"[^"]*"|\S+/g).map((a) => a.replace(/^"|"$/g, ''));
      git(dir, ...args);
    }
    t.check(printed.length === 3 && git(dir, 'status', '--porcelain') === '' && git(dir, 'rev-parse', '--abbrev-ref', 'HEAD') === 'marshal-install', `the printed git switch, add and commit leave nothing behind (${printed.join(' | ')} / ${git(dir, 'status', '--porcelain')})`);
    r = node([SYNC, 'install', '--repo', dir]);
    t.check(r.status === 0 && !r.stdout.includes('Check these settings') && !r.stdout.includes('Commit what the install changed') && JSON.stringify(snapshot(dir)) === JSON.stringify(before), `once committed, a run changes nothing and asks for no commit (${r.stdout.slice(0, 500)})`);
  }

  // Not a repository, and a folder inside one: one plain step each, nothing written.
  {
    const plain = tmpdir('install-plain');
    tmp.push(plain);
    let r = install(ctx, plain, { gh: noGh });
    t.check(!r.ok && r.text.includes('is not a git repository') && r.text.includes('git init') && !exists(plain, '.agent-tooling'), `a folder that is not a repository: told to run git init (${r.text.slice(0, 300)})`);
    const dir = repo('install-sub');
    fs.mkdirSync(path.join(dir, 'app'));
    r = install(ctx, path.join(dir, 'app'), { gh: noGh });
    t.check(!r.ok && r.text.includes('top folder') && r.text.includes(`--repo "${path.resolve(git(dir, 'rev-parse', '--show-toplevel'))}"`) && !r.text.includes(`--repo "${path.join(dir, 'app')}"`) && !exists(dir, 'app/.agent-tooling'), `a subfolder: told the exact command for the top folder, not this one again (${r.text.slice(0, 400)})`);
  }

  // A folder that does not exist: said so, not "git is not installed".
  {
    const r = install(ctx, path.join(tmpdir('install-gone'), 'nope'), { gh: noGh });
    t.check(!r.ok && r.text.includes('does not exist, or is not a folder') && !r.text.includes('git is not installed'), `a missing folder is named as missing (${r.text.slice(0, 300)})`);
  }

  // Another clone of the toolkit: refused, nothing written.
  {
    const other = repo('install-otherkit');
    for (const f of ['assets/x', 'templates/agents/x', 'sync.js']) write(other, f, '');
    const r = install(ctx, other, { gh: noGh });
    t.check(!r.ok && r.text.includes('is a copy of the toolkit itself') && !exists(other, '.agent-tooling'), `another toolkit clone is refused (${r.text.slice(0, 300)})`);
  }

  // The toolkit's own folder: refused, with the command to run in the right place. (A stand-in toolkit,
  // so a broken guard could never write into this checkout.)
  {
    const kit = repo('install-kit');
    fs.mkdirSync(path.join(kit, 'assets'));
    const r = install(render.toolContext(kit), kit, { gh: noGh });
    t.check(!r.ok && r.text.includes("is the toolkit's own folder") && r.text.includes('install --repo .') && !r.text.includes('then run the install again') && !exists(kit, '.agent-tooling'), `the toolkit's own folder is refused (${r.text.slice(0, 300)})`);
  }

  // A repo with its own repo.json: kept as it is.
  {
    const dir = repo('install-own');
    write(dir, '.agent-tooling/repo.json', JSON.stringify({ schemaVersion: 1, name: 'mine', branches: { production: 'main', productionDeploysOnMerge: false } }, null, 2));
    commitAll(dir);
    const r = install(ctx, dir, { gh: noGh });
    t.check(r.ok && r.text.includes('kept .agent-tooling/repo.json') && JSON.parse(read(dir, '.agent-tooling/repo.json')).branches.productionDeploysOnMerge === false && !r.text.includes('Check these settings'), `an existing repo.json is kept untouched (${r.text.slice(0, 300)})`);
  }

  // Files the toolkit would replace: replaced when git holds them, otherwise it stops (--adopt overrides).
  {
    const dir = repo('install-adopt');
    write(dir, '.claude/settings.json', '{ "permissions": { "allow": ["Bash(make:*)"] } }\n');
    commitAll(dir);
    let r = install(ctx, dir, { gh: noGh });
    t.check(r.ok && !read(dir, '.claude/settings.json').includes('make:*') && r.text.includes('replaced 1 file') && r.text.includes('replaced 1 file that was not') && r.text.includes('Git keeps the old version: "git diff -- .claude/settings.json" shows what changed'), `a committed file the toolkit owns now is replaced, and named for review (${r.text.slice(0, 600)})`);
    t.check(git(dir, 'show', 'HEAD:.claude/settings.json').includes('make:*'), 'git still holds the old copy');

    // A file git never had may hold keys: copy out, then --adopt (the closing command carries it).
    const loose = repo('install-loose');
    write(loose, '.claude/settings.json', '{ "mine": true }\n');
    r = install(ctx, loose, { gh: noGh });
    t.check(!r.ok && r.text.includes('git does not hold it as it is now: .claude/settings.json') && r.text.includes('git has never had .claude/settings.json, so it may hold keys') && !r.text.includes('git add --') && /install --repo "[^"]+" --adopt$/.test(r.text) && read(loose, '.claude/settings.json').includes('"mine"') && !exists(loose, '.agent-tooling/lock.json'), `an untracked one stops the install before the sync, untouched: copy out, then --adopt (${r.text.slice(0, 900)})`);
    // A tracked file with a change git does not hold: commit it first, on a new branch.
    commitAll(loose, 'settings');
    write(loose, '.claude/settings.json', '{ "mine": "changed" }\n');
    r = install(ctx, loose, { gh: noGh });
    t.check(!r.ok && r.text.includes('Commit it first, on a new branch') && r.text.includes('git switch -c marshal-install') && r.text.includes('git add -- .claude/settings.json') && r.text.includes('git commit -m') && !r.text.includes('--adopt"') && read(loose, '.claude/settings.json').includes('changed'), `a tracked one with a change: the commands that keep a copy (${r.text.slice(0, 900)})`);
    r = install(ctx, loose, { gh: noGh, adopt: true });
    t.check(r.ok && !read(loose, '.claude/settings.json').includes('"mine"') && r.text.includes('With --adopt, no copy was kept of it'), `--adopt replaces it anyway, and says no copy was kept (${r.text.slice(0, 900)})`);

    // A person's own global ignore rule: the shared .gitignore opens the folder, and hides nothing
    // more for everyone else.
    const own = repo('install-own-ignore');
    const excludes = path.join(tmpdir('install-excludes'), 'ignore');
    tmp.push(path.dirname(excludes));
    fs.writeFileSync(excludes, '.claude/\n');
    git(own, 'config', 'core.excludesFile', excludes);
    t.check(ignored(own, '.claude/commands/new.md'), 'before the install, the global rule hides a new file in .claude (the rule is live)');
    r = install(ctx, own, { gh: noGh });
    const ogi = read(own, '.gitignore');
    t.check(r.ok && ogi.includes('!/.claude/') && !ogi.includes('/.claude/*') && r.text.includes('Your own git settings hide the .claude folder'), `a global rule: "!/.claude/" alone, and the person told (${r.text.slice(0, 900)} ${ogi})`);
    git(own, 'config', '--unset', 'core.excludesFile');
    t.check(!ignored(own, '.claude/commands/new.md'), "for everyone else, a new file in .claude is not hidden by the shared .gitignore");

    // A file git ignores may be personal or hold keys: never "commit it", but copy out, then --adopt.
    const hidden = repo('install-hidden');
    write(hidden, '.gitignore', '.claude/*\n');
    write(hidden, '.claude/settings.json', '{ "token": "personal" }\n');
    commitAll(hidden);
    r = install(ctx, hidden, { gh: noGh });
    t.check(!r.ok && r.text.includes('git ignores .claude/settings.json, so it may be personal or hold keys') && !r.text.includes('git add -- .claude/settings.json') && r.text.includes('Then run the install with --adopt') && read(hidden, '.claude/settings.json').includes('personal'), `a gitignored file it would replace: copy out, then --adopt, never commit (${r.text.slice(0, 900)})`);
  }

  // A toolkit file changed by hand since the last sync: put back only when git holds the change.
  {
    const dir = repo('install-handedit');
    install(ctx, dir, { gh: noGh });
    commitAll(dir, 'install');
    const lock = JSON.parse(read(dir, '.agent-tooling/lock.json'));
    const asset = Object.keys(lock.files).find((f) => lock.files[f].kind === 'asset' && f.endsWith('.js'));
    const orig = read(dir, asset);
    write(dir, asset, `${orig}\n// a local tweak\n`);
    let r = install(ctx, dir, { gh: noGh });
    t.check(!r.ok && r.text.includes('put back its own version of 1 file changed by hand') && r.text.includes(`git add -- ${asset}`) && read(dir, asset).includes('a local tweak'), `an uncommitted hand change to a toolkit file stops the install, untouched (${r.text.slice(0, 900)})`);
    commitAll(dir, 'tweak');
    r = install(ctx, dir, { gh: noGh });
    t.check(r.ok && read(dir, asset) === orig && r.text.includes("put back the toolkit's version of 1 file changed by hand") && r.text.includes(`Git keeps the old version: "git diff -- ${asset}" shows`), `a committed one is put back, and named (${r.text.slice(0, 900)})`);
  }

  // A file the toolkit no longer ships, changed by hand: kept without --adopt; with it, deleted and named.
  {
    const dir = repo('install-dropped');
    install(ctx, dir, { gh: noGh });
    commitAll(dir, 'install');
    const plant = () => {
      const lockFile = path.join(dir, '.agent-tooling', 'lock.json');
      const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
      lock.files['docs/gone.md'] = { kind: 'asset', sha256: '0'.repeat(64) };
      fs.writeFileSync(lockFile, `${JSON.stringify(lock, null, 2)}\n`);
      write(dir, 'docs/gone.md', 'changed by hand, never committed\n');
    };
    plant();
    let r = install(ctx, dir, { gh: noGh });
    t.check(r.ok && exists(dir, 'docs/gone.md') && r.text.includes('changed by hand, so kept: docs/gone.md'), `without --adopt it is kept, and named (${r.text.slice(0, 900)})`);
    plant();
    r = install(ctx, dir, { gh: noGh, adopt: true });
    t.check(r.ok && !exists(dir, 'docs/gone.md') && r.text.includes('deleted 1 file the toolkit no longer ships (docs/gone.md)') && r.text.includes('With --adopt, no copy was kept of it'), `with --adopt it is deleted, and the report says no copy was kept (${r.text.slice(0, 900)})`);
  }

  // .gitignore: the lines that keep the toolkit's files tracked are added; a rule hiding a whole folder
  // is a step for a person.
  {
    const dir = repo('install-ignore');
    write(dir, '.gitignore', 'node_modules/\n.claude/*\n');
    let r = install(ctx, dir, { gh: noGh });
    const gi = read(dir, '.gitignore');
    t.check(r.ok && gi.includes('!/.claude/hooks/') && gi.includes('!/.claude/agents/') && r.text.includes('.gitignore: added'), `"folder/*" rules get the re-include lines, and the repo checks clean (${r.text.slice(0, 500)})`);
    r = install(ctx, dir, { gh: noGh });
    t.check(r.ok && read(dir, '.gitignore') === gi, 'a second run adds nothing more');

    // A rule hiding a whole folder stays: the install opens just the toolkit's items, and everything
    // else in the folder stays hidden. A broad ".*" rule the same, for every dot folder at once.
    const whole = repo('install-whole');
    write(whole, '.gitignore', '.claude/\n');
    write(whole, '.claude/notes.md', 'mine\n');
    r = install(ctx, whole, { gh: noGh });
    const wgi = read(whole, '.gitignore');
    t.check(r.ok && wgi.indexOf('!/.claude/') < wgi.indexOf('/.claude/*') && wgi.indexOf('/.claude/*') < wgi.indexOf('!/.claude/hooks/') && r.text.includes('everything else in .claude stays hidden'), `a whole-folder rule: the install opens only the toolkit's items, in order (${r.text.slice(0, 900)} ${wgi})`);
    t.check(git(whole, 'check-ignore', '--no-index', '.claude/notes.md') === '.claude/notes.md' && !r.text.includes('did not write'), 'a personal file in that folder stays hidden');
    r = install(ctx, whole, { gh: noGh });
    t.check(r.ok && read(whole, '.gitignore') === wgi, 'a second run adds nothing more');

    const dots = repo('install-dots');
    write(dots, '.gitignore', '.*\n!.gitignore\n');
    write(dots, '.env', 'KEY=1\n');
    r = install(ctx, dots, { gh: noGh });
    t.check(r.ok && git(dots, 'check-ignore', '--no-index', '.env') === '.env' && vendoredCheck(dots).status === 0 && !r.text.includes('hides the whole'), `a ".*" rule: one install, .env stays hidden, and the repo checks clean (${r.text.slice(0, 900)})`);
  }

  // A rule for a nested folder (Python's "lib/") or for files ("*.js"): the exact item is re-included,
  // before the local-only block, and the repo's own lib/ stays ignored.
  {
    const dir = repo('install-pylib');
    write(dir, '.gitignore', 'lib/\n*.js\n');
    commitAll(dir);
    let r = install(ctx, dir, { gh: noGh });
    const gi = read(dir, '.gitignore');
    t.check(r.ok && gi.includes('!/.claude/hooks/lib/') && gi.indexOf("# Keep Marshal's files tracked") < gi.indexOf('# >>> agent-tooling local-only'), `a nested "lib/" and a "*.js" rule: the exact items are re-included, before the local-only block (${r.text.slice(0, 900)})`);
    t.check(git(dir, 'check-ignore', '--no-index', 'lib/x.py') === 'lib/x.py' && git(dir, 'check-ignore', '--no-index', 'src/app.js') === 'src/app.js', "the repo's own lib/ and .js files stay ignored");
    r = install(ctx, dir, { gh: noGh });
    t.check(r.ok && read(dir, '.gitignore') === gi, 'a second run adds nothing more');
  }

  // A toolkit copy older than the repo's last sync: it stops before writing anything.
  {
    const dir = repo('install-older');
    install(ctx, dir, { gh: noGh });
    const lockFile = path.join(dir, '.agent-tooling', 'lock.json');
    const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    lock.upstream.commit = 'f'.repeat(40);
    lock.upstream.describe = 'v-newer';
    fs.writeFileSync(lockFile, `${JSON.stringify(lock, null, 2)}\n`);
    const before = snapshot(dir);
    const r = install(ctx, dir, { gh: noGh });
    t.check(!r.ok && r.text.includes('(v-newer) your toolkit copy does not have') && r.text.includes('git pull') && JSON.stringify(snapshot(dir)) === JSON.stringify(before), `an older toolkit copy stops the install, changing nothing (${r.text.slice(0, 600)})`);
  }

  // A stand-in toolkit clone (this checkout's files, one commit): a recorded version newer than it
  // stops the install; one on another branch of its history is only named.
  {
    const kit = tmpdir('install-standin');
    tmp.push(kit);
    fs.cpSync(ROOT, kit, { recursive: true, filter: (src) => !['.git', 'node_modules', 'test'].includes(path.relative(ROOT, src).split(path.sep)[0]) });
    git(kit, 'init', '-q', '-b', 'main');
    git(kit, 'add', '-A');
    git(kit, 'commit', '-q', '-m', 'kit');
    const kctx = render.toolContext(kit);
    const dir = repo('install-diverged');
    install(kctx, dir, { gh: noGh });
    commitAll(dir, 'install');
    git(kit, 'switch', '-q', '-c', 'side');
    git(kit, 'commit', '-q', '--allow-empty', '-m', 'side');
    const side = git(kit, 'rev-parse', 'HEAD');
    git(kit, 'switch', '-q', 'main');
    const lockFile = path.join(dir, '.agent-tooling', 'lock.json');
    const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    lock.upstream.commit = side;
    lock.upstream.describe = 'side-1';
    fs.writeFileSync(lockFile, `${JSON.stringify(lock, null, 2)}\n`);
    let r = install(kctx, dir, { gh: noGh });
    t.check(!r.ok && r.text.includes('Your toolkit copy is older than the version this repo was last synced from (side-1)') && r.text.includes('git pull'), `a newer recorded version stops the install (${r.text.slice(0, 600)})`);
    git(kit, 'commit', '-q', '--allow-empty', '-m', 'main moves on');
    r = install(kctx, dir, { gh: noGh });
    t.check(r.ok && r.text.includes('which is on another branch of the toolkit\'s history than your copy'), `a version on another branch is only named, and the install finishes (${r.text.slice(0, 900)})`);
  }

  // repo.json and AGENTS.md are kept tracked too: an install re-includes them, check names them.
  {
    const dir = repo('install-agentsmd');
    write(dir, '.gitignore', 'AGENTS.md\n');
    const r = install(ctx, dir, { gh: noGh });
    t.check(r.ok && read(dir, '.gitignore').includes('!/AGENTS.md'), `a gitignored AGENTS.md is re-included (${r.text.slice(0, 600)})`);
    fs.appendFileSync(path.join(dir, '.gitignore'), 'repo.json\n');
    const c = vendoredCheck(dir);
    t.check(c.status === 1 && c.stderr.includes('.agent-tooling/repo.json: gitignored'), `check names a gitignored repo.json (${c.stderr.slice(0, 400)})`);
  }

  // Git holds a binary file only when every byte matches (not just after a lossy text decoding).
  {
    const dir = repo('install-binary');
    fs.writeFileSync(path.join(dir, 'b.bin'), Buffer.from([0x80, 0x0a, 0x00]));
    commitAll(dir);
    t.check(gitHolds(dir, 'b.bin'), 'a committed binary file is held');
    fs.writeFileSync(path.join(dir, 'b.bin'), Buffer.from([0x81, 0x0a, 0x00]));
    t.check(!gitHolds(dir, 'b.bin'), 'a binary file changed in a byte that is not valid text is not held');
  }

  // An error partway (a link where the scout should be) is a step, not a crash.
  if (process.platform !== 'win32') {
    const dir = repo('install-link');
    const outside = tmpdir('install-link-target');
    tmp.push(outside);
    fs.writeFileSync(path.join(outside, 'scout.md'), '---\nname: scout\ndescription: Maps.\nmodel: haiku\n---\n');
    fs.mkdirSync(path.join(dir, '.claude', 'agents'), { recursive: true });
    fs.symlinkSync(path.join(outside, 'scout.md'), path.join(dir, '.claude', 'agents', 'scout.md'));
    const r = install(ctx, dir, { gh: noGh });
    t.check(!r.ok && r.text.includes('The install stopped partway: refusing to write through a symbolic link') && fs.readFileSync(path.join(outside, 'scout.md'), 'utf8').includes('model: haiku'), `a link is a step, and nothing is written through it (${r.text.slice(0, 600)})`);
  }

  // Text written inside a Marshal block: the install stops while git does not hold it (the next
  // sync would replace it), and names it when git does.
  {
    const dir = repo('install-block');
    install(ctx, dir, { gh: noGh });
    const lock = JSON.parse(read(dir, '.agent-tooling/lock.json'));
    t.check(lock.blockHashes && /^[0-9a-f]{64}$/.test(lock.blockHashes['AGENTS.md#repo-facts']), 'the lock records each block as written');
    const agents = read(dir, 'AGENTS.md');
    write(dir, 'AGENTS.md', agents.replace('<!-- agent-tooling:end repo-facts -->', 'Use pnpm.\n<!-- agent-tooling:end repo-facts -->'));
    let r = install(ctx, dir, { gh: noGh });
    t.check(!r.ok && r.text.includes('The toolkit would rewrite the Marshal blocks in AGENTS.md') && r.text.includes('below the line "<!-- agent-tooling:end repo-facts -->"') && read(dir, 'AGENTS.md').includes('Use pnpm.'), `an uncommitted note inside a block stops the install, untouched (${r.text.slice(0, 900)})`);
    write(dir, 'AGENTS.md', `${agents}\nUse pnpm.\n`);
    r = install(ctx, dir, { gh: noGh });
    t.check(r.ok && read(dir, 'AGENTS.md').endsWith('Use pnpm.\n'), `a note below the blocks stays, and the install finishes (${r.text.slice(-400)})`);
    commitAll(dir, 'install');
    write(dir, 'AGENTS.md', read(dir, 'AGENTS.md').replace('<!-- agent-tooling:end repo-facts -->', 'Inside.\n<!-- agent-tooling:end repo-facts -->'));
    commitAll(dir, 'edit inside');
    r = install(ctx, dir, { gh: noGh });
    t.check(r.ok && !read(dir, 'AGENTS.md').includes('Inside.') && r.text.includes('rewrote the Marshal blocks in AGENTS.md') && r.text.includes('"git diff -- AGENTS.md"'), `a committed one is rewritten, and named (${r.text.slice(0, 900)})`);
  }

  // A lock from before block records: any block the sync would rewrite counts, until git holds the file.
  {
    const dir = repo('install-oldlock');
    install(ctx, dir, { gh: noGh });
    const lockFile = path.join(dir, '.agent-tooling', 'lock.json');
    const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    delete lock.blockHashes;
    fs.writeFileSync(lockFile, `${JSON.stringify(lock, null, 2)}\n`);
    commitAll(dir, 'install, old lock');
    write(dir, 'AGENTS.md', read(dir, 'AGENTS.md').replace('<!-- agent-tooling:end repo-facts -->', 'Use pnpm.\n<!-- agent-tooling:end repo-facts -->'));
    let r = install(ctx, dir, { gh: noGh });
    t.check(!r.ok && r.text.includes('the lock is too old to tell a toolkit change from text written inside a block') && r.text.includes('git add -- AGENTS.md') && read(dir, 'AGENTS.md').includes('Use pnpm.'), `an old lock: an uncommitted change inside a block stops the install (${r.text.slice(0, 900)})`);
    commitAll(dir, 'note');
    r = install(ctx, dir, { gh: noGh });
    t.check(r.ok && r.text.includes('The lock was too old') && JSON.parse(read(dir, '.agent-tooling/lock.json')).blockHashes, `once git holds it, the install goes ahead, says so, and the lock records the blocks (${r.text.slice(0, 900)})`);
  }

  // .cursor/skills: a link to a folder outside the repo is never moved from; a skill git ignores stays.
  if (process.platform !== 'win32') {
    const dir = repo('install-cursorlink');
    const outside = tmpdir('install-cursorlink-target');
    tmp.push(outside);
    write(outside, 'skills/team-notes/SKILL.md', '---\nname: team-notes\ndescription: ours\n---\n');
    fs.symlinkSync(outside, path.join(dir, '.cursor'));
    const r = install(ctx, dir, { gh: noGh });
    t.check(!r.ok && r.text.includes('refusing to write through a symbolic link or outside the repository') && fs.existsSync(path.join(outside, 'skills/team-notes/SKILL.md')) && !exists(dir, '.claude/skills/team-notes'), `nothing moves out of a folder outside the repo (${r.text.slice(0, 600)})`);
  }
  {
    const dir = repo('install-privateskill');
    write(dir, '.gitignore', '.cursor/\n');
    write(dir, '.cursor/skills/my-private/SKILL.md', '---\nname: my-private\ndescription: mine\n---\n');
    const r = install(ctx, dir, { gh: noGh });
    t.check(r.ok && exists(dir, '.cursor/skills/my-private/SKILL.md') && !exists(dir, '.claude/skills/my-private') && r.text.includes('.cursor/skills/my-private is a skill git ignores, so it stays yours alone'), `a skill git ignores stays where it is (${r.text.slice(0, 900)})`);
  }
  // A non-ASCII name (which git quotes without -z) ignored stays, with no "move it" from the check; one
  // file ignored wherever it sits does not make a skill private; a file that would lose its rule in
  // the move stops it.
  {
    const dir = repo('install-skillignores');
    write(dir, '.gitignore', '.cursor/skills/café/\n*.tmp\n.cursor/skills/team/secret.env\n');
    write(dir, '.cursor/skills/café/SKILL.md', '---\nname: café\ndescription: mine\n---\n');
    write(dir, '.cursor/skills/notes/SKILL.md', '---\nname: notes\ndescription: ours\n---\n');
    write(dir, '.cursor/skills/notes/scratch.tmp', 'ignored wherever it sits\n');
    write(dir, '.cursor/skills/team/SKILL.md', '---\nname: team\ndescription: ours\n---\n');
    write(dir, '.cursor/skills/team/secret.env', 'TOKEN=x\n');
    write(dir, '.cursor/skills/kit/SKILL.md', '---\nname: kit\ndescription: ours\n---\n');
    write(dir, '.cursor/skills/kit/.gitignore', 'secret.env\n');
    write(dir, '.cursor/skills/kit/secret.env', 'TOKEN=x\n');
    const r = install(ctx, dir, { gh: noGh });
    t.check(exists(dir, '.cursor/skills/café/SKILL.md') && r.text.includes('.cursor/skills/café is a skill git ignores') && !r.text.includes('.cursor/skills/café: move it'), `an ignored skill with a non-ASCII name stays, and the check agrees (${r.text.slice(0, 1200)})`);
    t.check(exists(dir, '.claude/skills/notes/scratch.tmp') && !exists(dir, '.cursor/skills/notes'), 'a skill whose ignored file stays ignored after the move is moved');
    t.check(!r.ok && exists(dir, '.cursor/skills/team/secret.env') && !exists(dir, '.claude/skills/team') && r.text.includes('Git ignores .cursor/skills/team/secret.env in the team skill') && !r.text.includes('.cursor/skills/team: move it'), `a file that would lose its ignore rule in the move stops it, as one step (${r.text.slice(0, 1200)})`);
    t.check(exists(dir, '.claude/skills/kit/secret.env') && !exists(dir, '.cursor/skills/kit') && ignored(dir, '.claude/skills/kit/secret.env') && !r.text.includes('Git ignores .cursor/skills/kit'), `a file the skill's own .gitignore hides moves with it, and stays ignored (${r.text.slice(0, 1200)})`);
  }
  // A rule hiding all of .claude/ hides a moved file only until the .gitignore step opens .claude/ and
  // .claude/skills/ for the toolkit's files: a file only a rule for its old place hides still stops
  // the move; one a rule hides wherever it sits still moves.
  {
    const dir = repo('install-skillopened');
    write(dir, '.gitignore', '.claude/\n*.tmp\n.cursor/skills/team/secret.env\n');
    write(dir, '.cursor/skills/notes/SKILL.md', '---\nname: notes\ndescription: ours\n---\n');
    write(dir, '.cursor/skills/notes/scratch.tmp', 'ignored wherever it sits\n');
    write(dir, '.cursor/skills/team/SKILL.md', '---\nname: team\ndescription: ours\n---\n');
    write(dir, '.cursor/skills/team/secret.env', 'TOKEN=x\n');
    const r = install(ctx, dir, { gh: noGh });
    t.check(!r.ok && exists(dir, '.cursor/skills/team/secret.env') && !exists(dir, '.claude/skills/team') && r.text.includes('Git ignores .cursor/skills/team/secret.env in the team skill'), `a file hidden there only by the .claude/ rule the install opens stops the move (${r.text.slice(0, 1500)})`);
    t.check(exists(dir, '.claude/skills/notes/scratch.tmp') && !exists(dir, '.cursor/skills/notes') && ignored(dir, '.claude/skills/notes/scratch.tmp'), `a file a rule hides wherever it sits still moves, and stays ignored once .claude/ is opened (${r.text.slice(0, 1500)})`);
  }
  // A file git sees at the old place but a rule hides at the new one stops the move: the commit step
  // would stage its deletion and leave its new copy out, so the branch would lose the skill.
  {
    const dir = repo('install-skillhidden');
    write(dir, '.gitignore', '.claude/skills/team/\n');
    write(dir, '.cursor/skills/team/SKILL.md', '---\nname: team\ndescription: ours\n---\n');
    commitAll(dir);
    const r = install(ctx, dir, { gh: noGh });
    t.check(!r.ok && exists(dir, '.cursor/skills/team/SKILL.md') && !exists(dir, '.claude/skills/team') && r.text.includes('Git would ignore .claude/skills/team/SKILL.md once the install moves the team skill there'), `a file a rule would hide only at the new place stops the move, as one step (${r.text.slice(0, 1500)})`);
  }

  // A stop that recommends --adopt names everything --adopt would delete, too.
  {
    const dir = repo('install-adoptall');
    install(ctx, dir, { gh: noGh });
    commitAll(dir, 'install');
    const lockFile = path.join(dir, '.agent-tooling', 'lock.json');
    const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    const asset = Object.keys(lock.files).find((f) => lock.files[f].kind === 'asset' && f.endsWith('.js'));
    lock.files['docs/gone.md'] = { kind: 'asset', sha256: '0'.repeat(64) };
    fs.writeFileSync(lockFile, `${JSON.stringify(lock, null, 2)}\n`);
    write(dir, 'docs/gone.md', 'changed by hand\n');
    write(dir, asset, `${read(dir, asset)}\n// a tweak\n`);
    const r = install(ctx, dir, { gh: noGh });
    t.check(!r.ok && r.text.includes(`put back its own version of 1 file changed by hand`) && r.text.includes('With --adopt it would also delete 1 file') && r.text.includes('docs/gone.md') && !r.text.includes('git add -- docs/gone.md'), `the stop names the hand-changed file --adopt would also delete (${r.text.slice(0, 900)})`);
  }

  // A clone of an empty GitHub repo (no commit yet): no push or pull request it could not make.
  {
    const dir = repo('install-empty', { commit: false });
    git(dir, 'remote', 'add', 'origin', 'https://example.invalid/e.git');
    const r = install(ctx, dir, { gh: noGh });
    t.check(r.ok && !r.text.includes('git push') && !r.text.includes('git switch -c') && !r.text.includes('git add --') && r.text.includes('no commit yet, so there is no branch for a pull request') && r.text.includes('"A brand-new repo"'), `before the first commit, only the brand-new-repo step (${r.text.slice(r.text.indexOf('Next:'), r.text.indexOf('Next:') + 600)})`);
  }

  // The commit commands: the integration branch as the pull request's base, an update's own branch,
  // and a new file the toolkit did not write named before git add takes it.
  {
    const dir = repo('install-commit');
    write(dir, '.agent-tooling/repo.json', JSON.stringify({ schemaVersion: 1, name: 'c', branches: { production: 'main', integration: 'dev', productionDeploysOnMerge: true } }, null, 2));
    git(dir, 'remote', 'add', 'origin', 'https://example.invalid/c.git');
    write(dir, '.claude/my-notes.md', 'mine\n');
    let r = install(ctx, dir, { gh: noGh });
    t.check(!r.ok && r.text.includes('Pull requests in this repo go into dev, but this folder is on main') && r.text.includes('git switch dev') && !exists(dir, '.agent-tooling/lock.json'), `on the production branch of a repo with an integration branch, it stops before writing (${r.text.slice(0, 600)})`);
    git(dir, 'switch', '-q', '-c', 'dev');
    git(dir, 'update-ref', 'refs/remotes/origin/marshal-install', 'HEAD'); // an abandoned attempt on GitHub
    r = install(ctx, dir, { gh: noGh });
    t.check(r.text.includes('git switch -c marshal-install-2\n'), `a branch name taken on GitHub is skipped (${r.text.slice(r.text.indexOf('Next:'), r.text.indexOf('Next:') + 300)})`);
    t.check(r.ok && r.text.includes('git push -u origin HEAD') && r.text.includes('gh pr create --fill --base dev') && r.text.includes('the install did not write or change: .claude/my-notes.md'), `push, a pull request into the integration branch, and the stray file named (${r.text.slice(r.text.indexOf('Next:'), r.text.indexOf('Next:') + 900)})`);
    commitAll(dir, 'install');
    git(dir, 'branch', `marshal-update-${new Date().toISOString().slice(0, 10)}`);
    write(dir, '.claude/agents/scout.md', read(dir, '.claude/agents/scout.md').replace('model: sonnet', 'model: haiku'));
    commitAll(dir, 'old scout');
    r = install(ctx, dir, { gh: noGh });
    t.check(r.ok && /git switch -c marshal-update-\d{4}-\d{2}-\d{2}-2\n/.test(r.text) && r.text.includes('git add -- .claude') && r.text.includes('chore: update Marshal'), `an update gets its own branch (a free name: the day's is taken) and commit message (${r.text.slice(r.text.indexOf('Next:'), r.text.indexOf('Next:') + 600)})`);
    git(dir, 'switch', '-q', '-c', 'mine');
    r = install(ctx, dir, { gh: noGh });
    t.check(r.ok && !r.text.includes('git switch -c') && r.text.includes('git add -- .claude'), `on a branch of its own already, no new branch (${r.text.slice(r.text.indexOf('Next:'), r.text.indexOf('Next:') + 400)})`);
  }

  // Old copies: a CLAUDE.md is a person's step; .cursor/skills copies are moved or deleted.
  {
    const dir = repo('install-copies');
    write(dir, 'CLAUDE.md', '# Notes\nUse pnpm.\n');
    write(dir, 'packages/web/CLAUDE.md', '# Web\n');
    write(dir, 'packages/web/app.js', 'one\n');
    write(dir, '.cursor/skills/release-notes/SKILL.md', '---\nname: release-notes\ndescription: Our own.\n---\nBody.\n');
    write(dir, '.cursor/skills/openspec-apply/SKILL.md', '---\nname: openspec-apply\ndescription: OpenSpec.\n---\n');
    const shippedSkill = fs.readdirSync(path.join(ROOT, 'assets', '.claude', 'skills'), { withFileTypes: true }).find((e) => e.isDirectory()).name;
    write(dir, `.cursor/skills/${shippedSkill}/SKILL.md`, `---\nname: ${shippedSkill}\ndescription: an old copy\n---\n`);
    commitAll(dir);
    let r = install(ctx, dir, { gh: noGh });
    t.check(!r.ok && r.text.includes('CLAUDE.md stops Claude Code from reading AGENTS.md') && r.text.includes('Move what CLAUDE.md says to the end of AGENTS.md, below the line "<!-- agent-tooling:end repo-facts -->"') && (r.text.match(/CLAUDE\.md: must not be committed/g) || []).length === 0, `a committed CLAUDE.md: one plain step, not repeated by check (${r.text.slice(0, 900)})`);
    t.check(exists(dir, '.claude/skills/release-notes/SKILL.md') && !exists(dir, '.cursor/skills/release-notes') && r.text.includes('moved the repo\'s release-notes skill'), 'the repo\'s own skill moves to .claude/skills/');
    t.check(!exists(dir, `.cursor/skills/${shippedSkill}`) && exists(dir, `.claude/skills/${shippedSkill}/SKILL.md`) && exists(dir, '.cursor/skills/openspec-apply'), 'an old committed copy of a shipped skill is deleted; OpenSpec\'s stays');
    fs.rmSync(path.join(dir, 'CLAUDE.md'));
    fs.rmSync(path.join(dir, 'packages/web/CLAUDE.md'));
    write(dir, 'packages/web/app.js', 'two\n');
    r = install(ctx, dir, { gh: noGh });
    const addLine = (r.text.split('\n').find((l) => l.trim().startsWith('git add --')) || '').trim();
    t.check(addLine.split(' ').includes('packages/web/CLAUDE.md') && !addLine.split(' ').includes('packages') && addLine.split(' ').includes('CLAUDE.md'), `a deleted nested CLAUDE.md is added by its exact path, never its whole top folder (${addLine})`);
    t.check(r.ok && r.text.includes('Commit what the install changed') && r.text.includes('CLAUDE.md') && !r.text.includes('did not write'), `with CLAUDE.md gone, the install finishes and still says to commit, the deletion and the moved skill counted as its own (${r.text.slice(-900)})`);
  }

  // Git must hold every byte before anything is deleted: an ignored file inside an old skill copy, or a
  // change, keeps it (a step for a person); a skill in both places is a step too; a personal
  // CLAUDE.local.md is only worth a look; an excluded skill's old copy is deleted, never moved in.
  {
    const dir = repo('install-held');
    const shippedSkills = fs.readdirSync(path.join(ROOT, 'assets', '.claude', 'skills'), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
    const [a, b] = shippedSkills;
    write(dir, '.agent-tooling/repo.json', JSON.stringify({ schemaVersion: 1, name: 'held', branches: { production: 'main' }, skills: { exclude: [b] } }, null, 2));
    write(dir, '.gitignore', '*.local.md\n');
    write(dir, `.cursor/skills/${a}/SKILL.md`, `---\nname: ${a}\ndescription: old\n---\n`);
    write(dir, `.cursor/skills/${b}/SKILL.md`, `---\nname: ${b}\ndescription: old\n---\n`);
    write(dir, '.cursor/skills/ours/SKILL.md', '---\nname: ours\ndescription: ours\n---\n');
    write(dir, '.claude/skills/ours/SKILL.md', '---\nname: ours\ndescription: ours too\n---\n');
    commitAll(dir);
    write(dir, `.cursor/skills/${a}/notes.local.md`, 'private, ignored by git');
    write(dir, 'CLAUDE.local.md', 'my own notes');
    fs.writeFileSync(path.join(dir, '.gitignore'), '*.local.md\n!CLAUDE.local.md\n');
    commitAll(dir, 'unignore CLAUDE.local.md');
    fs.rmSync(path.join(dir, 'CLAUDE.local.md'));
    git(dir, 'rm', '-q', '--cached', '--ignore-unmatch', 'CLAUDE.local.md');
    git(dir, 'commit', '-q', '-m', 'untrack');
    write(dir, 'CLAUDE.local.md', 'my own notes');
    const r = install(ctx, dir, { gh: noGh });
    t.check(exists(dir, `.cursor/skills/${a}/notes.local.md`) && r.text.includes(`.cursor/skills/${a} is an old copy`) && r.text.includes('a file git ignores'), `an old skill copy holding an ignored file is kept, as a step (${r.text.slice(0, 1200)})`);
    t.check(!exists(dir, `.cursor/skills/${b}`) && !exists(dir, `.claude/skills/${b}`) && r.text.includes('this repo does not use that skill'), "an excluded skill's old copy is deleted, not moved in");
    t.check(exists(dir, '.cursor/skills/ours') && r.text.includes('.cursor/skills/ours and .claude/skills/ours both exist'), 'a skill in both places is a step');
    t.check(!r.text.includes('Move what CLAUDE.local.md says') && r.text.includes('CLAUDE.local.md is personal'), 'an untracked CLAUDE.local.md is only worth a look, never moved into AGENTS.md');
  }

  // The scout's and verifier's pinned lines are set; nothing else in the file changes.
  {
    const dir = repo('install-pins');
    const body = '\nOur layout: src/, api/.\n';
    write(dir, '.claude/agents/scout.md', `---\nname: scout\ndescription: Maps the code.\ntools: Read, Grep, Glob\nreadonly: true\nmodel: haiku\n---\n${body}`);
    commitAll(dir);
    const r = install(ctx, dir, { gh: noGh });
    const scout = read(dir, '.claude/agents/scout.md');
    t.check(r.ok && /\nmodel: sonnet\neffort: medium\n/.test(scout) && scout.endsWith(body) && r.text.includes('set the pinned lines in .claude/agents/scout.md'), `an old scout gets the pinned model and effort lines, effort after model, its body untouched (${r.text.slice(0, 600)})`);
    // A hand-written scout with CRLF endings, no tools and no readonly: fixed, endings kept.
    write(dir, '.claude/agents/scout.md', '---\r\nname: scout\r\ndescription: Maps.\r\nmodel: opus\r\n---\r\nBody.\r\n');
    const r2 = install(ctx, dir, { gh: noGh });
    const crlf = read(dir, '.claude/agents/scout.md');
    t.check(r2.ok && crlf === '---\r\nname: scout\r\ndescription: Maps.\r\ntools: Read, Grep, Glob\r\nreadonly: true\r\nmodel: sonnet\r\neffort: medium\r\n---\r\nBody.\r\n', `a CRLF scout gets tools, readonly, model and effort, in the starter's order, CRLF kept (${JSON.stringify(crlf)} ${r2.text.slice(-400)})`);
  }

  // CI that already runs both steps: no CI step in the report.
  {
    const dir = repo('install-ci');
    write(dir, '.github/workflows/ci.yml', 'jobs:\n  t:\n    steps:\n      - run: node .agent-tooling/sync.js check\n      - run: node .claude/hooks/run-tests.js\n');
    const r = install(ctx, dir, { gh: noGh });
    t.check(r.ok && !r.text.includes('Marshal drift check'), 'CI that runs both steps gets no CI step');
  }

  // The vendored copy has no templates or assets: it refuses, naming the command to run.
  {
    const dir = repo('install-vendored');
    install(ctx, dir, { gh: noGh });
    const r = node([path.join(dir, '.agent-tooling', 'sync.js'), 'install', '--repo', dir]);
    t.check(r.status === 1 && r.stderr.includes('install runs from a Marshal checkout'), 'the vendored copy refuses install');
  }

  // doctor --fix: the scout's pinned lines (then a render), core.longpaths on Windows, and the summary.
  {
    const dir = repo('doctor-fix');
    install(ctx, dir, { gh: noGh });
    // A repo whose vendored copy lacks the function --fix calls (an older toolkit's).
    const oldDir = repo('doctor-fix-old');
    install(ctx, oldDir, { gh: noGh });
    // One whose fixAgentPins only returns the files it wrote (an older toolkit's).
    const olderDir = repo('doctor-fix-older');
    install(ctx, olderDir, { gh: noGh });
    const home = tmpdir('doctor-fix-home');
    tmp.push(home);
    fs.mkdirSync(path.join(home, '.claude'));
    // On Windows the temp folder sits inside the real home, so the doctor's walk up from the repo for a
    // CLAUDE.md reaches this machine's own ~/.claude/CLAUDE.md: the fake home reads both instruction
    // files, so none outside the test adds a TODO.
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ pluginConfigs: { 'cc-plugin-agents-md@builtin': { options: { instructionFiles: 'claude-md-and-agents-md' } } } }));
    const gitGlobal = path.join(home, '.gitconfig');
    fs.writeFileSync(gitGlobal, '');
    // Only git on PATH, so a Grok or Claude Code installed on this machine adds no TODO of its own: a
    // fresh folder linking git, or on Windows (where a link needs admin rights) git's own folder and the
    // system folder (for `where`).
    const bin = tmpdir('doctor-bin');
    tmp.push(bin);
    let onlyGit = bin;
    if (process.platform === 'win32') {
      const gitExe = spawnSync('where', ['git'], { encoding: 'utf8' }).stdout.split(/\r?\n/)[0];
      onlyGit = [path.dirname(gitExe), path.join(process.env.SystemRoot || 'C:\\Windows', 'System32')].join(path.delimiter);
    } else fs.symlinkSync(spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim(), path.join(bin, 'git'));
    const keys = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'PATH'];
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    // Never the real ~/.gitconfig, on any git: GIT_CONFIG_GLOBAL needs git 2.32, so the home goes too.
    process.env.GIT_CONFIG_GLOBAL = gitGlobal;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.XDG_CONFIG_HOME = path.join(home, '.config');
    process.env.PATH = onlyGit;
    try {
      const vctx = render.toolContext(path.join(dir, '.agent-tooling'));
      const scoutFile = path.join(dir, '.claude/agents/scout.md');
      fs.writeFileSync(scoutFile, read(dir, '.claude/agents/scout.md').replace('model: sonnet', 'model: haiku'));
      let text = doctor(vctx, dir, { home, env: {}, platform: 'win32' }).join('\n');
      t.check(/TODO {2}\.claude\/agents\/scout\.md: its model line is behind/.test(text) && text.includes(FIXABLE) && /TODO {2}git: core\.longpaths is off/.test(text), `doctor: the old scout and longpaths are TODOs marked as --fix's (${text.slice(0, 900)})`);
      t.check(/2 TODOs left: do each one's step above, then run the doctor again\. The doctor can do all 2 itself: run it again with --fix\./.test(text), `doctor: the last line says what is left and that --fix can do some of it (${text.split('\n').slice(-2).join(' | ')})`);
      t.check(!fs.readFileSync(gitGlobal, 'utf8').includes('longpaths') && read(dir, '.claude/agents/scout.md').includes('model: haiku'), 'doctor without --fix writes nothing');
      text = doctor(vctx, dir, { home, env: {}, platform: 'win32', fix: true }).join('\n');
      t.check(/fixed \.claude\/agents\/scout\.md: set the pinned lines/.test(text) && text.includes('commit them in a pull request') && read(dir, '.claude/agents/scout.md').includes('model: sonnet') && vendoredCheck(dir).status === 0, `doctor --fix: sets the scout's pinned lines and renders, so the repo checks clean (${text.slice(0, 900)})`);
      t.check(/fixed git: turned on core\.longpaths/.test(text) && /longpaths\s*=\s*true/.test(fs.readFileSync(gitGlobal, 'utf8')), `doctor --fix: turns on core.longpaths in the global git config (${fs.readFileSync(gitGlobal, 'utf8')})`);
      t.check(/Fixed 2 things on its own\./.test(text) && !/TODO {2}(\.claude|git: core)/.test(text), `doctor --fix: says what it fixed, and neither is a TODO any more (${text.split('\n').slice(-3).join(' | ')})`);
      text = doctor(vctx, dir, { home, env: {}, platform: 'win32' }).join('\n');
      t.check(!text.includes('core.longpaths is off') && !text.includes('model line is behind'), 'doctor afterwards: both stay fixed');
      // Any pinned line --fix sets is a TODO for it, not only the model line.
      fs.writeFileSync(scoutFile, read(dir, '.claude/agents/scout.md').replace(/^effort: medium\r?\n/m, ''));
      text = doctor(vctx, dir, { home, env: {}, platform: 'win32' }).join('\n');
      t.check(/TODO {2}\.claude\/agents\/scout\.md: needs "effort: medium"/.test(text) && text.includes(FIXABLE), `doctor: a missing effort line is a TODO marked as --fix's (${text.slice(0, 900)})`);
      text = doctor(vctx, dir, { home, env: {}, platform: 'win32', fix: true }).join('\n');
      t.check(/fixed \.claude\/agents\/scout\.md/.test(text) && read(dir, '.claude/agents/scout.md').includes('effort: medium'), `doctor --fix sets the effort line (${text.slice(0, 900)})`);
      // Text changed by hand inside a Marshal block, not committed: --fix renders nothing over it,
      // and says the pinned lines it set still need that render.
      const agentsMd = read(dir, 'AGENTS.md');
      const end = require('../lib/blocks.js').markers('markdown', 'repo-facts')[1];
      write(dir, 'AGENTS.md', agentsMd.replace(end, `A note written by hand.\n${end}`));
      fs.writeFileSync(scoutFile, read(dir, '.claude/agents/scout.md').replace('model: sonnet', 'model: haiku'));
      text = doctor(vctx, dir, { home, env: {}, platform: 'win32', fix: true }).join('\n');
      t.check(text.includes('--fix could not: the render would replace text in the Marshal blocks of AGENTS.md') && text.includes('.claude/agents/scout.md already has the pinned lines: once that is fixed, run node .agent-tooling/sync.js render') && read(dir, 'AGENTS.md').includes('A note written by hand.') && vendoredCheck(dir).status !== 0, `doctor --fix renders nothing over a hand edit, and names the render still owed (${text.slice(0, 1500)})`);
      write(dir, 'AGENTS.md', agentsMd);
      render.renderInPlace(vctx, dir);
      t.check(vendoredCheck(dir).status === 0, 'with the hand edit gone, the render it names leaves the repo checking clean');
      // A write that fails partway (the verifier's, after the scout's): the file already written and the
      // render it owes are still named.
      const verifierFile = path.join(dir, '.claude/agents/verifier.md');
      fs.writeFileSync(scoutFile, read(dir, '.claude/agents/scout.md').replace('model: sonnet', 'model: haiku'));
      fs.writeFileSync(verifierFile, read(dir, '.claude/agents/verifier.md').replace('model: sonnet', 'model: haiku'));
      const writeFileSync = fs.writeFileSync;
      fs.writeFileSync = (f, ...rest) => {
        if (String(f).endsWith('verifier.md')) throw new Error('EPERM: verifier.md is locked');
        return writeFileSync(f, ...rest);
      };
      try {
        text = doctor(vctx, dir, { home, env: {}, platform: 'win32', fix: true }).join('\n');
      } finally {
        fs.writeFileSync = writeFileSync;
      }
      t.check(text.includes('--fix could not: EPERM: verifier.md is locked. .claude/agents/scout.md already has the pinned lines: once that is fixed, run node .agent-tooling/sync.js render') && read(dir, '.claude/agents/scout.md').includes('model: sonnet'), `doctor --fix that stops partway names the file it wrote and the render still owed (${text.slice(0, 1500)})`);
      text = doctor(vctx, dir, { home, env: {}, platform: 'win32', fix: true }).join('\n');
      t.check(/fixed \.claude\/agents\/verifier\.md/.test(text) && vendoredCheck(dir).status === 0, `once the cause clears, --fix finishes and the repo checks clean (${text.slice(0, 900)})`);
      // --fix renders with the repo's own vendored generator, never this checkout's: a vendored copy
      // without the function it calls stops it, and nothing is written.
      const oldCheck = path.join(oldDir, '.agent-tooling/lib/check.js');
      fs.writeFileSync(oldCheck, read(oldDir, '.agent-tooling/lib/check.js').replace('fixAgentPins, REQUIRED_AGENTS };', 'REQUIRED_AGENTS };'));
      write(oldDir, '.claude/agents/scout.md', read(oldDir, '.claude/agents/scout.md').replace('model: sonnet', 'model: haiku'));
      text = doctor(ctx, oldDir, { home, env: {}, platform: 'win32', fix: true }).join('\n');
      t.check(!read(oldDir, '.agent-tooling/lib/check.js').includes('fixAgentPins, ') && text.includes('--fix could not: ') && text.includes('.agent-tooling/lib/check.js has no fixAgentPins') && read(oldDir, '.claude/agents/scout.md').includes('model: haiku'), `doctor --fix from a newer checkout uses the repo's vendored copy, and stops when it lacks what --fix calls (${text.slice(0, 1500)})`);
      // A vendored fixAgentPins that fills no array, only returning what it wrote: the file is still named.
      fs.writeFileSync(path.join(olderDir, '.agent-tooling/lib/check.js'), read(olderDir, '.agent-tooling/lib/check.js').replace('function fixAgentPins(repoRoot, fixed = []) {', 'function fixAgentPins(repoRoot) {\n  const fixed = [];'));
      write(olderDir, 'AGENTS.md', read(olderDir, 'AGENTS.md').replace(end, `A note written by hand.\n${end}`));
      write(olderDir, '.claude/agents/scout.md', read(olderDir, '.claude/agents/scout.md').replace('model: sonnet', 'model: haiku'));
      text = doctor(ctx, olderDir, { home, env: {}, platform: 'win32', fix: true }).join('\n');
      t.check(read(olderDir, '.agent-tooling/lib/check.js').includes('function fixAgentPins(repoRoot) {') && text.includes('.claude/agents/scout.md already has the pinned lines: once that is fixed, run node .agent-tooling/sync.js render') && read(olderDir, '.claude/agents/scout.md').includes('model: sonnet'), `doctor --fix names the file an older vendored fixAgentPins only returns (${text.slice(0, 1500)})`);
      // With no Claude Code on this machine (only Cursor or Grok), the old scout is still a TODO.
      if (process.platform !== 'win32') {
        const bare = tmpdir('doctor-bare-home');
        tmp.push(bare);
        fs.writeFileSync(scoutFile, read(dir, '.claude/agents/scout.md').replace('model: sonnet', 'model: haiku'));
        text = doctor(vctx, dir, { home: bare, env: {}, platform: 'linux' }).join('\n');
        t.check(/TODO {2}\.claude\/agents\/scout\.md: its model line is behind/.test(text), `doctor without Claude Code still names the old scout (${text.slice(0, 600)})`);
        doctor(vctx, dir, { home, env: {}, platform: 'linux', fix: true });
      }
      write(dir, 'package-lock.json', '{}');
      text = doctor(vctx, dir, { home, env: {}, platform: 'linux', fix: true }).join('\n');
      t.check(/TODO {2}dependencies not installed/.test(text) && !exists(dir, 'node_modules'), 'doctor --fix never installs dependencies (an agent asks before npm ci)');
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }
} finally {
  for (const d of tmp) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // a Windows handle can linger; the OS cleans its temp dir
    }
  }
}

t.done();
