# Marshal

**One ruleset that keeps Claude Code, Cursor and Grok Build under one commander agent.** You talk to
one main agent; every helper it starts works under it. Marshal gives all three tools the same
guards, the same delivery workflow and the same rules, rendered into each tool's own files and
checked in CI so no copy drifts:

- **Guards** that stop unsafe actions before they run, or make the agent ask first: destructive SQL,
  force pushes, unverified merges, production deploys and servers, deleting Jira issues, and reading
  your credentials.
- **Parallel worktree runs:** several tasks at once, each in its own git worktree and branch, with one
  approval for the whole run. The main agent plans, a `lead` agent builds each task, a `reviewer`
  judges it, and the main agent lands and ships.
- **Reviews:** a review-bot loop on every pull request (one push per round, a reply on every finding
  left unfixed), and the main agent merges only when every check on the head is green.
- **Shipping:** commit, push, open the PR, work the review loop and merge, on its own when you tick
  that feature, with a confirmation before anything that deploys production.

It also keeps a task list that never stalls, saves a handoff note before the context is compacted,
and, if you use Jira, keeps your issues in step with the work through plain tools. Each person ticks
the features they want; the guards always run.

Node built-ins only, no dependencies: it runs before any install, on Linux, macOS and Windows.

## Install

You need Node.js 18 or newer, git and the GitHub CLI (`gh`).

```
git clone https://github.com/Nathan47293/marshal.git
cd <your repo>
node <path-to>/marshal/sync.js install --repo .
```

The install writes `.agent-tooling/repo.json` (your repo's settings), the guards and helper scripts
under `.claude/`, each tool's configuration (`.claude/settings.json`, `.cursor/`, `.grok/`) and two
managed blocks in `AGENTS.md`. It prints what it did, anything only a person can decide, and the exact
commands to commit it on a branch and open one pull request. Run it again at any time: it is safe,
and the same command updates the repo when Marshal changes.

Then check your computer once per repo:

```
node .agent-tooling/sync.js doctor --fix
```

The full walk-through, written for people who are not developers:
[docs/INSTALL-AND-USE.md](docs/INSTALL-AND-USE.md). Adding a repo by hand, with a minimal
`repo.json`: [docs/ADD-A-REPO.md](docs/ADD-A-REPO.md).

## Use

Work with your agent as usual. Marshal adds:

- **`AGENTS.md`**, the one instruction file every tool reads, with the shared policy (git, merging,
  the database, servers, confirmations, reviews, planning) and your repo's facts (branches, required
  checks, Jira, MCP servers).
- **`.claude/workflow.md`**, the delivery workflow: understand, plan, build, verify, ship, with your
  repo's own checks per package.
- **Features you tick** in one global git setting, `git config --global agent.features <keys>`:
  `tasks` (task wrap-up), `autopilot` (context autopilot), `cloud` (a cloud helper while you are
  away), `jira` (Jira tracking), `ship` (hands-off shipping), `parallel` (parallel worktree runs),
  `grill` (an interview before planning) and `lean` (lean-code rules). The agent shows the list the
  first time; ask it to "change my tooling features" later.
- **Skills** in `.claude/skills/` (orchestrate, Jira, test-driven development, diagnosing bugs and
  more), shared by all three tools.

When a guard asks, Claude Code shows a permission prompt; under Cursor, and in a Claude Code cloud
session, the agent shows a one-time code and you reply `confirm <code>`. When a guard refuses, its
reason says what to do instead.

How it works inside, tool by tool and file by file: [docs/REFERENCE.md](docs/REFERENCE.md).

## Develop

```
npm test
```

runs every suite: the golden outputs, the end-to-end sync, the install, the mutation suite (which
breaks each guard on purpose and requires its suite to go red) and every guard and helper suite. See
[CONTRIBUTING.md](CONTRIBUTING.md).

## Support

Questions, bugs and ideas: open an issue on this repository.

## Credits and licence

Designed and built by Nathaniel Ayoub at Dalatea.

Licence: see [LICENSE](LICENSE). Some skills and rules come from other open-source projects, under
their own licences: see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
