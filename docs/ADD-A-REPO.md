# Add Marshal to a repo

One page for putting Marshal into a new repository. The full field reference for `repo.json` is in
the [reference](REFERENCE.md#agent-toolingrepojson); this page is the short path.

**The one-command way:** `node <toolkit>/sync.js install --repo .` from the repo's top folder does
every step below that needs no decision and names the rest in plain words; run it again until it
reports the repo installed and clean ([INSTALL-AND-USE.md](INSTALL-AND-USE.md)). This page is the
same work by hand. One difference: for a new repo, `install` always writes
`productionDeploysOnMerge: true` (step 3), where `init` writes `true` only when it finds a production
workflow.

`init` and `update` run from a clone of this repo (the toolkit, `<toolkit>` below), with `--repo`
naming the repo you add it to; `check`, `render` and `doctor` run inside that repo, from the copy the
sync vendors into `.agent-tooling/`. Run each command on its own line: Windows PowerShell 5.1 rejects
`&&`.

## 1. Let `init` write the starting files

```
node <toolkit>/sync.js init --repo <path>
```

It writes nothing yet. It shows the `repo.json` it detected:

- **the name:** the repo's folder name;
- **the production branch:** where `origin/HEAD` points;
- **the integration branch:** a `dev`, `Dev` or `develop` branch, spelled exactly as git has it, or
  none;
- **the required checks:** what GitHub requires on those branches (branch protection and rulesets,
  read through `gh api`), or none when `gh` cannot tell;
- **the production workflows:** every file in `.github/workflows/` whose name says deploy, release,
  rollback or terraform;
- **starter checks:** from `package.json` scripts (type-check, lint, test, build) or `pyproject.toml`
  (ruff, pytest).

If it looks right, write it:

```
node <toolkit>/sync.js init --repo <path> --yes
```

That writes `.agent-tooling/repo.json`, `.claude/agents/scout.md` and `.claude/agents/verifier.md`,
never replacing a file that exists. It then prints the `.gitignore` and CI lines the repo needs and runs
`update --dry-run`, so you see every file the sync would write or replace.

## 2. Check `repo.json`

The smallest valid file is:

```json
{
  "schemaVersion": 1,
  "name": "my-repo",
  "branches": { "production": "main" }
}
```

What it leaves out takes the same defaults the guards use at run time:

| Field | Default |
|---|---|
| `tools` | `["claude", "cursor", "grok"]` |
| `branches.integration` | `null` (a single-flow repo: PRs go straight into production) |
| `ci.requiredChecks` | `[]` (add the check names a PR needs green, exactly as GitHub shows them) |
| `mcp.servers` | `[]` (add `supabase`, `chrome-devtools` or `atlassian` from `catalog/mcp-servers.json`) |

Branch names, check names and Jira names are compared exactly, case included: `Dev` is not `dev`.
For a repo with Jira, add `jira` and the `atlassian` MCP server; if its board has an on-hold column,
set `jira.onHoldStatus` to that column's status (for example `"Pending"`), and agents list those
issues as waiting instead of working them. Unknown keys are refused, so a typo
fails loudly instead of quietly changing what a guard allows.

## 3. Decide `productionDeploysOnMerge`

Agents merge their own PRs once every check is green and the review loop is done, into the production
branch too. This one setting decides whether that merge asks first:

- **`true`:** a merge into the production branch deploys production by itself (a workflow runs on
  push to it and ships). Every agent merge there then asks the developer once.
- **`false`** (the default): the merge deploys nothing by itself; a deploy is a separate step (a
  dispatched workflow, a Jenkins job, a release someone starts). A build on merge that a separate
  dispatch promotes is still `false`.

When unsure, choose `true`: a wrong `true` costs one extra question per production merge, a wrong
`false` lets an agent deploy production unasked. `init` writes `true` when it found a production
workflow, `false` otherwise; check it either way. List the workflows that reach production in
`productionWorkflows` as well: starting one always asks.

## 4. Install

1. **Keep the toolkit's files tracked.** `.gitignore` must not hide `.claude/hooks/`,
   `.claude/scripts/`, `.claude/skills/`, `.claude/rules/`, `.claude/agents/`, `.claude/workflows/`,
   `.claude/settings.json`, `.claude/workflow.md`, `.cursor/`, `.grok/` or `.agent-tooling/`. `init`
   names any that git ignores now, and `check` names them later.
2. **Sync:** `node <toolkit>/sync.js update --repo <path> --adopt`. `--adopt` is needed only when the
   dry run listed files it would replace; review those afterwards (an old `.claude/workflow.md`, old
   copies of the shared rules and skills).
3. **Move what lived in the old copies,** then delete the copies:
   - a `CLAUDE.md` (any depth): its content goes into `AGENTS.md`, outside the managed blocks;
   - `.cursor/skills/<name>/`: the toolkit's skills now ship in `.claude/skills/`; move the repo's own
     there too (OpenSpec's `openspec-*` skills stay);
   - old hand-written workflow text, and the rights and merge lines the `AGENTS.md` policy block now
     carries.
4. **Make the scout and verifier the repo's own.** `init` (and `update`, when either is missing) writes
   starters; describe the repo's layout in the scout and its checks in the verifier. The sync never
   overwrites them and keeps them out of the lock. Keep the frontmatter `check` asks for.
5. **Add two CI steps,** before the dependency install:

   ```yaml
   - name: Marshal drift check
     run: node .agent-tooling/sync.js check
   - name: Marshal suites
     run: node .claude/hooks/run-tests.js
   ```

   `run-tests.js` runs every suite, so if CI already runs suites by path, replace those lines with it.

6. **Check:** `node .agent-tooling/sync.js check` until it prints `clean`, then open one PR with only
   the adoption.
7. **Every developer** runs `node .agent-tooling/sync.js doctor` once on their machine and does what
   it lists.

## Later

Re-sync after a toolkit change with `node <toolkit>/sync.js update --repo <path>` and a PR with only
its output. After editing `repo.json`, run `node .agent-tooling/sync.js render` in the repo.
