# Install and use Marshal

A one-page guide to installing Marshal in a repo, keeping it up to date, checking a computer, and
what to do when a guard stops an agent. You do not need to be a developer to follow it. The
[reference](REFERENCE.md) explains how Marshal works inside.

**What it is.** One set of safety guards and settings that every coding agent (Claude Code, Cursor,
Grok Build) uses in your repos. The guards stop risky actions, such as deleting database data, force
pushes and production deploys, or make the agent ask first. They are written once in Marshal, copied
into each repo, and checked on every pull request so no copy drifts.

## Before you start (once per computer)

1. Install **Node.js 18 or newer**, **git** and the GitHub CLI **gh**. To check, run
   `node --version`, `git --version` and `gh --version`.
2. Sign in to GitHub: `gh auth login`, and choose GitHub.com, HTTPS, and to log in with a web
   browser. Then run `gh auth setup-git`, so git uses that sign-in.
3. Put a copy of Marshal on your computer, next to your other repos:

   ```
   git clone https://github.com/Nathan47293/marshal.git
   ```

   Below, `<marshal>` means the path of that folder, for example `C:\src\marshal` or
   `~/src/marshal`. If the path has a space in it, put it in double quotes:
   `node "C:\My Files\marshal\sync.js" install --repo .`

Run every command on its own line. Windows PowerShell 5.1 does not accept `&&`.

## Install in a repo

1. Bring your Marshal copy up to date: in its folder, run `git pull`. (If the repo was set up from a
   newer Marshal than yours, the install stops and asks for this.)
2. Open a terminal in the repo's top folder (the one that holds `.git`). Start from the up-to-date
   branch its pull requests go into: `dev` (or `develop`) when the repo has one, otherwise `main`.
   Run `git switch dev` (or `main`), then `git pull`. Nothing of your own should be changed:
   `git status` should list nothing. (If you start on the wrong branch, the install says so before
   it writes anything.) For a repo that does not exist yet, see "A brand-new repo" below first.
3. Run the one command:

   ```
   node <marshal>/sync.js install --repo .
   ```

4. Read what it prints. It ends with a **Result** line:
   - **"installed, and the repo checks clean"**: it is done.
   - **"not finished"**: under **To do** it lists each step only a person can decide, one plain step
     each (for example, moving what a `CLAUDE.md` says to the end of `AGENTS.md`). Do them, then run
     the same command again. Running it again is always safe: once the repo is set up, it changes
     nothing until Marshal itself changes.
5. Under **Check these settings** it lists what `.agent-tooling/repo.json` says, until that file is
   committed: the production branch, and whether a merge into it deploys production. For a new repo
   the install assumes it does, so an agent asks you once before each such merge. If a merge deploys
   nothing by itself, change `"productionDeploysOnMerge"` to `false` in `.agent-tooling/repo.json`,
   then run the install again.
6. If the repo already has files Marshal now owns (an old `.claude/settings.json`, say), or someone
   changed one of Marshal's files by hand, the install replaces it only when git holds it exactly as
   it is, so the old version stays in git. Otherwise it stops and prints the `git add` and
   `git commit` that keep a copy first. A file git ignores, or one git has never had, may be personal
   or hold keys (settings and MCP files often do), so it is never committed: copy what you need out
   of it (your own Claude Code permission rules go in `.claude/settings.local.json`). Adding
   `--adopt` to the command replaces such files anyway, without keeping a copy; the report names each
   one, and when `--adopt` is the one way on, the command it prints at the end already has it.
7. Do what **Next** says. To commit and open the pull request, it prints the exact commands for this
   repo. Run them one at a time, as printed. They look like this:

   ```
   git switch -c marshal-install
   git add -- .agent-tooling .claude .gitattributes .gitignore AGENTS.md
   git commit -m "chore: install Marshal"
   git push -u origin HEAD
   gh pr create --fill
   ```

   The `git add` takes only the folders and files the install changed. If **Next** also names a new
   file there that Marshal did not write, and it is yours alone (notes, keys), add it to
   `.gitignore` before running `git add`. Never commit straight to `main`: a push there can deploy
   production. In a repo with an integration branch (the settings name one, such as `dev`), the
   printed `gh pr create` already sends the pull request there (`--base dev`). If git says the branch
   name already exists, run the install again: it picks a free name.

   If **Next** lists CI steps, they go in the repo's CI file (in `.github/workflows/`), in the job
   that runs on every pull request.

### A brand-new repo

The install needs a repo that is already on GitHub, so the pull request has a `main` to go into:

1. On github.com, create the repo and tick **Add a README file**.
2. Clone it next to your other repos, and open a terminal in it:

   ```
   gh repo clone <owner>/<name>
   ```

3. Run the install there as above.

If you created it without the README, the install says the repo has no commit yet, and prints no
commit commands. Add one on github.com (**Add file**, then **Create new file**, name it `README.md`,
then **Commit changes**), run `git pull origin main` in the clone, and run the install again.

**Your own notes in `AGENTS.md`** go at the end of the file, below the line
`<!-- agent-tooling:end repo-facts -->`. Everything between an `agent-tooling:begin` line and its
`agent-tooling:end` line is Marshal's and is replaced on every update. If someone wrote inside it,
the install says so and stops before replacing anything git does not keep.

## Update a repo

When Marshal changes, bring each repo up to date:

1. In the Marshal folder: `git pull`
2. In the repo's top folder, start from the up-to-date branch its pull requests go into, as for
   installing (`dev` if the repo has one, otherwise `main`), with `git status` listing nothing. Then
   the same command as for installing:

   ```
   node <marshal>/sync.js install --repo .
   ```

3. If **Next** says to commit, run the commands it prints, one at a time: they open one pull request
   with only what it changed, on a branch named for the day. If it prints "nothing new to sync" and
   asks for no commit, the repo was already up to date.

Where a merge into production deploys on every change, each update is also a deploy, so batch them.

## Pick your features

Each person picks which of Marshal's features they want, once per computer, in their own git
settings: task wrap-up, the context autopilot, the cloud helper, Jira tracking, hands-off shipping,
parallel runs, grilling before planning and the lean-code rules. The safety guards always run,
whatever is picked. The first time an agent starts in a repo with Marshal, it shows the list and
saves your answer; to see or change it later, ask the agent to "change my tooling features", or run
`node .claude/hooks/lib/features.js` to print it.

## Check a computer

Each person runs this once in each repo on their own computer, and again whenever something seems
off:

```
node .agent-tooling/sync.js doctor --fix
```

It checks what the repo's files cannot carry: that Claude Code reads the repo's instructions, that
Grok trusts the folder, Cursor's settings, the Jira login file, git settings, and more. With `--fix`
it fixes what is safe to fix on its own. It names everything else as a **TODO** with one ready step,
and its last line says how many are left. It never installs packages and never touches your logins
or the Jira credentials. The one permission it adds is Cursor's list of read-only tools (database
and Jira reads), so Cursor stops asking before each one. If it fixes a file in the repo (a line in
`.claude/agents/scout.md`, say), it says so: commit that in a pull request like any change.

## When a guard stops an agent

A guard either **asks you** or **refuses**.

- **It asks.** Claude Code on your computer shows a permission prompt. Read what the agent wants to
  do, then allow it or not. In Cursor and in Claude Code cloud sessions, no prompt can reach you, so
  the agent shows a **one-time code** with the exact action instead. To allow it, reply with only
  `confirm <code>`. The code works once, for that action only.
- **It refuses.** The reason says what was unsafe and what to do instead (for example, open a pull
  request instead of pushing to `main`). Ask the agent to follow it. There is no switch to turn a
  guard off.
- **CI fails at "Marshal drift check".** Someone changed a Marshal file by hand. If the message says
  "run render", run `node .agent-tooling/sync.js render` in the repo. Otherwise run the install
  command again, which puts every Marshal file back.
- **A guard seems wrong.** Do not edit the guard inside the repo: the next check fails, and the next
  update overwrites it. Open an issue on the Marshal repository with what happened and what the agent
  printed; a fix made there reaches every repo with its next update.
