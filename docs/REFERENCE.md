# Marshal reference

How Marshal works, part by part: what it renders for each tool, what each surface loads, the
commands, every `repo.json` field, and how this repo is tested. For a short introduction see the
[README](../README.md); to install it in a repo, [Install and use](INSTALL-AND-USE.md).

Marshal is one tool-neutral source for the agent setup of every repo: the guards that stop unsafe
database, git and PR actions, the helper scripts, and the per-tool configuration of Claude Code,
Cursor and Grok Build. It is authored once, rendered into each tool's own files in each repo, and
checked in each repo's CI so nothing drifts.

Node built-ins only, no dependencies: it runs before any install, on Linux, macOS and Windows.

## How it works

```
.agent-tooling/repo.json (per repo, hand-owned)
        │
        ▼
   catalog/ + lib/model.js  ──►  one tool-neutral model: MCP servers, guards, what runs unasked
        │
        ├─ adapters/claude.js ──►  .claude/settings.json, .mcp.json
        ├─ adapters/cursor.js ──►  .cursor/hooks.json, .cursor/mcp.json, .cursor/permissions.json
        └─ adapters/grok.js   ──►  .grok/config.toml, .grok/hooks/agent-tooling.json

.cursor/rules/**/*.mdc (the repo's own + the shared ones)
        └─ lib/rules.js       ──►  .claude/rules/**/*.md (for Claude Code and Grok)

.claude/agents/*.md that pin a model (the scout and verifier)
        └─ lib/agents.js      ──►  .cursor/agents/*.md (model translated), .grok/agents/*.md (no model)

blocks/workflow.md + repo.json
        └─ lib/workflow.js    ──►  .claude/workflow.md (the delivery workflow, every tool)

assets/  (guards, their suites, helper scripts, shared rules and skills), installed at the same paths in the repo
```

- **Assets** live in `assets/` at their destination paths (`assets/.claude/hooks/...` becomes
  `.claude/hooks/...`). They are byte-identical in every repo. Anything that differs per repo
  (branch names, required CI checks, EC2 targets) is read from `.agent-tooling/repo.json` at run time,
  so assets never need templating.
- **Generated files** come from the adapters. Policy (what is pre-approved, which guard runs on
  which event) is decided once in `lib/model.js`; an adapter only spells it the way its tool wants.
- **Rules** are written once, as Cursor rules in `.cursor/rules/` (colleagues keep editing them in
  Cursor), and rendered to `.claude/rules/` for Claude Code and Grok. Two are shared and ship as
  assets (`karpathy-guidelines`, `ponytail`); the rest are the repo's own. Edit the `.mdc`, then run
  `render`; `check` fails on a stale or hand-made `.claude/rules/` file. Cursor's modes map as:
  `alwaysApply: true` is always loaded; `globs` become Claude's `paths:`; a rule with neither, which
  Cursor lets the agent pick by its description, is always loaded (Claude has no such mode). Grok
  ignores `paths:` and loads every rule.
- **Agents** are written once, in `.claude/agents/`, which every tool reads. The helpers are pinned
  by type: the scout and the verifier to `model: sonnet`, and the shipped lead and reviewer to `model: opus`
  (the lead at `effort: xhigh`, the reviewer at `high`); every other agent names no model and runs on
  the session model, which the policy recommends be Sonnet with Opus as its advisor (the developer's own
  `~/.claude/settings.json`; the doctor suggests it). The
  tools read a model line differently, so `render` gives each pinned file a Cursor copy in
  `.cursor/agents/` (Cursor reads it first; its `sonnet` alias means Sonnet 4.x and an id it does not
  know silently runs the parent's model, so the copy names a real id: `claude-sonnet-5[effort=<the
  file's effort>]`, `claude-haiku-4-5`) and a Grok copy in `.grok/agents/` without the model line
  (Grok misreads Claude's aliases; the child runs on the parent's model). `opus` has no verified
  Cursor id, so an `opus` file's Cursor copy names no model either: in Cursor the lead and reviewer
  run on the session model. Edit the `.claude/agents/` file, then run
  `render`; `check` fails on a stale or hand-made copy.
- **AGENTS.md** is the one instruction file every tool reads (there is no CLAUDE.md). It gets two managed
  blocks: the **agent policy** (`blocks/agents-policy.md`, the same text in every repo: one ruleset for
  git, merging, the database, EC2, confirmations, reviews and planning) and the **repo facts** (rendered
  from repo.json: branches, required CI, Jira, MCP servers, EC2 targets). They first land below the
  file's title; after that they stay wherever the repo moves them, and everything outside them is the
  repo's own. The markdown markers carry Prettier's range-ignore, so a pre-commit Prettier pass cannot
  reformat them.
- **bug-workflow** (report a bug, file it in Jira, fix it test-first, PR, review, merge, close) is
  rendered from `blocks/bug-workflow.md` with the repo's `jira` values (project key, bug issue type,
  an optional review status), for repos with Jira only. Any agent drives it; there is no audit step.
  `jira` requires the `atlassian` MCP server, which the skill works the tickets through.
- **Skills** ship in `.claude/skills/`, which all three tools read. The engineering skills are
  vendored from an upstream open-source collection at a pinned commit, with local fixes; the pin,
  the changes and the license are in `.claude/skills/THIRD-PARTY-NOTICES.md`. `orchestrate`
  runs up to four tasks at once, in one repo or across repos, in worktrees made by `worktree.js`, in
  any of the three tools: one approval for the whole run, then (in Claude Code) one `orchestrate-run`
  workflow per repo, with the `lead` and `reviewer` agents. The developer talks only to the main
  agent, which owns the plan, coordinates, lands each repo by the verified sha, ships and cleans up.
  One session drives every repo: a local Claude Code session opened in any of the repos plans,
  builds, ships and cleans up tasks in all of them, one build workflow per repo, all launched from
  that one session (a cloud session holds one repo; see "What each surface loads").
  `jira` (repos with Jira only) asks "Track it in Jira?" when a new task arrives, tracks it in plain
  words on a yes (which covers all its Jira work, Done included: small work as one task, several
  pieces of work on one product as subtasks of one parent per product, each Done once its work is
  merged into the production branch, and never a "live" step), runs the Jira sweep (the
  developer's sprint, read at every reply of every session that tracks a task, and their backlog at
  a session's first sweep, with a short progress comment on each of the session's tracked
  tasks whose state changed, then acted on), writes through `jira.js` (`comment`, `move`, `create`,
  `edit`: plain-text answers on the developer's own credentials) and reads through `jira.js search`
  (one plain line per issue, so no connector card in the chat; the Atlassian connector only for an
  issue's comments or full fields), and deletes issues only through
  `node .claude/scripts/jira.js delete`, which the Atlassian MCP server cannot do: every run is
  confirmed, it refuses issues with subtasks or reported by someone else unless told, and it reads
  the developer's own credentials from
  `~/.agent-tooling/credentials/jira.json` (never an environment variable, never printed).
- **The PR routine runs on its own** in every tool: nobody needs to say "make a PR". Once a task's
  work is verified and ready, the agent runs the pre-PR sync, opens the PR, works the CodeRabbit loop,
  and then merges, into production too, and runs the post-merge sync; nobody needs to say "merged".
  Every task is built in its own worktree (`worktree.js new-run` and `add`), even a repo's only one,
  while the main checkout stays on the base. By default a run's tasks merge into its combined branch
  `wt/<run>/pr`, made on the spot from the base, and ship as one PR per repo; the agent splits a PR
  off only for a change past about 150 files, tasks that each deserve their own review pass, or a
  wait that would cost more than it saves. A task the developer says to "hold" stays off any PR.
  The agent merges once GitHub reports the PR mergeable with every branch protection satisfied
  (merge state `CLEAN`), every check on its head is green, required or not, and the review loop is
  done; a merge that deploys
  production (`branches.productionDeploysOnMerge`) asks once. A PR waiting only on a required
  approval (`coderabbit-prompt.js <pr> --ready` reports it as AWAITING APPROVAL) waits for a human:
  the developer gets the PR's link, never a merge command, and once they say the approval is in the
  agent reruns the gate and merges without asking again (where the merge deploys production, the
  guard's prompt is the one ask; in Claude Code's Bypass mode, where that prompt may not stop it,
  the chat ask under Confirmations is that one ask). In the review loop, a finding left
  unfixed gets a reply with the reason (`--skip`); a fixed one gets no reply, only its thread
  resolved once the fix is pushed (`--resolve`). In repos with Jira, the post-merge sync of a merge
  into the production branch moves every task it carried to Done (a merge into the integration
  branch moves nothing: those tasks wait for the promotion, which closes them). The
  git-policy guard checks every push and every merge, so `git push` and `gh pr merge` are
  pre-approved and never stop at a permission prompt. A push to another branch of your own (the
  post-merge sync from a worktree) runs unasked too, when it is a fast-forward and its tip and every
  commit it adds are yours; the review loop's reads (`gh pr view`, `checks`, `list`, the CodeRabbit
  helper) and the toolkit's own commands are pre-approved as well.
  A merge in another repository (`--repo`, `-R` or a PR URL) is judged by that repository's own sibling
  checkout (same parent folder, origin matching, carrying `.agent-tooling/repo.json`): its repo.json and
  its own review helper decide, under the same conditions (CLEAN, the head sha, every check green,
  only the session developer's commits, no `--admin` or `--auto`, and one ask when the merge deploys
  that repository's production); with no such checkout, or one whose repo.json cannot be read, the
  guard denies and names the path to run the merge from.
- **The context autopilot** (Claude Code only, `.claude/hooks/context-autopilot.js`; the `autopilot`
  feature: unticked, it gives no notice and steers no compaction) makes compaction automatic: nobody
  runs `/context` or `/compact`. It works per agent: the main session and every lead (a subagent or
  workflow agent of type `lead`) get their own notices, note and hold.
  - The compaction range opens at 550k tokens of context and closes at 650k on a 1M-window model (a
    smaller window opens it at Claude Code's real trigger, 167k on 200k; `claude.compaction` in repo.json moves it). `autoCompactWindow` is
    generated as start + 33k, so Claude Code starts trying to compact where the range opens. The
    meter reads the main model's own pass of the last request (an advisor turn's usage also carries
    the advisor's pass, and its top level sums the main passes) and counts an image at a flat 1,600
    tokens, never its base64 length.
  - When the range opens, the agent is told once (no early notice, no reminders) to pick its next
    good checkpoint and save: durable facts to memory (the main session only), and its handoff note
    with a "Compaction message" and a "First message after compaction". A notice that comes with the
    developer's prompt says to answer first and save before the turn ends; the hold covers the gap.
    A reading that falls back under the start with nothing held ends the episode, so a note counts
    as saved only within the episode its compaction ends; an older one goes to the summarizer marked
    as possibly stale, the conversation winning. Each agent's files live in `.agent-tooling/handoff/<session>/`
    (gitignored, writable without a prompt): `main.md` for the main session, `agent-<agent_id>.md`
    for a lead, each with its state and its archived summaries beside it. Session folders are swept
    after 14 days.
  - Until it saves, each compaction attempt is held; the next request after the save compacts. At
    the deadline, after 30 minutes of holding, or when it cannot read the context, nothing is held.
    Nor in plan mode (no notice either; the summary names the plan file to re-read, and
    `ExitPlanMode` leaves plan mode on its own call), on a window under 1M, or for a compaction
    fewer than 3 turns after the last one (Claude Code is thrashing).
  - Who is compacting: the compaction hooks carry the main session's payload whoever compacts, so
    the autopilot reads each candidate's own token count, the main session's and that of every
    subagent or workflow agent whose transcript was written in the last 10 seconds. The one at its
    own trigger is the one compacting; file times only break a tie, and a tie nobody wins is
    nobody's. Tool calls name their agent, so notices always reach the right one.
  - Only writers are gated. Any other agent gets no notices and no hold: a scout, verifier, reviewer
    or planner cannot write a note, and a general-purpose or other helper agent is never run as a
    writer, so holding either would wait for nothing. A tool call that names a non-writer's type
    stops there, before any search for its transcript.
  - Every compaction gets custom instructions (the plain text a PreCompact hook prints, the only
    form the summarizer follows): a standing list of what to keep, plus the agent's own compaction
    message. While an orchestrated run is live (a manifest under the git common dir's `agent-runs/`
    with an active task), the list also names each run's id and manifest and the main session's first
    step after the compaction, `worktree.js result <output> --save <run>`; a lead's own compaction
    leaves that line out. Afterwards each agent gets its own first message, never another agent's,
    and its summary is archived next to its note. The note reaches the next context once: its
    compaction message through the summary, its first message through the hook, and nothing tells
    the agent to read it again (Claude Code also re-attaches a file written recently, on its own).
    The first message carries no Jira sweep line (the sweep at every prompt covers a fresh context).
- **Features, ticked per person.** The policy binds everyone in its core (the safety guards, git,
  merging, the database, the servers, the shared conventions, setup) and splits the rest into eight
  features, each a section of its own headed "Only with `<key>` ticked": `tasks` (task wrap-up),
  `autopilot` (context autopilot), `cloud` (the cloud helper), `jira` (Jira tracking), `ship`
  (hands-off shipping), `parallel` (parallel runs), `grill` (grill before planning) and `lean`
  (lean-code rules). Each person ticks theirs in one global git setting, `git config --global agent.features
  <keys, comma-separated>` (`all`, or `none`), read by `.claude/hooks/lib/features.js` (run directly,
  it prints the checklist with the current ticks). Unset, nothing is ticked, and the agent shows the
  checklist at its first reply (suggested: `autopilot` and `lean`) and saves the answer; "change my
  tooling features" is the `tooling-features` skill. An unticked feature means the agent behaves as
  it normally would, and the hooks that serve it stay silent and write nothing. The safety guards
  always run. A person's own preferences (writing style, models, habits) stay out of the repo: in
  their `~/.claude/CLAUDE.md`, Cursor's User Rules or Grok's user instructions.
- **The session start** (Claude Code, `.claude/hooks/session-role.js`, SessionStart
  `startup|resume|clear|fork`): with `agent.features` unset it gives the agent the checklist to show;
  once set it names the features that are on, in one line, and with `tasks` ticked the session's own
  task file. Every session is equal: there is no main or focused session. In a cloud session it says
  the session is a helper instead (below). Cursor and Grok Build have no such hook: their agents read
  the setting at their first reply, as the policy says.
- **Every task kept moving** (the `tasks` feature). Each task the developer names goes on the
  session's own list and stays there until it is Done: in Claude Code the file
  `.agent-tooling/state/tasks/<session id>.json` (gitignored, `{ "todos": [{ "id", "content",
  "status", "jira"? }] }`), which the agent keeps with its file tools; Claude Code's built-in task
  tools are left as each model ships them, and the toolkit never uses them. Cursor's agent keeps a
  local mirror of `todo_write`, `.agent-tooling/tasks.json`, in the same shape, and Grok Build its
  `todo_write` list. A task may wait only on a named person, a running job, a scheduled time,
  another open task, another session working it or (merged into the integration branch) the
  promotion to production, and is then named `Waiting: <reason>`. Titles are 2 to 5 words and
  finished tasks are deleted; every reply ends with this session's open tasks in three short lists,
  In progress, Waiting on you (only what the developer can do right now) and Waiting on others; a
  command to run or a message to send is restated there in full each time, never pointed back to.
  A session with no open task ends with no lists, and a stop check's hold asks for them only when
  the list has an open task.
  The stop check, `.claude/hooks/check-open-tasks.js`, runs when the main agent ends its turn: if
  an open task is not waiting (or one reads `Waiting:` with no reason), it names those tasks and
  pushes the agent on, once, never in plan mode (Claude Code's `stop_hook_active`, Grok's
  `stopHookActive`, Cursor's `loop_count` and a `loop_limit` of 1). It reads the session's file,
  Grok's session `plan.json` and Cursor's mirror; Cursor's push says it is an automated reminder, no
  go-ahead. It fails open on anything it cannot read. In Claude Code, in a repo with Jira and with
  `jira` ticked, it also holds the turn end of a session that tracks a task (one on its list with a
  Jira key) once when no Jira sweep followed its latest prompt (each session's own
  `.agent-tooling/state/jira-sweep-<session id>.json`, where the milestone hook records its
  prompts), at most once per prompt; a session that tracks nothing is never asked for one. In repos with Jira, "work my
  Jira" (the `jira` skill) works every In Progress issue of the active sprint assigned to the
  developer, then shows their To Do and Backlog and asks what next.
- **Jira keeps itself current** (the `jira` feature) after the developer's yes to tracking a task:
  the agent stores the task's issue key with it (the `jira` field of its entry on the session's
  list, `"jira": "EX-123"`; without `tasks`, Claude Code keeps that session file for the tracked
  tasks alone; Grok Build, or Cursor without `tasks`: the run's notes). A task, or a piece of a product's parent, is Done once its work is
  merged into the production branch. In Claude Code, `.claude/hooks/jira-milestones.js`
  (PostToolUse, and UserPromptSubmit for the sweep's prompt record) notices a PR merge (`gh pr merge`), looks its base
  up (`gh pr view <n> --json baseRefName`, where a `cd` before it left the command) and, when it is
  the production branch and a task is tracked, tells the agent to move the tasks the merge carried
  to Done in the same turn and marks it in `.agent-tooling/state/` (gitignored); a merge into the
  integration branch, a lookup that fails and every other milestone ask nothing of Jira. A
  `jira.js` write that printed its line (`comment`, `move`, `create`, `edit`), or a transition,
  comment, edit or create through the Atlassian MCP, clears the mark, and the stop check holds the
  turn's end once while it is still there. A transition whose response says the issue is now Done
  (or a `jira.js move` whose line says Done) tells the agent to check its parent, if it is a
  subtask: every subtask Done closes the parent. A JQL search of the developer's
  open-sprint issues (it names `currentUser()` and `openSprints()`, as the Jira sweep's first read
  does), through a `jira.js search` (the command's only one) that printed its count line or
  through the connector, records its time in the session's own
  `.agent-tooling/state/jira-sweep-<session id>.json`
  for the stop check, where every prompt records its own time too. Cursor and Grok Build have no
  matching hook: the policy's rule covers them.
- **Jira issues an agent creates** (`.claude/hooks/check-jira-create.js`, on the Atlassian create
  call in all three tools, and through the git-policy guard on `jira.js create`, judged the same way): every task or story sits under one of `jira.epics` and sets the sprint
  field `jira.sprintField` names, every issue has an assignee, and no title names the person it is
  assigned to (the developer's git `user.name` when the assignee is the developer, known by an
  `agent.identity` holding their Jira accountId, or a name the call gives the assignee). A confirmed
  problem denies with the reason; a first name alone denies only alone in brackets (or after "for"
  and the like there) or at the end after a separator. What it cannot check (no epics or no sprint field in repo.json, the developer's name
  with an assignee it cannot place, a name in brackets at the end, a first name elsewhere in the
  title, an issue type it does not know, a parent given by numeric id, an epic, and any other create but a
  subtask where repo.json sets up no Jira project but creates run unasked: the Atlassian server is listed,
  there is no repo.json, or it is a cloud session) asks. The guard also hears the other Jira writes
  (an edit, a transition, a comment, and a Jira operation through the connector's generic
  `executeWrite`) and hands a subagent's back. Whether a piece of work belongs
  under its product's parent is the `jira` skill's rule alone.
- **The cloud helper** (Claude Code: claude.ai/code, the Claude app, `claude --cloud`; the `cloud`
  feature). A cloud session is only a short helper the laptop starts while the developer is away
  (the policy's flow: AGENTS.md, "Only with `cloud` ticked"). The laptop
  gives it a brief, filled in from `.claude/templates/cloud-helper-brief.md`; the helper opens a draft
  PR early, keeps one PR comment titled "Status for the laptop session" up to date at each turn end,
  never touches Jira, chat, email or the servers, and never merges; the laptop reads the comment from
  GitHub when the developer is back. In the cloud, `session-role.js` tells the session it is a helper
  (it gets no checklist), sets the developer's git identity from the environment's
  variables and moves a clean, fresh clone to the integration branch; every guard ask is a one-time
  code (auto mode lets no prompt through), and PRs open over REST (no GraphQL there). Each developer
  sets up their own cloud environment once (never an organization-shared one, whose variables every
  member can read): paste the repo's generated setup script (`.agent-tooling/cloud-setup.sh`, which
  runs `npm ci` and builds each Pipfile's Python environment) into its Setup script (claude.ai/code,
  the environment's settings, and again whenever a re-sync changes it), add `AGENT_TOOLING_GIT_NAME` and
  `AGENT_TOOLING_GIT_EMAIL` to its variables, keep its network at Trusted, and sign in to the
  Supabase connector once (claude.ai, Settings, Connectors). One repo per session: a session with
  several repositories loads none of their hooks.
- **Runs clean up after themselves.** `worktree.js remove` and `sweep` run git with
  `core.longpaths` on, and delete what git leaves of a worktree it has let go of, links as links;
  the sweep also lets git forget a run worktree whose folder is gone, clears run folders git no
  longer lists (links only, never a real file, which it reports), and deletes the lane branches
  they held. After a run's PR merges it deletes the run's combined branch, its task branches and its
  worktrees, here and on origin (there, only a branch whose every own commit, the tip included, is
  the developer's). It also clears the worktrees subagents leave under
  `agent-worktrees/` or `.claude/worktrees/` (the Agent tool's isolation, Claude Code's own, a
  workflow's) once their branch is merged, with the same checks: a fresh claim, uncommitted changes,
  ignored files worth keeping or a lock other than a finished Claude Code session's keeps one.
  Each run's `new-run` writes its own copy of `orchestrate-run.js` beside the manifest, named after
  the run and its tasks; the git-policy guard accepts it while the rest is byte for byte
  the synced script.
- **In each repo**, `.agent-tooling/` holds the hand-owned `repo.json`, a vendored copy of the
  generator (`sync.js`, `lib/`, `adapters/`, `catalog/`, `blocks/`) and a generated `lock.json`: the upstream
  commit plus a hash of every owned file and of every managed block as written (`blockHashes`, so
  `install` can tell text written inside a block by hand from a toolkit change). Assets are not vendored twice; they exist only at their
  destination paths, pinned by the lock.
- **CI in each repo** runs `node .agent-tooling/sync.js check` (offline) and
  `node .claude/hooks/run-tests.js` (every suite). A PR run can narrow it with `CI_SKIP_WORKTREE=1`,
  `CI_AGENT_FAST=1` or `CI_AGENT_MINIMAL=1` (`run-tests.js`), and `CI_WORKTREE_PARTS=<part,part>`
  (`worktree.test.js`); unset, everything runs.

## What each tool gets

| | Claude Code | Cursor | Grok Build |
|---|---|---|---|
| SQL guard (Supabase writes: SQL, saved notebooks, running or deleting one, edge-function deploys and secrets, branches, projects, storage) | `PreToolUse`, regex matcher on the guarded tool names | `beforeMCPExecution` (every MCP call; the guard routes by name), `failClosed` | native hook file, same matcher (Grok does not translate MCP matchers) |
| PR guard (`gh pr create`) | `Bash` and `PowerShell` | `beforeShellExecution`, `failClosed` | `run_terminal_command` |
| Git-policy guard (merges, pushes, deletions, worktrees, ignored files, production workflows, `jira.js`, the developer's `~/.agent-tooling` folder) | `Bash`, `PowerShell`, `ExitWorktree`, `Agent`, `Workflow`, and the cloud's `send_message`, `send_later`, `create_trigger`, `update_trigger`, `fire_trigger` (a live confirmation code in the text is refused) | `beforeShellExecution`, `failClosed` | `run_terminal_command`, and the file tools `read_file`, `list_dir`, `grep`, `search_replace` and `write` (the developer's folder only) |
| Jira create guard (`createJiraIssue`: epic, sprint, assignee, title, also through the connector's `executeWrite`; the connector's `executeDestructive`: asks, and is denied in a cloud session; a subagent's Jira write, `executeWrite`'s included: handed back) | `PreToolUse`, matcher `.*__(createJiraIssue\|editJiraIssue\|transitionJiraIssue\|addCommentToJiraIssue\|addOrEditJiraIssueComment\|executeDestructive\|executeWrite)$` | `beforeMCPExecution` (every MCP call; the guard routes by name), `failClosed` | native hook file, same matcher |
| Asked actions (destructive SQL, infrastructure tools, prod EC2 (not a `ssm-run.js --read` check), force pushes, unverifiable merges, starting a production workflow, `jira.js delete`) | asks; in Bypass mode a guard's ask may not stop the action, so the policy has the agent ask in chat first (see the surface table); in a cloud session (auto mode, no prompt reaches the developer) a **one-time code**, as under Cursor, and Jira deletes are denied | blocks it with a **one-time code**; the developer replies `confirm <code>` in the chat and the agent re-runs it once | asks |
| A subagent's asked action | a guard's ask is denied with a `HAND BACK:` reason, and the main agent runs it after the same ask (a Jira write: denied outright, and the main agent makes it unasked on an issue its task tracks, asking otherwise); the ask list (prod EC2) denies a background subagent with no reason | denied with no code (the production-workflow, `jira.js` and raw `aws` write rules and the Jira guard with a `HAND BACK:` reason): the subagent hands it back | a prompt; the production-workflow, `jira.js` and raw `aws` write rules and the Jira guard hand it back instead |
| Confirmation hook (`confirm-ask.js`) | `UserPromptSubmit`, acting only in a cloud session, on Claude Code's own envelope | `beforeSubmitPrompt` (not failClosed: it never blocks a message) | |
| Pre-approved | read-only Supabase tools, the two SQL tools, `create_notebook` (its SQL judged by the guard), the Jira reads and writes (a create, judged by the Jira create guard, an edit, a transition, a comment; deletes still ask), under the `.mcp.json` server's name and the claude.ai connectors' (catalog `connectors`: the terminal's `claude_ai_*`, the cloud's `Atlassian_MCP` and `Supabase`), the cloud's session tools `send_message`, `list_sessions`, `get_session`, `list_events` and `get_event` (so one session reports to another and the laptop reads the helper it started without a click; starting, interrupting or archiving a session and scheduled tasks, `send_later` included, still ask, and the git-policy guard refuses a session message, reminder or scheduled task naming a live confirmation code issued on that machine), the GitHub PR read (a PR reply or thread resolve is not pre-approved, since `coderabbit-prompt.js` checks those first; in a cloud session's auto mode no guard watches the GitHub MCP writes, only the policy), non-prod EC2 targets, a read-only check on any target (`ssm-run.js --read`, which runs only its fixed read-only forms), `git add`, `git commit`, `git push`, `gh pr create`, `gh pr merge`, `gh pr view`, `gh pr checks`, `gh pr list`, `sync.js check`, `render` and `doctor`, `run-tests.js`, `coderabbit-prompt.js`, the features checklist (`lib/features.js`), the `jira.js` search (a read, a subagent's too) and writes (`comment`, `move`, `create`, `edit`; the guard judges a create as the connector's), the autopilot's handoff notes, each repo.json `scripts` command up to its first flag or `<placeholder>` | MCP allowlist + Auto-review steering (`.cursor/permissions.json`) | the same rules in `[permission]` |
| Context autopilot | `PostToolUse`, `UserPromptSubmit`, `PreCompact`, `PostCompact`, `SessionStart` | (none: Cursor compacts on its own) | (none) |
| Install notice (`check-installs.js`: a `package-lock.json` with no `node_modules`, outside a linked worktree and with none above it) | `SessionStart`, matcher `startup\|resume` | (none: no session-start event; the policy's setup rule) | (none) |
| Session start (`session-role.js`: the features checklist while `agent.features` is unset, else the features on, and with `tasks` the session's task file; in a cloud session only a helper line, the developer's git identity and the integration branch) | `SessionStart`, matcher `startup\|resume\|clear\|fork` | (none: the agent reads the setting at its first reply) | (none: the same) |
| Jira milestone hook (`jira-milestones.js`) | `PostToolUse`, matcher `Bash\|PowerShell` and the Jira write and Jira search tools; `UserPromptSubmit`, no matcher (the sweep's prompt record) | (none: the policy's rule) | (none: the policy's rule) |
| Open-tasks check (`check-open-tasks.js`) | `Stop`, reading the session's `.agent-tooling/state/tasks/<session id>.json`; in a repo with Jira, also holds a session that tracks a task once when no Jira sweep followed its latest prompt | `stop`, `--cursor`, `loop_limit` 1, not failClosed, reading `.agent-tooling/tasks.json` | `Stop` (identical to Claude's, so it runs once), reading the session's `plan.json` |
| MCP servers | `.mcp.json` | `.cursor/mcp.json` | `[mcp_servers]` |
| Rules | `.claude/rules/` (rendered; scoped by `paths:`) | `.cursor/rules/` (the source) | `.claude/rules/` (all of them, always) |
| Skills | `.claude/skills/` | `.claude/skills/` (a `.cursor/skills/` skill of the same name wins, so adoption deletes the old copies) | `.claude/skills/` |
| Subagent model | pinned in the agent file (scout `sonnet`, verifier `sonnet`, lead and reviewer `opus`), else the session model; effort per agent file; spawn depth 2 (a lead's helpers spawn nothing), 15-minute stall timeout | the `.cursor/agents/` copy's real id, else the session model | the `.grok/agents/` copy has no model: the session model |

Every hook handler has a 30 s timeout. Grok's default is 5 s, after which a hook fails open.

## What each surface loads

Claude Code runs in more places than the terminal, and the toolkit is built for the terminal and the
desktop app **equally**: every row below is true in both, or says what differs. Evidence is a dated
live check or a first-party doc; no evidence is "test pending". Engine versions: terminal 2.1.296,
desktop app 2.1.308 to 2.1.309 (audit of 2026-10-28, `docs/spikes.md`).

| Behaviour | Terminal | Desktop app (local session) | Cloud session (claude.ai/code, the Claude app) | Verified |
|---|---|---|---|---|
| Settings, hooks, permissions, `.mcp.json`, skills, agents, rules | read from the repo | same files, same hooks | the same, from the clone, in a session with one repo (one with several loads no hooks); no user settings, no auto memory | 2026-10-28, app 2.1.309: every hook event the toolkit registers fired; cloud: the 2026-11-04 probe |
| Context autopilot (warning, note, hold, instructions, first message, archived summary) | works | works, step for step; costs about 20k more tokens per request, and moving a session in adds about 50k at once | the same hooks; the cloud sets its own compaction trigger | 2026-10-28, one real compaction in the app; cloud: test pending |
| Idle compaction (about 54 minutes idle) | not seen | happens whatever the size; the autopilot gives it the standing instructions and never holds it | not seen; an idle VM pauses, and is reclaimed later | 2026-10-28 (the audit's A2); `context-autopilot.test.js` pins the code path |
| Hook deny | blocks in every mode | blocks in every mode | blocks (auto mode) | 2026-10-28, both; cloud: the 2026-11-04 probe |
| Hook ask (destructive SQL, infrastructure tools, force push, production merge or workflow, raw aws writes) | prompts in Manual and Auto; Bypass skips it by implication | recorded as a one-time approval in every mode | never reaches the developer (auto mode), so every guard answers with a one-time code instead (`cloudAsk`), confirmed by `confirm <code>` | **P2: test pending** (the live check below); cloud: `confirm-ask.test.js` |
| Ask rule (production EC2, raw `aws ssm`, `jira.js delete`) | prompts in every mode | prompts in every mode | does not stop the action (a production command ran unasked in the probe): the guards judge each of these themselves, by code (Jira deletes: denied) | 2026-10-28, docs; cloud: the 2026-11-04 probe |
| Always-confirm actions in Bypass | the policy asks in chat first | the policy asks in chat first | no Bypass in the cloud; the code covers them | policy line, `blocks/agents-policy.md` |
| Production `ssm-run.js` | the hook asks for any target repo.json does not mark non-production, however the script is spelled (the ask rule only knows the main checkout's targets); a `--read` check through the synced script runs unasked on any target (its allowlist refuses anything else before sending it); a command that names `ssm-run.js` in a spelling the guard cannot read as a call (behind `env -i`, `sudo -E`, `exec` or `xargs`, by a path to node or a quoted runtime, the script run itself, another case, no extension, a command substitution in a judged call) asks too, a subagent handed it back (the same for `jira.js`), unless the line is only read-only and git commands that name it (a git alias that starts with `!`, `--exec` and the like run commands, and a heredoc body an interpreter reads, as in `node - <<EOF`, is code, not text) | same | the same rules, by code; a cloud helper runs no server step (no SSO, no key), so the script fails there and says so | unit tests, `check-git-policy.test.js`, `ssm-run.test.js` |
| Connector tool names | `mcp__atlassian__*` (the `.mcp.json` server) and `mcp__claude_ai_Atlassian_MCP__*` | the same, and `mcp__<uuid>__*` | `mcp__Atlassian_MCP__*`; Supabase `mcp__Supabase__*` or `mcp__<connector uuid>__*` (the `.mcp.json` servers are refused by the proxy) | 2026-10-28, the 2026-11-04 probe and a 2026-11-10 cloud session (Supabase under a uuid); matchers read only the name's end, pinned by `test/surface-parity.test.js` and `check-destructive-sql.test.js` |
| Jira create fields | `issueTypeName`, `assignee_account_id` | `issueType`, `assignee`, `assignToSprint` (the connector) | the connector's | the create guard reads both shapes |
| Jira writes that clear a milestone | the server's four write tools | those, `addOrEditJiraIssueComment` and `createJiraIssue`, on any prefix, also through the connector's `executeWrite` (read as the tool it names) | the same, on any prefix | `jira-milestones.test.js` |
| Jira deletes | `jira.js delete`, confirmed; the connector's `executeDestructive` asks | the same | denied: they stay on the laptop | `check-git-policy.test.js`, `check-jira-create.test.js` |
| Jira reads (`jira.js search`, the sweep's included) | plain lines, no connector card; unasked, a subagent's too | the same | allowed, but jira.js finds no credentials there (Jira stays on the laptop) | `jira.test.js`, `check-git-policy.test.js`, `jira-milestones.test.js` |
| GitHub | `gh` | `gh` | GraphQL is refused, so `gh pr` fails: the guards, the review helper and `worktree.js` read PRs over REST (`lib/gh-rest.js`), and the helper opens its PR over REST, judged as `gh pr create` (it never merges; a REST merge is denied); review threads read as unverified | `gh-rest.test.js`, `check-git-policy.test.js`, `check-pr-sync.test.js`; the thread route: test pending |
| Git identity | the developer's | the developer's | Anthropic's noreply address, replaced at each start from the environment's variables (`AGENT_TOOLING_GIT_NAME`, `AGENT_TOOLING_GIT_EMAIL`); no `Claude-Session:` trailer (`attribution.sessionUrl: false`) | `session-role.test.js`; the cloud's own git config: test pending |
| Slash commands | `/mcp`, `/add-dir`, `/workflows`, `/config` | Settings > Connectors, "+ > Add folder", the Tasks pane, Settings > Claude Code | claude.ai Settings > Connectors; `/config` opens Settings > Claude Code in the browser | every command is written with its app equivalent (`test/surface-parity.test.js`) |
| The Supabase MCP's own confirmation of a destructive statement | prompts | **P7:** came back "declined" at once, twice, with no prompt (2026-10-28) | the connector's: test pending; the SQL guard's code stands before it | test pending; fallback: the agent writes the migration to a file and the developer runs it in the Supabase SQL editor or from a terminal session |
| Background helpers, shells and workflows across a restart | stop with the session | stop on a restart and on an in-app engine update | stop when the VM is reclaimed; workflows can be relaunched | 2026-10-28; recovery rule in the policy (resume, rerun, `worktree.js progress` and `result`) |
| Side sessions | none | the app offers them for parallel steps | none | policy: code work runs through orchestrate worktrees; side sessions only when asked |
| The features checklist and the task file (one list per session, `.agent-tooling/state/tasks/<session id>.json`) | the same hook; the session-start line names the file | the same | no checklist: a helper the laptop starts | unit tests (`session-role.test.js`, `features.test.js`, `check-open-tasks.test.js`); live check pending: a first session with `agent.features` unset shows the checklist |
| PowerShell profiles and PATH changes | read at start | not read; quit and reopen the app after a PATH change | Linux: no PowerShell | 2026-10-28 |
| Doctor | reports the terminal's version | also reports the app's (`AI_AGENT`) and the update path | a cloud mode: the identity and the installs | `sync.test.js` |

**P2, the live check** (10 minutes, in each surface, in Manual, Auto and Bypass): three harmless
commands; each result is read from the transcript and recorded in the table above.

- `node .claude/scripts/ssm-run.js prod` (no remote command: prints usage): the ask rule should prompt everywhere;
- `aws ec2 create-tags --dry-run --resources i-00000000000000000 --tags Key=parity,Value=check`: the hook ask should prompt in Manual and Auto; Bypass is the open question;
- `gh pr merge 999999 --admin`: the hook deny should block everywhere.

Not the local terminal or app:

- **Cloud sessions** (claude.ai/code, the Claude app, a desktop cloud session) are a column of the
  table above, and "The cloud helper" above is their setup. A single-repo session applies the repo's
  permissions, hooks, env, skills, agents and rules; a session with several repositories applies
  none, so work that spans repos (an orchestrated run across them) needs a local session. Each
  developer pastes the repo's generated setup script (`.agent-tooling/cloud-setup.sh`) into their
  own cloud environment once.
- **The IDE extensions** read the same settings files and hooks as the terminal.
- **Auto mode outside the local app** (Slack, `claude -p`, a headless run): anything that needs an
  approval is denied, an asked guard action included. That is why each repo.json `scripts` command is
  pre-approved: a teammate's simple ask must not stop at a prompt nobody sees.
- **AGENTS.md** loads natively from v2.1.277 when no `CLAUDE.md`, `.claude/CLAUDE.md` or
  `CLAUDE.local.md` exists. The setting that controls it is per user and cannot be committed
  (`sync.js doctor` checks it).
- **Slack** has no in-Slack approval: an asked action waits until someone opens the session at
  claude.ai/code and approves it there. (Test pending.)
- **Cursor and Grok Build** load what "What each tool gets" above lists; neither has a session-start
  event, so the install notice is the policy's setup rule there.

What a repo cannot commit, a person sets up once: each developer's cloud environment (the setup
script, `AGENT_TOOLING_GIT_NAME`, `AGENT_TOOLING_GIT_EMAIL`) and their connector logins (Supabase). `sync.js doctor` names what is missing, in a cloud session through its cloud mode.

### Change the toolkit: the surface rule

Every toolkit change states its effect in **every** surface (terminal, desktop app and cloud session)
and updates its row in the table above, or says "no surface impact" and why. Depend on nothing only one surface has:
no slash command without its app equivalent in the same sentence, no hook that branches on
`CLAUDE_CODE_ENTRYPOINT`, no matcher that names one server. A cloud session lacks things the
laptop has (a prompt that reaches the developer, GraphQL, a clipboard, an SSO login): branch on
`CLAUDE_CODE_REMOTE=true` only to stand in for one of those, and test both answers. `test/surface-parity.test.js` pins what a
test can pin (no CI can run the desktop app, so it stubs the app's entrypoint); the rest is the
"Surface parity checked" box in the pull request template.

## Platform limits

Parity stops where a tool cannot do something. Here is how each limit is handled:

| Limit | Handling |
|---|---|
| Cursor cannot pause an MCP call, and its Auto-review can run an asked shell command unprompted | the guards never rely on Cursor's `ask`: they deny with a code bound to that exact action in that chat, and the developer's `confirm <code>` reply lets the identical retry through once (see below) |
| Cursor on Windows runs every hook through Windows PowerShell 5.1, which puts a byte-order mark before the input and reads non-ASCII text in the ANSI code page ("café" arrives as "cafÃ©") | the guards honour the mark and restore the text; an input they still cannot parse is denied in Cursor's own format (an answer in Claude Code's format is ignored by Cursor, and once let a force push through) |
| Cursor also runs the `.claude/settings.json` hooks, as `preToolUse`; on Windows `${CLAUDE_PROJECT_DIR}` does not expand there, so those copies exit without an answer | Cursor ignores them; its own `.cursor/hooks.json` registrations are what enforce |
| Cursor's plugins (for example its Supabase plugin, the real hosted server) reach every workspace, and no repo file can switch them off | the SQL guard does not care which server a call goes to, so it covers them too |
| Cursor's IDE may read the MCP allowlist only from `~/.cursor/permissions.json` | `sync.js doctor --fix` adds the read-only tools there (only those: the home file applies to every workspace, so on such a release Cursor still asks before a Jira write) |
| Grok silently drops `.claude/` hooks and permissions once `[claude_compat] imported = true` is set (by `/import-claude`, or by dismissing its prompt) | Grok also gets native `.grok/` files, which that marker does not touch; Grok de-duplicates the identical handlers |
| Grok loads no project hooks until the folder is trusted | `sync.js doctor` says so and gives the one command: `grok --trust inspect`; it also lists the untrusted sibling repos (those holding `.agent-tooling/repo.json`), since a Grok run must have every repo it reaches trusted |
| Grok on Windows loads no project hooks at all from a folder whose path is 187 characters or longer, and says nothing (rules and permissions still load) | `sync.js doctor` reports such a path, for this repo and its siblings, and notes when a repo's path leaves under 40 characters for run worktree names; clone the repo somewhere shorter |
| Grok's leads are not yet proven under the git guards (Grok live QA waits on xAI usage) | the Grok exception: a Grok lead runs no git write and no `gh` command, and the root session commits its work and runs every other git and PR action |
| Cursor marks its agents' commits and PRs as its own (a `Co-authored-by: Cursor` trailer) while Attribution is on, the default; the merge guard refuses such commits | `sync.js doctor` reads the IDE's Commit Attribution and PR Attribution toggles (its settings store, read-only) and the CLI's `~/.cursor/cli-config.json`, and names the fix; `--fix` leaves them alone |
| Cursor's file-read tools are beyond the hooks, so they can still open `~/.agent-tooling`; Grok's native Read and Edit deny rules match only a path written with a literal `~` | Claude Code's settings deny `Read(~/.agent-tooling/**)` and `Edit(~/.agent-tooling/**)`; Grok gets the same native denies, plus the git-policy guard on its file tools (`read_file`, `list_dir`, `grep`, `search_replace`, `write`), which judges the path as written (through `~`, `$HOME` or `%USERPROFILE%`, relative to the session, or behind a Windows local prefix: `\\?\`, `\??\`, or `\\<host>\C$` for a loopback address or this machine's own name; an admin share of any other host asks) and as the file system resolves the part of it that exists (an 8.3 short name, a junction or a link, and on POSIX a `..` after a link; a network path is never resolved, which could wait on the network), and denies any path that names the folder beside its credentials or confirmation store (which input field holds it is not verified live, so every likely one is read, and a call with none asks); every tool's shell guard denies a command naming the folder, and the rule is in AGENTS.md. Like every guard here, this stops mistakes, not sabotage |
| Grok runs MCP tools through its `use_tool` dispatcher, so a hook sees the tool's arguments one level down (`toolInput.tool_input`) | the guards read them there, only under Grok and only when the dispatcher names the call's own tool; anything else is asked about |
| Grok's permission prompt pre-selects "Yes, and don't ask again for anything (always-approve mode)", which approves every later ask in that session | developers answer a guard's prompt with "Yes" (this once) or "No" |
| No Cursor hook can see its `todo_write` list | its agent keeps a local mirror, `.agent-tooling/tasks.json` (gitignored), which the open-tasks check reads |
| Grok's `plan.json` (its `todo_write` list) is documented but its shape is not verified live | the open-tasks check reads it as a `todo_write` list and fails open on any other shape |
| Each tool also runs another's hook files (Grok: `.claude/settings.json` and `.cursor/hooks.json`; Cursor: `.claude/settings.json`) | the open-tasks check acts on a Cursor stop only through Cursor's `--cursor` registration, and on a Claude Code or Grok stop only through the others |
| Cursor cloud agents run no MCP hooks, and anyone who can message one could answer a code | the same rules as every agent; where a rule asks, no code is issued and the step waits for the developer; no Supabase access in cloud agents |

### Confirmations under Cursor

One ruleset in every tool: wherever Claude Code and Grok ask, Cursor asks too, by code.

- **The code** is bound to the exact command (or MCP call with its arguments), the checkout, the
  conversation and the Cursor user, and expires after 10 minutes. It allows one run: every guard
  that asks about that command, on that attempt. Running it again needs a new code.
- **Only the developer's whole message counts.** `confirm K7Q2PX` approves; a code inside a longer
  message never does (Cursor also routes queued messages and app prompts through the same hook). One
  reply can clear up to four codes (`confirm K7Q2PX M4R8TW`): all of them, or none if one fails.
- **No code** for a subagent (it cannot wait for the developer: hand the command to the main agent)
  or a cloud agent (the step waits for the developer), nor for a call the guard cannot pin down.
- **The agent cannot confirm for itself.** It sees the code, so the git-policy guard denies, in every
  tool, any command that runs the confirmation scripts, names the developer's `~/.agent-tooling`
  folder (the store and the Jira credentials) or carries a live code. Like every guard here, this
  stops mistakes, not sabotage: an agent writing the store with its file-edit tool is beyond what
  hooks see.
- **Hard stops stay hard** in every tool (a merge GitHub does not report `CLEAN`, `--admin`, pushing
  to or deleting production, deleting a long-lived branch): a code never overrides a deny.
- **A Claude Code cloud session** uses the same codes (`lib/guard-core.js` `cloudAsk`), for the same
  reason: in its auto mode neither a hook's ask nor a permission ask rule reaches the developer. A
  code there is bound to the session id (Claude Code sends no conversation id), `confirm-ask.js`
  reads the reply on Claude Code's `UserPromptSubmit` (only in a cloud session), and a subagent's
  ask is still handed back, never given a code.

## Known gaps

What the guards do not cover yet, each with what stands in for it. Like every guard here, they stop
mistakes, not sabotage.

- **Approving a waiting deployment.** Approving a run that waits on a protected environment (the
  `pending_deployments` API, or the Actions page) also sends work to production, and no guard judges
  it. The environment's own protection rules (required reviewers, a wait timer) are the only gate.
- **A production workflow in another repository.** The guard follows a workflow that calls a listed
  one through a local `uses: ./.github/workflows/<file>`, but not through a remote
  `uses: <owner>/<repo>/.github/workflows/<file>@<ref>`. List such a caller in `productionWorkflows`
  yourself.
- **A claim records its owner's transcript.** `remove` and `release` run outside any agent session,
  so they judge a claim by the transcript path the claim recorded: a finished subagent (its last
  message is the result that ended its turn) lets go at once, a quiet one after 15 minutes (up to 60
  minutes while it is inside one tool call). A claim
  whose owner's transcript cannot be found (an older claim, another tool) counts as live for 60
  minutes after its last ref write. To free one before that, run `worktree.js release <run> <task>`,
  or `worktree.js release --worktree <path>` for a worktree outside a run, which refuses while the
  owner still looks live unless `--stopped` says the main agent stopped it.
- **Inline code that loads `jira.js`.** The `jira.js` rule judges a command that runs the script
  (`node .claude/scripts/jira.js delete ...`), and a command that names it in a spelling the guard
  cannot read as a call asks (see the production `ssm-run.js` row). `node -e` code, or another script,
  that builds the name (`'ji' + 'ra.js'`) and deletes through it is not seen. The policy's "never
  route around a guard" covers it.
- **Grok's subagent marker is untested live.** The subagent rules read a Grok child by its
  `subagentType` marker as designed, and the guard suites pin that a Grok root session without it is
  not a subagent; the live check (spike S9) waits for Grok's QA, as do Grok's leads (the Grok
  exception).
- **The skip detector reads the word, not the run.** The orchestrator counts a plan check whose
  summary says "skipped" (with no count before it) as not run, so a real run whose summary only
  mentions the word ("none skipped") fails its verify. It fails closed: a false skip costs a rerun,
  never a pass.
- **Task briefs are not hash-bound to the approved plan.** The Workflow guard binds a build run to the
  plan file's sha256 and checks that every task id appears in the approved plan, but not the brief
  each task carries. Each lead's prompt names the approved plan file, the authority a brief is read
  against.
- **Jira edits, transitions and comments are not judged.** They run without a prompt (the
  developer's yes, 2026-11-11), and the Jira create guard judges creates only, so an edit could clear
  what it checked on the create (the assignee, the epic, a title naming the assignee) or move someone
  else's issue, and the connector's comment tool can rewrite an existing comment (given its id) or,
  on a service desk, post one customers see.
  A subagent's Jira write is handed back to the main agent; the main agent follows the `jira` skill.
  Until Grok's live check (spike S9), a Grok root session that sent the child marker would have its
  own Jira writes handed back too, and a Grok child that did not send it would have its Jira writes
  run unasked (Grok pre-approves them). On the cloud connector, looking up an issue's transitions
  goes through its generic read, which still asks.
- **Whether a scheduled or peer message reaches the confirmation hook as typed text** is not checked
  live. `send_later` and the scheduled-task tools stay asked (auto mode's classifier judges them in a
  cloud session), and the git-policy guard refuses any of them, or a `send_message`, that names a live
  code issued on that machine. The store is per machine, so another session's code relayed through
  this one is invisible to the guard: the policy's rule (no session forwards, relays or schedules a
  code) is all that stops it.
- **What the Atlassian connector's `executeWrite` runs is read off its name.** It runs any of the
  connector's write operations by name, in every Atlassian product. The guard counts an operation as
  a Jira write unless its name names another product (Confluence, Compass, Bitbucket, Trello, Loom)
  and neither Jira nor an issue: a subagent's is handed back, and the main agent's `createJiraIssue`
  is judged as a create. Another product's operation whose name names none of those is handed back
  too (the main agent runs it), and a Jira create under any other operation name is not judged.
  `executeWrite` is never pre-approved, so the main agent's call still stops at the permission
  prompt; the policy's "never route around a guard" covers the rest.
- **Review threads in a cloud session.** Their resolution is GraphQL only, which the cloud refuses,
  so the review helper reads them as unverified (the laptop checks the PR page and merges). The cloud
  names its own review-thread route (`…/ccr/review_threads`) but not its shape; wiring it in waits
  for a live check.
- **A quoted local S3 source starting with `<` or `>`.** The aws rule reads such a word as a
  redirection, so `aws s3 cp '<notes' s3://bucket/key` counts as a read of the bucket and runs
  unasked. A file so named is rare; the caller's AWS permissions are the only gate.

The live spikes behind the orchestrated runs' design, and what each one changed in the build, are
recorded in [docs/spikes.md](spikes.md).

## Commands

From a Marshal checkout:

```
node sync.js install --repo <path> [--adopt]
node sync.js init --repo <path> [--yes]
node sync.js update --repo <path> [--adopt] [--dry-run]
```

`install` is the one command for a person: it installs the toolkit in a repo, and the same command
updates it later ([docs/INSTALL-AND-USE.md](INSTALL-AND-USE.md)). It runs every step of
"Adopt a repo" no person needs to decide, through the same functions as `init`, `update` and `check`:

1. it stops when the toolkit copy is older than the one the repo was last synced from, or does not
   have that commit (the lock's `upstream.commit`) at all, since a sync from it would undo newer
   guards; a commit on another branch of the toolkit's history is only named;
2. it keeps the repo's `.agent-tooling/repo.json`, or writes one from what `init` detects, with
   `productionDeploysOnMerge` set to `true` (the safe answer for someone installing alone); until the
   file is committed, every run lists its settings in plain words, with how to change each;
3. it sets the scout's and verifier's pinned lines (`model:`, `effort:`, and the scout's `tools:` and
   `readonly: true`, which only narrow it) and nothing else in those files, keeping their line endings;
4. it moves a repo's own skill from `.cursor/skills/` to `.claude/skills/` (never one git ignores,
   which is one person's own, and never out of a folder outside the repo), and deletes an old copy of
   a skill the toolkit ships (an excluded or conditional one too) when git holds every byte of it;
5. it syncs (`update`). A file it would replace, a toolkit file changed by hand since the last sync
   that it would put back, one changed by hand that it would delete, or a file with text written by
   hand inside a managed block (the lock's `blockHashes`; with a lock older than those, any block the
   sync would rewrite), goes only when git holds every byte of it,
   line endings aside (a gitignored, assume-unchanged or changed file is not held), so the
   old copy stays in git (`git diff` shows it before the commit); otherwise it stops with the exact
   `git add` and `git commit` to run for a file git already tracks, on a new branch. A gitignored file,
   or one git never had, may be personal or hold keys, so it is never committed: the step says to copy
   out what is needed, and then `--adopt` (the closing command carries it when it is the one way on).
   `--adopt` overrides; the report names every such file either way;
6. it adds the `.gitignore` lines that re-include exactly what git would hide (the folder a nested
   `lib/` rule matches, the file a `*.js` rule matches) of the toolkit's files, `repo.json` and the
   files holding a managed block (`AGENTS.md`), before the toolkit's local-only block. A rule in a
   shared `.gitignore` that hides a whole top folder (`.claude/`, or `.*` for every dot folder) stays:
   `!/.claude/` and then `/.claude/*` hide everything inside as before, and the toolkit's items are
   re-included after them. A rule only the person's own git settings hold (their global excludes
   file, `.git/info/exclude`) gets `!/.claude/` alone, so the shared file hides nothing more for
   anyone else, and the report says so;
7. it runs `check`.

It stops with one plain step each only where a person must decide: a `CLAUDE.md` (committed, or new
and about to be) whose content must move to the end of `AGENTS.md` (below its last managed block), a
file it would replace, put back or delete that git does not hold (it also names any file `--adopt`
would delete), text written inside a managed block that git does not hold, an old skill copy git does
not hold, an older toolkit copy, a folder that is not a repo's top folder (or is the toolkit, or
another clone of it), a repo with an integration branch whose folder is on the production branch
(checked before anything is written), and any other `check` finding. An error on the way (a link
where a file should be, a file it may not write) is a step too. A personal `CLAUDE.local.md` git does
not track is only named. Its report also says to commit, from `git status` (so a run that only
confirms an earlier one's work still says it), with the exact commands: a new branch, `git add` of
the toolkit's top folders and files the install changed (and a deleted nested `CLAUDE.md` by its
exact path), naming any file in them the install did not write or change, the commit, the push and
`gh pr create` (with `--base` for an integration branch). The branch name is free here and on
`origin` as far as the clone knows (`-2` when the day's is taken), no branch is made when the repo is
on one of its own already, and a repo with no commit yet gets only the "A brand-new repo" step. When
git refuses the folder (dubious ownership), the step shows git's whole message. It names
the CI steps when CI lacks them, and the doctor. It is safe to run again: once the repo is set up, a
second run changes nothing (`update` now reports the files it `changed`). Exit 0 means installed and
clean.

`init` starts a repo new to the toolkit ([docs/ADD-A-REPO.md](ADD-A-REPO.md)). It reads the repo:
its name, production branch (`origin/HEAD`), a `dev`, `Dev` or `develop` integration branch, the
checks GitHub requires (through `gh api`; none when that fails), its deploy, release, rollback and
terraform workflows, and starter checks from `package.json` or `pyproject.toml`. It shows the
`repo.json` that makes. With `--yes` it writes that file and the starter scout and verifier, never
over a file that exists, prints the `.gitignore` and CI lines the repo still needs, and runs
`update --dry-run`.

`update` vendors the generator, installs the assets, renders every tool's files, updates the managed blocks
(`.gitattributes`; `.gitignore`, for the paths that must stay on each machine: `.claude/worktrees/`,
Claude Code's `.claude/settings.local.json` (one developer's own permission rules), the review
helper's `.claude/.cache/`, the autopilot's
handoff notes, Cursor's task-list mirror, a stray copy of the Jira credentials and
the EC2 targets file; and
`.prettierignore` when the repo has one) and writes the lock. It never
replaces a file it does not already own unless `--adopt` is given, and it reports each one it
replaced. Files it owned before but no longer needs are removed, unless they were changed by hand
since the last sync: those are kept and reported (`--adopt` removes them too). A repo with no
`.claude/agents/scout.md` or `verifier.md` gets a starter of each (from `templates/agents/`): the
repo's own from then on, never overwritten and not in the lock.

From a repo:

```
node .agent-tooling/sync.js render      # after editing .agent-tooling/repo.json
node .agent-tooling/sync.js check       # CI: exit 1 on any drift
node .agent-tooling/sync.js doctor      # what this machine still needs (add --fix to apply the safe part)
```

`check` reports:

- a hand edit to any owned file or to the vendored generator;
- a `repo.json` or `.cursor/rules` change that was never rendered;
- a stale managed block;
- a forbidden second copy (`.agents/`, a skill left in `.cursor/skills/` other than OpenSpec's own or
  one git ignores,
  a hand-made `.claude/rules/` file, a hand-made `.cursor/agents/` or `.grok/agents/` file);
- a `.claude/agents/` change that was never rendered (a stale Cursor or Grok copy);
- a committed `CLAUDE.md`, `.claude/CLAUDE.md` or `CLAUDE.local.md`, at any depth: Claude Code reads
  AGENTS.md only when none of them is in its working directory or above, so one would silently
  switch AGENTS.md off for everyone (the repos keep no CLAUDE.md; AGENTS.md is the one instruction
  file every tool reads);
- frontmatter Cursor cannot parse, in any agent or skill;
- a missing scout or verifier in `.claude/agents/`, or one whose frontmatter is wrong for some tool:
  a scout or verifier not on `model: sonnet`, a missing `tools:`, a scout
  without `readonly: true` or with tools beyond Read, Grep and Glob, and the Claude Code effort
  (`medium` for the scout, `low` for the verifier);
- in any agent, a `model:` other than `sonnet`, `haiku` or `opus`;
- a workflow `productionWorkflows` lists that `.github/workflows/` lacks (the guard matches by file
  name, so a renamed production workflow would start unasked);
- an owned path, `repo.json` or a file holding a managed block (`AGENTS.md`) that `.gitignore` hides;
- a local-only path (`.claude/worktrees/`, `.agent-tooling/state/`, the EC2 targets file) that git would track.

A hand edit is fixed upstream and re-synced, never in place.

## `.agent-tooling/repo.json`

```jsonc
{
  "schemaVersion": 1,
  "name": "Example",                        // display name used in generated text
  "tools": ["claude", "cursor", "grok"],    // optional; all three by default
  "branches": {
    "production": "main",                   // no agent ever pushes to it; agents merge PRs into it
    "integration": "dev",                   // optional; null (the default) for a single-flow repo
    "tempPrefixes": ["wt/", "claude/", "cursor/", "worktree-", "bugfix/", "feature/", "fix/", "chore/"],  // optional; these are the defaults
    "productionDeploysOnMerge": false       // optional: true only when the merge itself deploys production (an agent's merge there then asks once); a build on merge promoted by a separate dispatch is false
  },
  "ci": { "requiredChecks": ["ci"] },       // must be green before an agent may merge; optional, none by default
  "jira": {                                  // or null; reviewStatus, onHoldStatus (the board's on-hold status, e.g. "Pending") and site (https://<name>.atlassian.net, for jira.js) optional
    "projectKey": "EX", "bugIssueType": "Bug",
    "epics": [{ "key": "EX-1", "name": "App" }, { "key": "EX-2", "name": "Other" }],   // every new task or story goes under one
    "sprintField": "customfield_10020"     // the sprint field: every new task or story joins the active sprint
  },
  "productionWorkflows": ["deploy-production.yml", "rollback.yml"],   // optional: starting one asks (see below)
  "secrets": [                               // optional: where each secret lives, so no agent guesses (see below)
    { "name": "app-prod", "store": "AWS Secrets Manager (eu-west-1)", "purpose": "the email provider's API key" }
  ],
  "scripts": [                               // optional: ready-made commands, pre-approved in every tool (see below)
    { "name": "Email preview", "command": "npm run email:preview -- --to <address>", "purpose": "sends one email preview" }
  ],
  "mcp": { "servers": ["supabase", "chrome-devtools", "atlassian"] },   // from catalog/mcp-servers.json; optional, none by default
  "ec2": {                                   // or null
    "region": "eu-west-1",
    "localTargetsFile": ".agent-tooling/ec2-targets.local.json",       // only for "local" targets (the sync gitignores it)
    "targets": {
      "prod":    { "tier": "prod",    "name": "app-prod",    "filters": ["Name=tag:Name,Values=app-prod"] },
      "staging": { "tier": "staging", "name": "app-staging", "filters": ["Name=tag:Name,Values=app-staging"] }
    }
  },
  "hooks": { "cursor": { "afterFileEdit": [{ "command": "..." }] } },   // extra per-tool hooks, kept as given
  "claude": {
    "settings": { "worktree": { "bgIsolation": "none" } },              // merged into .claude/settings.json
    "compaction": { "start": 550000, "deadline": 650000 }               // optional; the autopilot's range on a 1M window
  },
  "worktrees": { "rebuildable": [".gradle", "*.cache"] },               // extra never-at-risk ignored paths
  "skills": { "exclude": ["triage", "to-issues"] },                     // shipped skills this repo does not want
  "checks": {                                                            // rendered into .claude/workflow.md
    "packages": {                                                        // in build order
      "api": {
        "label": "API",                     // optional display name
        "paths": ["packages/api/"],         // optional: what makes it "touched" (absent = always)
        "cwd": "packages/api",              // optional default directory for its commands
        "quick": ["npm run type-check"],    // optional: the nearest check after each change
        "verify": ["npm run type-check", { "run": "npx vitest run <paths>", "cwd": "packages/api" }],   // required: the done gate
        "prePush": ["..."],                 // optional: before a push, instead of verify
        "needs": ["shared"],                // optional: packages to rebuild first when they changed
        "note": "one line"                  // optional
      }
    },
    "always": ["npm run format:check"],     // optional: whenever anything changed
    "full": ["npm run build"],              // optional: the CI-equivalent run, only when asked
    "run": { "command": "npm run dev", "note": "ports, credentials" }   // optional: how to run the thing
  },
  "workflow": { "passes": ["shared types", "API", "web app", "tests"], "openspec": true }   // optional
}
```

The smallest valid file is `{ "schemaVersion": 1, "name": "Example", "branches": { "production": "main" } }`:
everything else takes the defaults above, the same ones the guards apply at run time. An unknown key
is refused, inside `branches`, `ec2`, its targets and `mcp` too.

A command is one command: `&&`, `||` and `;` are refused (Windows PowerShell 5.1 rejects the first
two), so a directory goes in `cwd` instead. `<paths>` and `<name>` are left for the agent to fill in.
`skills.exclude` drops a shipped skill; excluding one later needs `update`, which removes it.

**A Python environment in run worktrees.** The verifier runs a package's checks inside the run's
worktree (`<repo>/agent-worktrees/<run>-<task>`). pipenv keys an environment by the project's path,
so a plain `pipenv run ...` there builds a fresh environment (slow with heavy packages) or fails.
Point pipenv at the main checkout's Pipfile instead, so every worktree reuses the main checkout's
environment while running its own code:
`PIPENV_PIPFILE="$(git rev-parse --path-format=absolute --git-common-dir)/../<package>/Pipfile" pipenv run python -m pytest <paths>`,
with `cwd` the package (the git common dir is the main checkout's `.git` in the main checkout and in
every worktree). The form is POSIX shell (Git Bash on Windows). Before adopting it, check once from a
worktree that `pipenv --venv` names the main checkout's environment and that
`python -c "import <module>; print(<module>.__file__)"` points into the worktree (an editable install
would point at the main checkout).

**`productionWorkflows`** names the workflow files in `.github/workflows/` that reach production (a
deploy, a rollback, infrastructure). The git-policy guard asks, in every tool (Cursor: a one-time
code), before `gh workflow run`, `gh run rerun` or the dispatch and rerun API calls start one of them,
a workflow that calls one through `uses: ./.github/workflows/<file>`, or anything it cannot tell
apart from one (an id, an unknown name, a variable, another repository, any rerun or repository
dispatch). A subagent hands it back. With no list nothing changes, and a `repo.json` the guard cannot
read asks too.

**`secrets` and `scripts`** render into AGENTS.md's repo facts, so an agent knows where a secret
lives (it fetches one when a task needs it, never from a `.env`) and which ready-made command does a
common job, such as an email preview, for a teammate who simply asks. Each field is a non-empty
string; never put a secret's value here. Each script's command, up to its first flag or
`<placeholder>`, becomes a pre-approved prefix in every tool (Claude Code `Bash(...)` and
`PowerShell(...)`, Grok's `[permission]`, Cursor's Auto-review steering), because the desktop app,
Slack and auto mode refuse a command that needs an approval nobody can give. So a command is one
plain command (no `|`, `&`, `;`, `<`, `>`, backtick, `$` or line break outside a `<placeholder>`)
whose pre-approved part names the one fixed thing that runs: at least two words, ending on a
repo-relative file (no `..`) or a fixed script name, never on a `<placeholder>` or a launcher
(`run`, `exec`, `npx`, `tsx`, `node`, `cmd /c`, `env`, `timeout` and the like), with no wildcard,
quote or bracket, and never covering what a tool asks before (a production box, a raw SSM call, a
Jira delete, a production workflow). So `npm run email:preview` or
`npx tsx scripts/preview.ts --to <address>`, never `npx`, `npm run <script>` or `npx tsx <file>`.

**The delivery workflow** (`.claude/workflow.md`) is generated from `blocks/workflow.md` with these
values: the branch flow (a two-tier repo gets the promotion and back-merge sections), the merge rule,
the per-package checks, the EC2 targets, the review loop and the confirmations in each tool. Its
path and its "§5 pre-PR sync" and "Running commands on EC2 (SSM)" headings are cited by the guards
and AGENTS.md, so they stay put.

An EC2 target resolves by tag at call time (`filters`), or by an id kept in the gitignored
`localTargetsFile` (`"local": true`, a path inside the repo). A fixed `"instanceId"` in `repo.json`
also works, but it goes stale when the instance is replaced and puts the id in git. A target may set
its own `region`; otherwise `ec2.region` applies. A `prod` tier target needs a confirmation in every tool (in
Cursor, by a one-time code); any other tier runs unasked. A command is stopped on the box after
120 s, or after `--wait <seconds>` (up to 400) given right after the target:
`node .claude/scripts/ssm-run.js staging --wait 300 "<command>"`.

A read-only check runs unasked on any target, production included, in Claude Code and Cursor (the
developer's yes, 2026-11-11; Grok still asks, since no guard ties `--read` to the synced script there): `node .claude/scripts/ssm-run.js --read <target> [--wait <seconds>] "<check>"`.
The script is the boundary. Before it reads the targets or reaches AWS, it splits the check into
words with no shell, refuses any shell syntax at all, and sends only one of these exact forms: `docker ps`
(`-a`, `--all`, `--no-trunc`), `docker logs [--tail <n>] [--since <10m or an ISO time>] [-t|--timestamps]
<container>`, `docker stats --no-stream`, `docker compose [-f </absolute/file.yml>] ps [-a|--all]`,
`uptime`, `df -h` and `free -m` or `-h`. Anything else exits with nothing sent. The git-policy guard
lets `--read` through only as the first argument of this checkout's synced script (its `lock.json`
hash), with plain words after it and nothing before the call on the line, so a prefix (a variable,
`sudo`), an earlier command (`cd repo && node ... --read ...` included), a substitution or an edited
copy is judged as a plain `ssm-run.js` call on its target. Two things stay out on purpose:
`docker inspect` prints a container's environment, where the production secrets live, and
`docker exec` runs anything inside a container.

## Adopt a repo

One command, from the repo's top folder: `node <path-to>/marshal/sync.js install --repo .`
(see "Commands"). It does the steps below that need no decision, and names the rest; run it again
until it reports the repo installed and clean, then open one PR with only the adoption.

By hand, the same steps (the one-page guide, with a minimal `repo.json` and the
`productionDeploysOnMerge` decision: [docs/ADD-A-REPO.md](ADD-A-REPO.md)):

1. Write `.agent-tooling/repo.json` (above): `node <path-to>/marshal/sync.js init --repo .`
   proposes one, and writes it with `--yes`. Add its `checks` (they become the workflow's §4 and the
   pre-push gate) and, for a repo with Jira, `jira` plus the `atlassian` MCP server.
2. Make sure `.gitignore` does not hide `.claude/hooks/`, `.claude/scripts/`, `.claude/skills/`,
   `.claude/rules/`, `.claude/agents/`, `.claude/workflows/`, `.claude/settings.json`,
   `.claude/workflow.md`, `.cursor/`, `.grok/` or `.agent-tooling/` (`init` and `check` name any it
   does).
3. `node <path-to>/marshal/sync.js update --repo . --adopt`, and review what it replaced
   (`.claude/workflow.md` and the shared rules and skills among them).
4. Move what only lived in the old copies into the repo's own files, then delete the copies:
   - `CLAUDE.md` (and any nested one): its content goes into AGENTS.md, outside the managed blocks
     (at the end, below `<!-- agent-tooling:end repo-facts -->`);
   - `.cursor/skills/<name>/` for every skill the toolkit now ships, and the repo's own skills (a
     `review` skill, say) move to `.claude/skills/<name>/`. OpenSpec's `openspec-*` skills stay;
   - the old hand-written workflow text, and the rights and merge lines the policy block replaces;
   - `scout.md` and `verifier.md` in `.claude/agents/` stay the repo's own (a repo with none gets
     starters to fill in); fix whatever `check` says about their frontmatter.
5. Add two CI steps, before the dependency install:
   `node .agent-tooling/sync.js check` and `node .claude/hooks/run-tests.js`. If CI already runs
   suites by path, replace those lines with `run-tests.js`, which runs every suite, so a new suite
   needs no CI change.
6. Run `node .agent-tooling/sync.js check` until it is clean, then one PR with only the adoption.

## Update a repo

Pull this repo, then `node <path-to>/marshal/sync.js install --repo .` in the repo (or
`update --repo .`, which only syncs), and open a PR with only the sync output. `install` reports
"nothing new to sync" when the repo was already up to date. Batch updates where a merge to the production branch deploys on
changes to these paths: there, every re-sync is also a deploy.

**Upgrading across a model change:** a repo's own `.claude/agents/scout.md` (and `verifier.md`) is hand-owned,
so `update` never rewrites it, and `check` fails until its model line matches the toolkit's pin. The
error names the one-line fix (the scout is now `model: sonnet`; change the line, then run
`node .agent-tooling/sync.js render`), and `sync.js doctor` reports it as a TODO. `install` and
`doctor --fix` make that edit themselves (the pinned lines only, nothing else in the file). Include it
in the re-sync PR.

## Add a fourth tool, or a fourth repo

- **A tool:** one file in `adapters/` exporting `render(model)` that returns the tool's files as
  `[{ path, content }]`, an entry in `adapters/index.js`, its name in a fixture's `tools`, and
  `UPDATE_GOLDEN=1 node test/golden.test.js` to record its golden output. If the tool can run hooks,
  extend `assets/.claude/hooks/registration.test.js` with its matching rules and real tool names:
  that test is what proves the guards are actually called. If it loads `.claude/rules/`, export
  `readsClaudeRules: true` too. Add its notes to `blocks/workflow.md` and `blocks/agents-policy.md`
  wherever a step works differently in it (confirmations, subagents, plan mode).
- **A repo:** `install` (or by hand: `init`, `update --adopt`), the two CI lines, one PR ([docs/ADD-A-REPO.md](ADD-A-REPO.md)).

## Per-developer setup

`node .agent-tooling/sync.js doctor` checks this machine and prints the exact command for anything
missing, and its last line says how many TODOs are left. `--fix` does what is safe and local (an
agent runs the doctor unasked, `--fix` included): it adds the read-only tools to Cursor's home
allowlist (below; its one widening, and only to reads), turns on `core.longpaths` on Windows, and
sets a scout's or verifier's pinned lines (checked whichever tools the machine has), then renders
with the repo's own vendored generator and says to commit those repo files (it renders nothing over
text changed by hand inside a Marshal block that git does not hold, and names that step). A TODO it would fix says `(doctor --fix does this)`. It never runs
`npm ci` (an agent asks before an install), never writes `~/.agent-tooling`, and adds no other
permission. Today the doctor covers:

- **Claude Code reading AGENTS.md:** it stops silently when a `CLAUDE.md`, `.claude/CLAUDE.md` or
  your own `CLAUDE.local.md` sits in the repo or a folder above it, when **Project instructions**
  (`/config` in the terminal, Settings > Claude Code in the desktop app) is `claude-md` or `managed-only`, when the built-in AGENTS.md plugin is disabled, or
  on a version before 2.1.281 (Bedrock and telemetry-off sessions). To keep a `CLAUDE.local.md`,
  set Project instructions to `claude-md-and-agents-md`.
- **Claude Code workflows** (orchestrated runs): version 2.1.296 or later, and not switched off by
  `"disableWorkflows": true` in any settings file or by `CLAUDE_CODE_DISABLE_WORKFLOWS`, in your
  environment or in a settings file's `env` block. On a Pro plan, also switch on Dynamic workflows in
  `/config` (desktop app: Settings > Claude Code; no file shows it).
- **Claude Code's advisor** (a note, never a TODO): when `~/.claude/settings.json` has no `advisorModel`, the
  doctor names the two settings that put the main session on Sonnet with Opus as its advisor (an Anthropic
  subscription or API billing, not Bedrock, and Claude Code 2.1.260 or later in the desktop app). A
  missing or empty file gets the same note; an invalid one says nothing more than its own note.
- **Grok folder trust:** until it is granted, Grok loads no project hooks, instructions or skills,
  and shows no warning. Checked for this repo and for every sibling repo (a folder beside it holding
  `.agent-tooling/repo.json`), since a Grok run must have every repo it reaches trusted; on Windows
  also each path's length (under 187 characters). Run from inside a run worktree, the doctor lists no
  siblings: the folders beside it are the run's other worktrees.
- **Cursor's home allowlist:** `--fix` adds the read-only Supabase and Jira tools to it.
- **Cursor attribution:** Commit Attribution and PR Attribution (Cursor Settings, Attribution) and the
  CLI's `"attribution": { "attributeCommitsToAgent": false, "attributePRsToAgent": false }` in
  `~/.cursor/cli-config.json` must be off, or Cursor adds itself as a co-author and the merge guard
  refuses those commits. Read only; `--fix` never changes them.
- **The Jira credentials** (repos with Jira): `~/.agent-tooling/credentials/jira.json`, one JSON
  object with `email`, `token` (an API token from
  https://id.atlassian.com/manage-profile/security/api-tokens) and `site` (left out when repo.json
  sets `jira.site`), yours alone (`chmod 600` on macOS and Linux). The doctor checks it as `jira.js`
  will and prints nothing from it; you write it yourself, never through an agent.
- **Sibling repos in one Claude Code session:** a note, when no `permissions.additionalDirectories`
  entry in `~/.claude/settings.json` covers the folder that holds this repo. Without one, every read
  or edit in a sibling repo asks ("outside the working directory"). The agent detects it and offers
  the exact entry, the folder that holds the repos (for example
  `"permissions": { "additionalDirectories": ["C:/src"] }`), as one ready step; on the developer's yes
  it writes the entry itself (Claude Code's prompt before it edits `~/.claude/settings.json` is that
  yes). It widens what Claude Code reaches unasked, so `--fix` never adds it.
- **A git identity alias:** only when commits under your name carry an email the guards do not know
  (they know your gh login, `user.email` and every `agent.identity`). The doctor reads your recent
  commits as the merge guard does and names each such email; add it only if it is yours:
  `git config --global --add agent.identity <email>`.
- **`agent.branchStyle`:** the developer's branch style, which agents follow and never ask about. A
  note when it is unset (runs then use `working`: each task in its own worktree, all merged into the
  run's combined branch with one PR; `per-task` gives each task its own branch and PR), a TODO for a
  value `worktree.js` refuses (only `working` and `per-task`).
- **`agent.features`:** the tooling features the developer ticked ("Features, ticked per person"
  above). The doctor shows the value, and a note when it is unset (nothing is on, and the agent
  shows the checklist at its first reply): `git config --global agent.features <keys, comma-separated>`.
- **Personal preferences:** a note when `~/.claude/CLAUDE.md` is missing. Your own writing style,
  models and habits go there (Cursor: User Rules; Grok: its user instructions), never in a repo file.
  The doctor only reads whether it exists; it never writes it.
- **`core.longpaths` on Windows:** without it git cannot remove a run worktree with deep
  `node_modules` paths ("Filename too long"): `git config --global core.longpaths true`, which
  `--fix` runs.
- **Installed dependencies:** a TODO when the repo root has a `package-lock.json` and no
  `node_modules` (`npm ci` from the root). Claude Code's install notice says the same as a session
  starts.
- **The AWS login,** only for a repo with EC2 targets or a `secrets` entry kept in AWS: the doctor
  runs `aws sts get-caller-identity` (10 s at most), and a missing CLI or a login missing or
  expired is a TODO with the `aws sso login` fix, in repo.json's region.
- **In a Claude Code cloud session** the doctor runs its cloud mode instead: the git identity (never
  Anthropic's) and the installs, and a note that the rest stays on the laptop; the laptop's Grok,
  Cursor, Jira-credentials and AWS-login checks, false alarms there, are left out.

The agent runs the doctor itself when something fails and fixes what it can; it hands the developer
only the one step left to them (the policy's setup rule).

## Testing this repo

`node test/run.js` (`npm test`) runs:

- the golden outputs;
- the end-to-end sync suite, which proves `check` catches each kind of drift;
- the install suite: `install` on an empty repo as a new user runs it, a second run that changes no
  file, the commit step and its commands until the work is committed (run as printed, they leave
  nothing behind; a free branch name, none on a branch of its own, none before the first commit, a
  nested `CLAUDE.md` by its path), each step it stops at (a missing folder, a `.cursor` link outside
  the repo, a lock older than block records,
  another toolkit clone, the production branch of a repo with an integration branch, an older or
  unknown toolkit version, a file or skill copy git does not hold, a hand change to a toolkit file or
  inside a managed block, a gitignored file it would replace, an error partway), a toolkit version on
  another branch, what `--adopt` names, the exact `.gitignore` lines (for `AGENTS.md` too, and for
  whole-folder and `.*` rules, and a person's own global rule), a skill git ignores left in place (a non-ASCII name too), a skill file that would lose its ignore
  rule in the move, a binary file git holds, and what `doctor --fix` now fixes (on a machine without Claude Code too);
- the mutation suite, which breaks each guard, each registration and the review helper on purpose
  and requires the matching suite to go red;
- every asset suite, exactly as a consumer repo runs them.

CI runs the same suites on Linux (GitHub's `ubuntu-latest`; Windows is covered by running every
suite on a Windows machine before each push), as parallel jobs: one job runs every suite but the
mutation suite, and three more run the mutation suite in parts (`MUTATION_SHARD=1/3`, `2/3`, `3/3`), so
a review round waits for the slowest part, not the whole suite. The parts run two at a time
(`max-parallel: 2`). The required `ci` job passes only when all of them do. The mutation suite is the long one; where a shell call is held to 10 minutes (an
agent's), run it in the same parts: `MUTATION_SHARD=1/3 node test/mutation.test.js`, then `2/3` and
`3/3`. Each part runs every third case; `test/run.js` runs it whole.
