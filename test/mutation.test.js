#!/usr/bin/env node
// Proof that the suites can fail. Each case breaks one guard or one registration ON PURPOSE in a
// throwaway copy and requires the matching suite to go red. A suite that passes against a broken
// guard protects nothing; this is how we know ours do not. The registration cases are the exact
// live gaps arc 3 closed (Grok's MCP names, the PowerShell tool, the 5 s fail-open timeout).

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { ROOT, SYNC, counter, tmpdir, fixtureRepo, node } = require('./helpers.js');

const t = counter('mutation');
const cleanup = [];
// MUTATION_SHARD=i/n runs every n-th case, so a caller held to a 10-minute shell call (an agent's)
// can run the suite in parts; test/run.js runs it whole.
const [SHARD, SHARDS] = (/^([1-9]\d*)\/([1-9]\d*)$/.exec(process.env.MUTATION_SHARD || '') || [null, '1', '1']).slice(1).map(Number);
if (SHARD > SHARDS) throw new Error(`MUTATION_SHARD=${process.env.MUTATION_SHARD}: the shard is past the count`);
const mine = (_, k) => k % SHARDS === SHARD - 1;

function mutate(file, from, to) {
  const s = fs.readFileSync(file, 'utf8');
  if (!s.includes(from)) throw new Error(`mutation anchor not found in ${file}: ${from.slice(0, 60)}`);
  fs.writeFileSync(file, s.split(from).join(to));
}

// One suite run, as an exit code: null when it had to be stopped (that counts as red, as a
// spawnSync timeout always did), SPAWN_FAILED when it never ran (that proves nothing, so it fails).
const SPAWN_FAILED = Symbol('spawn failed');
// A suite may name arguments after its path: the part of a suite that has parts (worktree.test.js),
// so a case pays for the part that catches it, not the whole suite.
function runSuite(dir, suite) {
  const [file, ...args] = suite.split(' ');
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(dir, file), ...args], { cwd: dir, stdio: 'ignore', windowsHide: true });
    // A run the timer stops is settled as red right here: neither a late exit 0 nor a `close` that
    // never comes can change that.
    const timer = setTimeout(() => {
      p.kill();
      resolve(null);
    }, 300000);
    p.on('error', () => {
      clearTimeout(timer);
      resolve(SPAWN_FAILED);
    });
    p.on('close', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

function removeAll() {
  for (const d of cleanup) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // a lingering Windows handle; the OS cleans its temp dir
    }
  }
}

let guardCases = [];
// orchestrate-run.js lives outside the copied .claude suites' reach (its suite is test/
// orchestrate-run.test.js), so its cases mutate a copy of the script and point that suite at it.
const OR_SCRIPT = path.join(ROOT, 'assets', '.claude', 'workflows', 'orchestrate-run.js');
let orCases = [];
// lib/config.js is the toolkit's own (not a vendored asset): its cases break a copy of it and point
// test/config.test.js at that copy.
const CONFIG_LIB = path.join(ROOT, 'lib', 'config.js');
const CONFIG_TEXT = fs.readFileSync(CONFIG_LIB, 'utf8');
let libCases = [];
let parityCases = [];
try {
  // ---- Registrations ----------------------------------------------------------------------------
  const repo = fixtureRepo('two-tier', 'mutation-reg');
  cleanup.push(repo);
  if (node([SYNC, 'update', '--repo', repo]).status !== 0) throw new Error('fixture update failed');
  const reg = path.join(repo, '.claude', 'hooks', 'registration.test.js');
  t.check(node([reg]).status === 0, 'the unmutated registrations pass');
  const regCases = [
    ['the pre-arc SQL matcher (Grok never matches it)', ['.claude/settings.json', '.grok/hooks/agent-tooling.json'], '".*__(execute_sql|', '"mcp__supabase__(execute_sql|'],
    ['shell guards on Bash only (Claude Code PowerShell bypasses them)', ['.claude/settings.json'], '"Bash|PowerShell"', '"Bash"'],
    ["Grok's 5 s default timeout (fails open)", ['.grok/hooks/agent-tooling.json'], '"timeout": 30', '"timeout": 5'],
    ['Cursor hooks that fail open', ['.cursor/hooks.json'], '"failClosed": true', '"failClosed": false'],
    ["Cursor with no hook to read the developer's confirm", ['.cursor/hooks.json'], 'confirm-ask.js', 'confirm-ask-missing.js'],
    ["a confirmation hook that can block the developer's message", ['.cursor/hooks.json'], '"command": "node .claude/hooks/confirm-ask.js",', '"command": "node .claude/hooks/confirm-ask.js", "failClosed": true,'],
    ['handlers that differ between the two files Grok reads', ['.grok/hooks/agent-tooling.json'], 'check-pr-sync.js\\"', 'check-pr-sync.js\\" '],
    // The context autopilot (PR 2).
    ['an autopilot that hears only some tool output', ['.claude/settings.json'], '"matcher": "*"', '"matcher": "Read"'],
    ["a window that opens Claude Code's attempts away from the range", ['.claude/settings.json'], '"autoCompactWindow": 583000', '"autoCompactWindow": 1000000'],
    ['a handoff note behind a permission prompt', ['.claude/settings.json'], '"Edit(/.agent-tooling/handoff/**)"', '"Edit(/elsewhere/**)"'],
    ['a harness that asks for AI attribution again', ['.claude/settings.json'], '"includeCoAuthoredBy": false', '"includeCoAuthoredBy": true'],
    ["a cloud session's Claude-Session trailer comes back", ['.claude/settings.json'], '"sessionUrl": false', '"sessionUrl": true'],
    ['the built-in /init (it writes a CLAUDE.md) allowed', ['.claude/settings.json'], '"Skill(init)"', '"Skill(none)"'],
    // The orchestrator (PR 3).
    ['the spawn rule never registered', ['.claude/settings.json'], '"matcher": "Agent"', '"matcher": "AgentX"'],
    // Jira and the developer's folder (PR 3b): the file tools kept out of ~/.agent-tooling, and a
    // jira.js delete asking in Claude Code and Grok.
    ["Claude's file tools let into the developer's ~/.agent-tooling folder", ['.claude/settings.json'], '"Read(~/.agent-tooling/**)"', '"Read(~/.elsewhere/**)"'],
    ['Claude Code runs a jira.js delete unasked', ['.claude/settings.json'], 'jira.js delete:*)', 'jira.js help:*)'],
    ['Grok runs a jira.js delete unasked', ['.grok/config.toml'], '"Bash(node .claude/scripts/jira.js delete:*)"', '"Bash(node .claude/scripts/jira.js help:*)"'],
    // Helper model pins (PR 3): no blanket model, bounded spawning, no stall restarts, real Cursor ids.
    ['a blanket subagent model again (the lead and reviewer leave the session model)', ['.claude/settings.json'], '"CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH": "2",', '"CLAUDE_CODE_SUBAGENT_MODEL": "opus",\n    "CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH": "2",'],
    ['helpers that may spawn subagents of their own', ['.claude/settings.json'], '"CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH": "2"', '"CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH": "3"'],
    ['a long check run restarted as a stalled agent', ['.claude/settings.json'], '"CLAUDE_ASYNC_AGENT_STALL_TIMEOUT_MS": "900000"', '"CLAUDE_ASYNC_AGENT_STALL_TIMEOUT_MS": "300000"'],
    ["a Cursor copy on Claude's alias (Cursor runs Sonnet 4.x)", ['.cursor/agents/scout.md'], 'model: claude-sonnet-5[effort=medium]', 'model: sonnet'],
    ['a Cursor copy on an id Cursor does not know (it runs the parent model)', ['.cursor/agents/verifier.md'], 'model: claude-sonnet-5[effort=low]', 'model: claude-sonnet-5[effort=minimal]'],
    ["an Opus pin's Cursor copy on a guessed id (no Opus id is verified)", ['.cursor/agents/lead.md'], 'effort: xhigh\n', 'model: claude-opus-5\neffort: xhigh\n'],
    ['a Grok copy that keeps the model line', ['.grok/agents/scout.md'], 'readonly: true\n', 'readonly: true\nmodel: sonnet\n'],
    // Audit fixes (EX-766, T-guards): a Read rule does not cover the tools that write files (GD-7).
    ["Claude's Edit and Write let into the developer's ~/.agent-tooling folder", ['.claude/settings.json'], '"Edit(~/.agent-tooling/**)"', '"Edit(~/.elsewhere/**)"'],
    // Every task kept moving: Claude Code's built-in task tools left as each model ships them, no shared
    // list in the settings, the session-start hook on a session's start, and the open-tasks check on
    // every tool's stop, once each.
    ['the built-in task tools forced on again', ['.claude/settings.json'], '"CLAUDE_ASYNC_AGENT_STALL_TIMEOUT_MS": "900000"', '"CLAUDE_ASYNC_AGENT_STALL_TIMEOUT_MS": "900000",\n    "CLAUDE_CODE_ENABLE_TODO_TOOLS": "1"'],
    ['one task list shared by every session again', ['.claude/settings.json'], '"CLAUDE_ASYNC_AGENT_STALL_TIMEOUT_MS": "900000"', '"CLAUDE_ASYNC_AGENT_STALL_TIMEOUT_MS": "900000",\n    "CLAUDE_CODE_TASK_LIST_ID": "Example-two-tier"'],
    ['the session-role hook missing from Claude Code', ['.claude/settings.json'], 'session-role.js', 'session-role-gone.js'],
    ["the open-tasks check missing from Claude Code's Stop", ['.claude/settings.json'], '"Stop": [', '"StopFailure": ['],
    ['the Jira milestone hook missing from Claude Code', ['.claude/settings.json'], 'jira-milestones.js', 'jira-milestones-gone.js'],
    ['the Jira milestone hook deaf to Jira searches (no sweep is ever recorded)', ['.claude/settings.json'], '|searchJiraIssuesUsingJql|executeWrite)$', '|executeWrite)$'],
    ["the Jira milestone hook deaf to the connector's executeWrite", ['.claude/settings.json'], '|searchJiraIssuesUsingJql|executeWrite)$', '|searchJiraIssuesUsingJql)$'],
    ["Grok's copy of the open-tasks check differing from Claude's (it would run twice)", ['.grok/hooks/agent-tooling.json'], 'check-open-tasks.js\\"', 'check-open-tasks.js\\" '],
    ['Cursor pushed on more than once per stop', ['.cursor/hooks.json'], '"loop_limit": 1', '"loop_limit": 5'],
    ["Cursor's open-tasks copy unmarked (it would act on Grok's stop too)", ['.cursor/hooks.json'], 'check-open-tasks.js --cursor', 'check-open-tasks.js'],
    ["a Cursor open-tasks check that holds the turn when it fails", ['.cursor/hooks.json'], '"loop_limit": 1', '"loop_limit": 1, "failClosed": true'],
    // The install notice: on SessionStart's startup and resume only.
    ['the install notice on a compaction start instead', ['.claude/settings.json'], '"matcher": "startup|resume"', '"matcher": "compact"'],
    ['the session-role hook is registered without /clear', ['.claude/settings.json'], '"matcher": "startup|resume|clear|fork"', '"matcher": "startup|resume|fork"'],
    ['the session-role hook is registered without forks', ['.claude/settings.json'], '"matcher": "startup|resume|clear|fork"', '"matcher": "startup|resume|clear"'],
    // Grok and the developer's ~/.agent-tooling folder: the native deny, and the guard on its file tools.
    ["Grok's file tools let into the developer's ~/.agent-tooling folder by ~", ['.grok/config.toml'], '"Read(~/.agent-tooling/**)"', '"Read(~/.elsewhere/**)"'],
    ["Grok's edit tools let into the developer's ~/.agent-tooling folder by ~", ['.grok/config.toml'], '"Edit(~/.agent-tooling/**)"', '"Edit(~/.elsewhere/**)"'],
    ["Grok's file tools never reach the git-policy guard", ['.grok/hooks/agent-tooling.json'], '"^(read_file|', '"^(read_filex|'],
    // The Jira create guard: on both runtimes' MCP names, and on Cursor's every MCP call.
    ['the Jira create guard on Claude Code\'s naming only (Grok never matches it)', ['.claude/settings.json', '.grok/hooks/agent-tooling.json'], '".*__(createJiraIssue|editJiraIssue|transitionJiraIssue|addCommentToJiraIssue|addOrEditJiraIssueComment|executeDestructive|executeWrite)$"', '"mcp__atlassian__(createJiraIssue|editJiraIssue|transitionJiraIssue|addCommentToJiraIssue|addOrEditJiraIssueComment|executeDestructive|executeWrite)"'],
    ["the Jira guard deaf to the connector's executeDestructive", ['.claude/settings.json'], '".*__(createJiraIssue|editJiraIssue|transitionJiraIssue|addCommentToJiraIssue|addOrEditJiraIssueComment|executeDestructive|executeWrite)$"', '".*__(createJiraIssue|editJiraIssue|transitionJiraIssue|addCommentToJiraIssue|addOrEditJiraIssueComment|executeWrite)$"'],
    ["the Jira guard deaf to the connector's executeWrite", ['.claude/settings.json', '.grok/hooks/agent-tooling.json'], '".*__(createJiraIssue|editJiraIssue|transitionJiraIssue|addCommentToJiraIssue|addOrEditJiraIssueComment|executeDestructive|executeWrite)$"', '".*__(createJiraIssue|editJiraIssue|transitionJiraIssue|addCommentToJiraIssue|addOrEditJiraIssueComment|executeDestructive)$"'],
    ['the Jira create guard missing from Cursor', ['.cursor/hooks.json'], 'check-jira-create.js', 'check-jira-create-missing.js'],
    ["the Jira milestone hook deaf to the connector's comment tool", ['.claude/settings.json'], 'addOrEditJiraIssueComment|editJiraIssue|createJiraIssue|', 'editJiraIssue|createJiraIssue|'],
    ['the Jira milestone hook deaf to a new issue', ['.claude/settings.json'], 'createJiraIssue|searchJiraIssuesUsingJql', 'searchJiraIssuesUsingJql'],
  ];
  for (const [label, files, from, to] of regCases.filter(mine)) {
    const saved = files.map((f) => [f, fs.readFileSync(path.join(repo, f), 'utf8')]);
    for (const f of files) mutate(path.join(repo, f), from, to);
    t.check(node([reg]).status !== 0, `registration goes red on: ${label}`);
    for (const [f, s] of saved) fs.writeFileSync(path.join(repo, f), s);
  }

  // ---- Guards and helpers -------------------------------------------------------------------------
  guardCases = [
    ['SQL guard allows everything', '.claude/hooks/check-destructive-sql.js', 'return why ? out.ask(why) : out.allow();', 'return out.allow();', '.claude/hooks/check-destructive-sql.test.js'],
    ['SQL guard ignores the infrastructure tools', '.claude/hooks/check-destructive-sql.js', "if (kind === 'risky') {", "if (kind === 'never') {", '.claude/hooks/check-destructive-sql.test.js'],
    ['PR guard allows an unreadable payload', '.claude/hooks/check-pr-sync.js', "if (payload.kind === 'unreadable') {", "if (payload.kind === 'never') {", '.claude/hooks/check-pr-sync.test.js'],
    ['PR guard judges the hook directory, not the session', '.claude/hooks/check-pr-sync.js', 'const cwd = where.cwd;', 'const cwd = process.cwd();', '.claude/hooks/check-pr-sync.test.js'],
    ['PR guard ignores a cd before the create', '.claude/hooks/check-pr-sync.js', 'core.effectiveCwd(cmd, dialects, payload.cwd, create.start)', '({ cwd: payload.cwd })', '.claude/hooks/check-pr-sync.test.js'],
    ['PR guard reads every failed gh-merge-base lookup as unset', '.claude/hooks/check-pr-sync.js', 'if (e && e.status === 1) return { value: null };', 'return { value: null };', '.claude/hooks/check-pr-sync.test.js'],
    ['PR guard asks when gh-merge-base is simply unset', '.claude/hooks/check-pr-sync.js', 'if (e && e.status === 1) return { value: null };', '', '.claude/hooks/check-pr-sync.test.js'],
    ['git-policy ignores a cd before the command', '.claude/hooks/check-git-policy.js', 'core.effectiveCwd(cmd, dialects, deps.cwd, f.start)', '({ cwd: deps.cwd })', '.claude/hooks/check-git-policy.test.js'],
    ['the SQL guard strips comments before strings', '.claude/hooks/check-destructive-sql.js', 'const U = stripSql(sql).toUpperCase();', "const U = sql.replace(/--[^\\n]*/g, ' ').replace(/'(?:[^']|'')*'/g, \"''\").toUpperCase();", '.claude/hooks/check-destructive-sql.test.js'],
    ['the core reads redirections as arguments', '.claude/hooks/lib/guard-core.js', 'return dropRedirections(words);', 'return words;', '.claude/hooks/check-git-policy.test.js'],
    ['the core reads PowerShell as POSIX', '.claude/hooks/lib/guard-core.js', "if (payload && payload.toolName === 'PowerShell') return ['powershell'];", '', '.claude/hooks/check-pr-sync.test.js'],
    ['the core passes an ask to Cursor, which ignores it on MCP calls', '.claude/hooks/lib/guard-core.js', "else if (decision === 'ask') write(cursorAsk(payload, guard, reason));", "else if (decision === 'ask') write({ permission: 'ask', user_message: reason, agent_message: reason });", '.claude/hooks/check-destructive-sql.test.js'],
    ['the core sends a Cursor ask as a plain deny again (nothing to confirm)', '.claude/hooks/lib/guard-core.js', "else if (decision === 'ask') write(cursorAsk(payload, guard, reason));", "else if (decision === 'ask') write({ permission: 'deny', user_message: reason, agent_message: reason });", '.claude/hooks/check-pr-sync.test.js'],
    ['a confirmation is not bound to its action', '.claude/hooks/lib/confirmations.js', "key: hash(['shell', dir, payload.command])", "key: hash(['shell'])", '.claude/hooks/confirm-ask.test.js'],
    ['a confirmation can be spent twice', '.claude/hooks/lib/confirmations.js', "if (st === 'approved' && createOnce(p.used(guard), String(now))) return", "if (st === 'approved') return", '.claude/hooks/confirm-ask.test.js'],
    ['the create-once files can be overwritten', '.claude/hooks/lib/confirmations.js', "fs.writeFileSync(file, content, { flag: 'wx' });", "fs.writeFileSync(file, content, { flag: 'w' });", '.claude/hooks/confirm-ask.test.js'],
    ['a code inside a longer message confirms', '.claude/hooks/lib/confirmations.js', "const CONFIRM = new RegExp(`^confirm", "const CONFIRM = new RegExp(`confirm", '.claude/hooks/confirm-ask.test.js'],
    ['a code confirms in any conversation', '.claude/hooks/lib/confirmations.js', 'const mine = found.find((x) => conversationId && x.rec.conversationId === conversationId);', 'const mine = found[0];', '.claude/hooks/confirm-ask.test.js'],
    ['a stale code still confirms', '.claude/hooks/lib/confirmations.js', "if (approvedAt === null) return now - rec.issuedAt > TTL_MS ? 'expired' : 'pending';", "if (approvedAt === null) return 'pending';", '.claude/hooks/confirm-ask.test.js'],
    ["the confirmation hook trusts a hand-fed stdin", '.claude/hooks/confirm-ask.js', "if (payload && payload.hook_event_name === 'beforeSubmitPrompt') {", 'if (payload) {', '.claude/hooks/confirm-ask.test.js'],
    ['a subagent is handed a code it cannot get confirmed', '.claude/hooks/lib/guard-core.js', 'if (payload.parentToolCallId) return plain(', 'if (false) return plain(', '.claude/hooks/check-git-policy.test.js'],
    ['a cloud agent is handed a code anyone could answer', '.claude/hooks/lib/guard-core.js', 'if (isCloudAgent(payload.cwd)) return plain(', 'if (false) return plain(', '.claude/hooks/check-git-policy.test.js'],
    ['the git-policy guard lets an agent run the confirmation scripts', '.claude/hooks/check-git-policy.js', 'if (touchesConfirmations(cmd, dialects)) {', 'if (false) {', '.claude/hooks/check-git-policy.test.js'],
    ['the git-policy guard lets a command carry a live code', '.claude/hooks/check-git-policy.js', 'return live.some((code) =>', 'return [].some((code) =>', '.claude/hooks/check-git-policy.test.js'],
    ["a cloud agent's merge skips the confirmation", '.claude/hooks/check-git-policy.js', "if (ctx.cloudAgent) {\n      return verdict('ask',", "if (false) {\n      return verdict('ask',", '.claude/hooks/check-git-policy.test.js'],
    ['the PR guard reads the option after a quoted --base as the base', '.claude/hooks/check-pr-sync.js', String.raw`("?)([^\\s"'-][^\\s"']*)\\1`, String.raw`("?)([^\\s"']+)\\1`, '.claude/hooks/check-pr-sync.test.js'],
    // The production-merge rule (2026-10-20): GitHub's merge state and review decision, and the deploy ask.
    ['git-policy merges into production that deploys it without asking', '.claude/hooks/check-git-policy.js', 'if (ctx.production.has(pr.baseRefName) && ctx.cfg.branches.productionDeploysOnMerge === true) {', 'if (false) {', '.claude/hooks/check-git-policy.test.js'],
    ['git-policy merges a PR still awaiting a required approval', '.claude/hooks/check-git-policy.js', "if (pr.reviewDecision === 'REVIEW_REQUIRED') return", 'if (false) return', '.claude/hooks/check-git-policy.test.js'],
    ['git-policy merges whatever merge state GitHub reports', '.claude/hooks/check-git-policy.js', "if (state !== 'CLEAN') {", 'if (false) {', '.claude/hooks/check-git-policy.test.js'],
    ['the SQL guard reads a $ inside a name as a dollar quote', '.claude/hooks/check-destructive-sql.js', String.raw`if (c === '$' && !/[A-Za-z0-9_$]/.test(sql[i - 1] || '')) {`, "if (c === '$') {", '.claude/hooks/check-destructive-sql.test.js'],
    ['the core reads an escaped backslash at a line end as a continuation', '.claude/hooks/lib/guard-core.js', String.raw`.replace(/(?<!\\)((?:\\\\)*)\\(\r?\n)/g, (m, pairs, nl) => pairs + ' '.repeat(1 + nl.length));`, String.raw`.replace(/\\\r?\n/g, (m) => ' '.repeat(m.length));`, '.claude/hooks/check-pr-sync.test.js'],
    ['the core resolves a Git Bash path as-is', '.claude/hooks/lib/guard-core.js', "if (platform !== 'win32') return p;", 'return p;', '.claude/hooks/check-pr-sync.test.js'],
    ['the core reads a heredoc as PowerShell on Windows', '.claude/hooks/lib/guard-core.js', String.raw`if (payload && /(?<!<)<<-?\s*\\?['"]?[A-Za-z0-9_-]+/.test(payload.command || '')) return ['posix'];`, '', '.claude/hooks/check-pr-sync.test.js'],
    ['the review helper never comes due on a status-only rate limit', '.claude/scripts/coderabbit-prompt.js', ': stAt !== null ? stAt : now;', ': now;', '.claude/scripts/coderabbit-prompt.test.js'],
    ['git-policy takes origin/HEAD for production even with a repo.json', '.claude/hooks/check-git-policy.js', "...(deps.configOk ? [] : [originHead])", 'originHead', '.claude/hooks/check-git-policy.test.js'],
    ['ssm-run.js runs a command for as long as asked', '.claude/scripts/ssm-run.js', 'waitSeconds < 30 || waitSeconds > 400', 'false', '.claude/scripts/ssm-run.test.js'],
    ['ssm-run.js accepts a raw instance id', '.claude/scripts/ssm-run.js', "if (!entry || typeof entry !== 'object') {", 'if (false) {', '.claude/scripts/ssm-run.test.js'],
    ['git-policy skips the authorship check', '.claude/hooks/check-git-policy.js', 'if (strangers.size) {', 'if (false) {', '.claude/hooks/check-git-policy.test.js'],
    ['the review helper ignores outside-diff findings', '.claude/scripts/coderabbit-prompt.js', 'if (outside.length) add(', 'if (false) add(', '.claude/scripts/coderabbit-prompt.test.js'],
    ['the review helper reads quoted outside-diff prompts as-is', '.claude/scripts/coderabbit-prompt.js', 'const text = unquote(body);', 'const text = String(body || "");', '.claude/scripts/coderabbit-prompt.test.js'],
    // The portable wait (PR 2): every actionable state ends it, and it gives up in time.
    ['the review helper waits through a blocked round', '.claude/scripts/coderabbit-prompt.js', 'if (!WAIT_STATES.has(st)) return st;', "if (st === 'new' || st === 'clean') return st;", '.claude/scripts/coderabbit-prompt.test.js'],
    ['the review helper waits forever', '.claude/scripts/coderabbit-prompt.js', "if (now() - start + everyMs > maxMs) return 'timeout';", '', '.claude/scripts/coderabbit-prompt.test.js'],
    ['the review helper only knows the old consolidated title', '.claude/scripts/coderabbit-prompt.js', '|to fix review comments))<\\/summary>', '))<\\/summary>', '.claude/scripts/coderabbit-prompt.test.js'],
    // A skipped finding: a reply with the reason AND a resolved thread (PR 2).
    ['the review helper skips without resolving the thread', '.claude/scripts/coderabbit-prompt.js', "  await resolveThread(gh, t.threadId);\n  return { pr: Number(pr), state: 'skipped'", "  return { pr: Number(pr), state: 'skipped'", '.claude/scripts/coderabbit-prompt.test.js'],
    // A fixed finding: its thread resolved, with no reply (2026-10-20).
    ['the review helper leaves a fixed finding thread open', '.claude/scripts/coderabbit-prompt.js', "  await resolveThread(gh, t.threadId);\n  return { pr: Number(pr), state: 'resolved'", "  return { pr: Number(pr), state: 'resolved'", '.claude/scripts/coderabbit-prompt.test.js'],
    ['the review helper replies to a fixed finding', '.claude/scripts/coderabbit-prompt.js', "  await resolveThread(gh, t.threadId);\n  return { pr: Number(pr), state: 'resolved'", "  await gh(['api', '-X', 'POST', `repos/{owner}/{repo}/pulls/${pr}/comments/${t.commentId}/replies`, '-f', 'body=Fixed.']);\n  await resolveThread(gh, t.threadId);\n  return { pr: Number(pr), state: 'resolved'", '.claude/scripts/coderabbit-prompt.test.js'],
    ['the review helper stops waiting on open threads while CodeRabbit is still reviewing', '.claude/scripts/coderabbit-prompt.js', "else if (ready.kinds.includes('in-progress')) state = 'unchanged';", "else if (ready.kinds.every((k) => k === 'in-progress')) state = 'unchanged';", '.claude/scripts/coderabbit-prompt.test.js'],
    ['the review helper lets an outdated CodeRabbit thread through', '.claude/scripts/coderabbit-prompt.js', 'const open = facts.threads.nodes.filter((t) => !t.isResolved);', 'const open = facts.threads.nodes.filter((t) => !t.isResolved && !t.isOutdated);', '.claude/scripts/coderabbit-prompt.test.js'],
    ['the review helper resolves a finding on the commit it was made on', '.claude/scripts/coderabbit-prompt.js', 'if (!t.outdated && t.originalCommit && head && sameSha(t.originalCommit, head)) {', 'if (false) {', '.claude/scripts/coderabbit-prompt.test.js'],
    ['the review helper skips without a reason', ".claude/scripts/coderabbit-prompt.js", "if (String(reason || '').trim().length < 10) return", 'if (false) return', '.claude/scripts/coderabbit-prompt.test.js'],
    ["the review helper fails a cloud --skip whose reply is posted", '.claude/scripts/coderabbit-prompt.js', "const SKIP_DONE = new Set(['skipped', 'skipped-unresolved']);", "const SKIP_DONE = new Set(['skipped']);", '.claude/scripts/coderabbit-prompt.test.js'],
    ['worktree.js removes despite at-risk ignored files', '.claude/scripts/worktree.js', 'if (risk.atRisk.length || risk.truncated) {', 'if (false) {', '.claude/scripts/worktree.test.js working'],
    // Cursor on Windows (live QA, 2026-10-07): Windows PowerShell 5.1 sits between Cursor and every hook.
    ['the core reads a UTF-8 byte-order mark as text', '.claude/hooks/lib/guard-core.js', "if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return repairAnsiMojibake(buf.subarray(3).toString('utf8'));", '', '.claude/hooks/check-git-policy.test.js'],
    ['the core reads a UTF-16 byte-order mark as text', '.claude/hooks/lib/guard-core.js', "if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le');", '', '.claude/hooks/check-git-policy.test.js'],
    ['the core keeps text read in the ANSI code page garbled', '.claude/hooks/lib/guard-core.js', "return repairAnsiMojibake(buf.subarray(3).toString('utf8'));", "return buf.subarray(3).toString('utf8');", '.claude/hooks/check-destructive-sql.test.js'],
    ["the core answers an unparseable Cursor input in Claude Code's format, which Cursor ignores", '.claude/hooks/lib/guard-core.js', "return m ? { ...blank, host: 'cursor', source: 'cursor', event: m[1], isShell: m[1] === CURSOR_SHELL_EVENT } : blank;", 'return blank;', '.claude/hooks/check-git-policy.test.js'],
    ['the core blames an unreadable Cursor input on a missing conversation id', '.claude/hooks/lib/guard-core.js', "if (payload.kind === 'unreadable') return plain(", 'if (false) return plain(', '.claude/hooks/check-git-policy.test.js'],
    ['the confirmation hook reads a byte-order mark as text', '.claude/hooks/confirm-ask.js', "return require('./lib/guard-core.js').decodeHookInput(buf);", "return buf.toString('utf8');", '.claude/hooks/confirm-ask.test.js'],
    // PR #1, CodeRabbit round 1.
    ['git-policy merges a PR that a URL places in another repository', '.claude/hooks/check-git-policy.js', '    if (!ctx.originSlug || slug !== ctx.originSlug) return (await foreignMerge(slug, `${url[2]}/${url[3]}`', '    if (false) return (await foreignMerge(slug, `${url[2]}/${url[3]}`', '.claude/hooks/check-git-policy.test.js'],
    ['git-policy denies staging or testing the confirmation scripts', '.claude/hooks/check-git-policy.js', 'if (SCRIPT_NAMED.test(cmd) && (runsConfirmationScript(cmd, dialects) || SCRIPT_EXECUTED.test(cmd) || SCRIPT_WRITTEN.test(cmd) || SED_IN_PLACE.test(cmd))) return true;', 'if (SCRIPT_NAMED.test(cmd)) return true;', '.claude/hooks/check-git-policy.test.js'],
    ['git-policy lets an in-place sed rewrite the store module', '.claude/hooks/check-git-policy.js', ' || SED_IN_PLACE.test(cmd)))', '))', '.claude/hooks/check-git-policy.test.js'],
    ['the ignored-file check compares past its byte budget', '.claude/hooks/lib/worktree-files.js', 'if (sa.size > COMPARE.budget) return false;', '', '.claude/scripts/worktree.test.js working'],
    ['the ignored-file check stops comparing content', '.claude/hooks/lib/worktree-files.js', 'if (ba.compare(bb, 0, nb, 0, na) !== 0) return false;', '', '.claude/scripts/worktree.test.js working'],
    ['worktree.js removes on a broken repo.json', '.claude/scripts/worktree.js', 'if (!loaded.ok) refuse(', 'if (false) refuse(', '.claude/scripts/worktree.test.js working'],
    // Grok's MCP calls (live QA, 2026-10-07): the hook sees the `use_tool` dispatcher's input.
    ["the core reads Grok's dispatcher input as the tool's arguments", '.claude/hooks/lib/guard-core.js', "if (host === 'grok' && input && typeof input.tool_name === 'string' && 'tool_input' in input) {", 'if (false) {', '.claude/hooks/check-destructive-sql.test.js'],
    ['the core reads a dispatcher that names another tool', '.claude/hooks/lib/guard-core.js', '&& input.tool_name === firstString(obj.toolName, obj.tool_name)) input = inner;', ') input = inner;', '.claude/hooks/check-destructive-sql.test.js'],
    ["the core unwraps Claude Code's arguments as if Grok had dispatched them", '.claude/hooks/lib/guard-core.js', "if (host === 'grok' && input && typeof input.tool_name === 'string' && 'tool_input' in input) {", "if (input && typeof input.tool_name === 'string' && 'tool_input' in input) {", '.claude/hooks/check-destructive-sql.test.js'],
    ["the confirmation hook sends another chat's agent looking for an action to run", '.claude/hooks/confirm-ask.js', "'other-conversation': ['belongs to another chat', nothing],", "'other-conversation': ['belongs to another chat', retry],", '.claude/hooks/confirm-ask.test.js'],
    // The context autopilot (PR 2): it must never wedge a session, never touch a subagent's
    // compaction, and never let one run without instructions.
    ['the autopilot holds at the deadline', '.claude/hooks/context-autopilot.js', 'if (saved(note, state) || ctx.tokens >= range.deadline) return allow();', 'if (saved(note, state)) return allow();', '.claude/hooks/context-autopilot.test.js'],
    ["the autopilot holds after the agent's save", '.claude/hooks/context-autopilot.js', 'if (saved(note, state) || ctx.tokens >= range.deadline) return allow();', 'if (ctx.tokens >= range.deadline) return allow();', '.claude/hooks/context-autopilot.test.js'],
    ['the autopilot holds forever', '.claude/hooks/context-autopilot.js', 'if (state.firstHoldTs && now - state.firstHoldTs > HOLD_LIMIT_MS) return allow();', '', '.claude/hooks/context-autopilot.test.js'],
    ["the autopilot holds a developer's /compact", '.claude/hooks/context-autopilot.js', "if (p.trigger === 'manual') return allow();", "if (p.trigger === 'manual') return { json: { decision: 'block', reason: 'held' } };", '.claude/hooks/context-autopilot.test.js'],
    ['the autopilot lets a compaction through without instructions', '.claude/hooks/context-autopilot.js', "return { text: instructions(note, fresh, a.notePath, { ...state.compacting, runs: a.stem === 'main' ? runs : [] }) };", 'return null;', '.claude/hooks/context-autopilot.test.js'],
    ['the autopilot sends its instructions as JSON, which the summarizer ignores', '.claude/hooks/context-autopilot.js', 'if (out) process.stdout.write(out.json ? JSON.stringify(out.json) : out.text);', 'if (out) process.stdout.write(JSON.stringify(out.json || { text: out.text }));', '.claude/hooks/context-autopilot.test.js'],
    ['the autopilot counts a note from before the range', '.claude/hooks/context-autopilot.js', 'const saved = (note, state) => Boolean(note.ok && state.episodeTs && note.mtime >= state.episodeTs);', 'const saved = (note, state) => Boolean(note.ok);', '.claude/hooks/context-autopilot.test.js'],
    ["the autopilot meters a subagent's call as the main session's", '.claude/hooks/context-autopilot.js', "const stem = event === 'UserPromptSubmit' ? 'main' : stemFor(p.agent_id);", "const stem = 'main';", '.claude/hooks/context-autopilot.test.js'],
    ["the autopilot gives a compaction it cannot place the main session's note", '.claude/hooks/context-autopilot.js', 'if (!who) return generic();', 'if (!who) return allow();', '.claude/hooks/context-autopilot.test.js'],
    // SessionStart restoring the main session with no compaction of its own in flight: the suite goes
    // red on "a second restore never happens", an assertion, never a crash on a missing record.
    ["the autopilot restores after a compaction it did not let through", '.claude/hooks/context-autopilot.js', "    const a = quick('restored');\n    if (!a) return null;\n    const rec = a.state.compacting;", "    const a = quick('restored') || agent('main');\n    if (!a) return null;\n    const rec = a.state.compacting || { fresh: false };", '.claude/hooks/context-autopilot.test.js'],
    ['the autopilot acts under Cursor and Grok', '.claude/hooks/context-autopilot.js', 'if (env.CURSOR_PROJECT_DIR || env.CURSOR_VERSION || env.GROK_HOOK_EVENT) return false;', '', '.claude/hooks/context-autopilot.test.js'],
    ['the autopilot takes a known 1M model for a 200k one (live QA, 2026-10-09)', '.claude/hooks/context-autopilot.js', 'const window = state.window || modelWindow(ctx.model, ctx.tokens);\n    state.window = window;', 'let window = state.window || modelWindow(ctx.model, ctx.tokens);\n    if (window === MILLION && ctx.tokens < 200000) window = 200000;\n    state.window = window;', '.claude/hooks/context-autopilot.test.js'],
    ["the autopilot ignores a developer's own window", '.claude/hooks/context-autopilot.js', 'const fromEnv = parseWindow(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW);', 'const fromEnv = null;', '.claude/hooks/context-autopilot.test.js'],
    // PR 2, CodeRabbit round 1.
    ['the autopilot rewrites its state in place, where a parallel hook can read half of it', '.claude/hooks/context-autopilot.js', 'fs.renameSync(tmp, statePath);', 'fs.writeFileSync(statePath, data);', '.claude/hooks/context-autopilot.test.js'],
    ['the autopilot never sweeps a temp file left by a cut-short save', '.claude/hooks/context-autopilot.js', '|summary-\\d+\\.md|state\\.json\\.\\d+\\.tmp)$/', '|summary-\\d+\\.md)$/', '.claude/hooks/context-autopilot.test.js'],
    // PR 3b: autopilot v2 (EX-531). Per-agent records, who compacts by token count, the early notice,
    // plan mode, the thrash and overflow guards, and the session-folder sweep.
    ['the autopilot counts synthetic entries (the meter drops to about 0)', '.claude/hooks/context-autopilot.js', "if (msg.model === '<synthetic>' || e.isApiErrorMessage) continue;", 'if (false) continue;', '.claude/hooks/context-autopilot.test.js'],
    ['the autopilot reads Haiku 5 as a 200k window', '.claude/hooks/context-autopilot.js', 'if (/haiku-[5-9]/.test(m)) return MILLION;', '', '.claude/hooks/context-autopilot.test.js'],
    ['the autopilot holds a compaction in plan mode, where the note cannot be written', '.claude/hooks/context-autopilot.js', "if (state.permissionMode === 'plan') return allow();", '', '.claude/hooks/context-autopilot.test.js'],
    ['the autopilot sends notices in plan mode', '.claude/hooks/context-autopilot.js', "if (state.permissionMode === 'plan') return done();", '', '.claude/hooks/context-autopilot.test.js'],
    ['the autopilot holds a thrashing compaction', '.claude/hooks/context-autopilot.js', 'if (ctx.hasBoundary && ctx.turns < THRASH_TURNS) return allow();', '', '.claude/hooks/context-autopilot.test.js'],
    ['the autopilot holds on a window under 1M', '.claude/hooks/context-autopilot.js', 'if (window < MILLION) return allow();', '', '.claude/hooks/context-autopilot.test.js'],
    ['the autopilot picks who compacts by file time, not by reading', '.claude/hooks/context-autopilot.js', '.filter((c) => c.atTrigger);', ';', '.claude/hooks/context-autopilot.test.js'],
    ['the autopilot takes any subagent for a candidate, however long ago it wrote', '.claude/hooks/context-autopilot.js', 'const recent = agentTranscripts(mainTx).filter((t) => now - t.mtime <= RECENT_MS);', 'const recent = agentTranscripts(mainTx);', '.claude/hooks/context-autopilot.test.js'],
    ['the autopilot misses workflow agents (no recursive scan)', '.claude/hooks/context-autopilot.js', 'if (depth < SCAN_DEPTH) walk(full, depth + 1);', '', '.claude/hooks/context-autopilot.test.js'],
    ['the autopilot breaks a tie without the file times', '.claude/hooks/context-autopilot.js', 'const top = at.filter((c) => c.mtime === newest);', 'const top = at;', '.claude/hooks/context-autopilot.test.js'],
    ['the autopilot never passes over an agent already compacting', '.claude/hooks/context-autopilot.js', 'if (at.some((c) => !c.busy)) at = at.filter((c) => !c.busy);', '', '.claude/hooks/context-autopilot.test.js'],
    ["the autopilot gives the main session the early trigger while a subagent writes", '.claude/hooks/context-autopilot.js', 'return recent.length ? null : main;', 'return main;', '.claude/hooks/context-autopilot.test.js'],
    ['the autopilot lets an agent id name a path outside the session folder', '.claude/hooks/context-autopilot.js', "const id = String(agentId).replace(/[^\\w-]/g, '');", 'const id = String(agentId);', '.claude/hooks/context-autopilot.test.js'],
    ['the autopilot asks a subagent to save memory', '.claude/hooks/context-autopilot.js', "const opts = { memory: stem === 'main' };", 'const opts = { memory: true };', '.claude/hooks/context-autopilot.test.js'],
    ['the autopilot keeps the marker of a compaction it held', '.claude/hooks/context-autopilot.js', 'a.save();\n    unmark();\n    return { json:', 'a.save();\n    return { json:', '.claude/hooks/context-autopilot.test.js'],
    ['the autopilot restores at SessionStart with several compactions in flight', '.claude/hooks/context-autopilot.js', 'return !young && due.length === 1 ? due[0] : null;', 'return !young && due.length ? due[0] : null;', '.claude/hooks/context-autopilot.test.js'],
    ['the autopilot restores at SessionStart after a compaction nobody could place', '.claude/hooks/context-autopilot.js', 'return !young && due.length === 1 ? due[0] : null;', 'return due.length === 1 ? due[0] : null;', '.claude/hooks/context-autopilot.test.js'],
    ["the autopilot hands an agent the main session's first message", '.claude/hooks/context-autopilot.js', 'context(firstMessage(readNote(notePath), rec.fresh, notePath, rec))', "context(firstMessage(readNote(agent('main').notePath), rec.fresh, notePath, rec))", '.claude/hooks/context-autopilot.test.js'],
    ['the autopilot keeps an orphan record, silencing the agent', '.claude/hooks/context-autopilot.js', 'if (live(state, now) && !(ctx.lastRealTs > rec.ts)) return done();', 'if (live(state, now)) return done();', '.claude/hooks/context-autopilot.test.js'],
    ["the autopilot sweeps the current session's folder", '.claude/hooks/context-autopilot.js', 'if (f !== sid) sweepSession(p, now);', 'sweepSession(p, now);', '.claude/hooks/context-autopilot.test.js'],
    ['the autopilot sweeps a session folder recursively, unknown files and all', '.claude/hooks/context-autopilot.js', 'fs.rmdirSync(folder);', 'fs.rmSync(folder, { recursive: true, force: true });', '.claude/hooks/context-autopilot.test.js'],
    // PR 3b review: only writers are gated, a compaction with no record still ends the episode.
    ['the autopilot keeps an episode open across a compaction it has no record of', '.claude/hooks/context-autopilot.js', 'if (ctx.boundaryTs != null && ctx.boundaryTs >= began) {', 'if (false) {', '.claude/hooks/context-autopilot.test.js'],
    ["the autopilot's record misses a plan file the meter has not seen", '.claude/hooks/context-autopilot.js', 'ctx.planFile || state.planFile ||', 'state.planFile ||', '.claude/hooks/context-autopilot.test.js'],
    ['the autopilot sends notices to a read-only agent', '.claude/hooks/context-autopilot.js', "if (stem !== 'main' && (p.agent_type || agentType(tx)) !== WRITER_TYPE) return null;", '', '.claude/hooks/context-autopilot.test.js'],
    ["the autopilot reads a subagent's type from the payload only", '.claude/hooks/context-autopilot.js', '(p.agent_type || agentType(tx))', 'p.agent_type', '.claude/hooks/context-autopilot.test.js'],
    ["the autopilot holds a read-only agent's compaction", '.claude/hooks/context-autopilot.js', "if (who.agent.stem !== 'main' && agentType(who.tx) !== WRITER_TYPE) return generic();", '', '.claude/hooks/context-autopilot.test.js'],
    ['the autopilot stops its sweep at the first entry it cannot read', '.claude/hooks/context-autopilot.js', '    } catch {}\n  }\n}\nfunction sweepSession(', '    } catch {\n      return;\n    }\n  }\n}\nfunction sweepSession(', '.claude/hooks/context-autopilot.test.js'],
    // EX-766 audit (AP-1 to AP-5): ExitPlanMode leaves plan mode at once, the type is read before any
    // transcript scan, the transcript's plan file wins, and the live runs reach the main session's summary.
    ['the autopilot keeps plan mode after ExitPlanMode until the next tool call', '.claude/hooks/context-autopilot.js', "  if (isTool && p.tool_name === 'ExitPlanMode' && (!mode || mode === 'plan')) mode = 'default';\n", '', '.claude/hooks/context-autopilot.test.js'],
    ["the autopilot scans for a read-only agent's transcript before reading its type", '.claude/hooks/context-autopilot.js', "  if (stem !== 'main' && p.agent_type && p.agent_type !== WRITER_TYPE) return null;\n", '', '.claude/hooks/context-autopilot.test.js'],
    ["the autopilot's record prefers the meter's plan file over the one the transcript names now", '.claude/hooks/context-autopilot.js', 'ctx.planFile || state.planFile ||', 'state.planFile || ctx.planFile ||', '.claude/hooks/context-autopilot.test.js'],
    ['the autopilot leaves the live orchestrated runs out of the compaction instructions', '.claude/hooks/context-autopilot.js', '  if (!runs.length) return STANDING;', '  return STANDING;', '.claude/hooks/context-autopilot.test.js'],
    ["the autopilot gives a lead's own compaction the coordinator's run line", '.claude/hooks/context-autopilot.js', "runs: a.stem === 'main' ? runs : []", 'runs', '.claude/hooks/context-autopilot.test.js'],
    ["the autopilot misses a linked worktree's runs (no commondir)", '.claude/hooks/lib/checkout.js', "      return path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim());", '      return gitDir;', '.claude/hooks/context-autopilot.test.js'],
    ['the autopilot names a run whose tasks are all removed', '.claude/hooks/context-autopilot.js', ".some((t) => t && t.status === 'active')", '.some((t) => t)', '.claude/hooks/context-autopilot.test.js'],
    // PR 2 round 1: findings from the adoption PRs' reviews, and the same bug class swept through
    // both shell guards (every spelling gh and git accept for an option counts).
    ['the SQL guard ends a nested block comment at its first */', '.claude/hooks/check-destructive-sql.js', "if (sql[j] === '/' && sql[j + 1] === '*') {", 'if (false) {', '.claude/hooks/check-destructive-sql.test.js'],
    ['git-policy reads a failed branch lookup as a detached HEAD', '.claude/hooks/check-git-policy.js', 'if (!ctx.current && ctx.currentUnknown) {', 'if (false) {', '.claude/hooks/check-git-policy.test.js'],
    ["git-policy reads only an option's separated spelling (gh api --field=…)", '.claude/hooks/lib/gh-rest.js', 'if (eq !== -1) value = a.slice(eq + 1);', 'if (eq !== -1) continue;', '.claude/hooks/check-git-policy.test.js'],
    ['git-policy misses a method inside a short-flag cluster (gh api -iXPUT)', '.claude/hooks/lib/gh-rest.js', String.raw`const m = /^-i*([A-Za-z])([\s\S]*)$/.exec(a);`, String.raw`const m = /^-([A-Za-z])([\s\S]*)$/.exec(a);`, '.claude/hooks/check-git-policy.test.js'],
    ['git-policy takes any word "graphql" for the GraphQL endpoint', '.claude/hooks/check-git-policy.js', String.raw`if (/^(?:https?:\/\/[^/\s]+)?\/?(?:api\/)?graphql\/?$/i.test(endpoint)) {`, String.raw`if (/(?:^|\s)graphql(?:\s|$)/.test(text)) {`, '.claude/hooks/check-git-policy.test.js'],
    ['git-policy finds gh pr merge and gh api only with no option before the subcommand', '.claude/hooks/check-git-policy.js', 'const GH_OPTS = String.raw`(?:\\s+-\\S+(?:\\s+[^\\s-]\\S*)?)*?`;', "const GH_OPTS = '';", '.claude/hooks/check-git-policy.test.js'],
    ['git-policy reads a short-flag cluster as one unknown word (gh pr merge -db …)', '.claude/hooks/check-git-policy.js', "if (!a.startsWith('--')) {", "if (!a.startsWith('--') && a.length === 2) {", '.claude/hooks/check-git-policy.test.js'],
    ['git-policy ignores a --config-env= push override', '.claude/hooks/check-git-policy.js', "if (w.startsWith('--config-env=')) config.push(w.slice('--config-env='.length));", '', '.claude/hooks/check-git-policy.test.js'],
    ['git-policy reads -f only on its own (git worktree remove -ff)', '.claude/hooks/check-git-policy.js', '|| /^-[A-Za-z]*f/.test(a))) {', "|| a === '-f')) {", '.claude/hooks/check-git-policy.test.js'],
    ['git-policy reads the n in an -e pattern as a dry run (git clean)', '.claude/hooks/check-git-policy.js', "if (a[j] === 'e') {", 'if (false) {', '.claude/hooks/check-git-policy.test.js'],
    ['git-policy reads a path after -- as options (git clean)', '.claude/hooks/check-git-policy.js', "if (a === '--') break; // the rest are paths, whatever they look like", '', '.claude/hooks/check-git-policy.test.js'],
    ['git-policy reads a long option only when spelled out in full (git push --mir)', '.claude/hooks/check-git-policy.js', 'const hits = names.filter((n) => n.startsWith(name));', 'const hits = [];', '.claude/hooks/check-git-policy.test.js'],
    ['the PR guard finds gh pr create only with no option before the subcommand', '.claude/hooks/check-pr-sync.js', 'const GH_OPTS = String.raw`(?:\\s+-\\S+(?:\\s+[^\\s-]\\S*)?)*?`;', "const GH_OPTS = '';", '.claude/hooks/check-pr-sync.test.js'],
    ['the PR guard reads -B only at the start of a word (gh pr create -dB …)', '.claude/hooks/check-pr-sync.js', "const BOOL_CLUSTER = '[defw]*';", "const BOOL_CLUSTER = '';", '.claude/hooks/check-pr-sync.test.js'],
    ['the core takes the -- after cd for the directory', '.claude/hooks/lib/guard-core.js', "if (args[i] === '--') {", 'if (false) {', '.claude/hooks/check-git-policy.test.js'],
    ['ssm-run.js stops waiting before a slow delivery has run its course', '.claude/scripts/ssm-run.js', 'const POLL_DEADLINE_MS = (DELIVERY_S + REMOTE_EXEC_TIMEOUT_S + 30) * 1000;', 'const POLL_DEADLINE_MS = (REMOTE_EXEC_TIMEOUT_S + 30) * 1000;', '.claude/scripts/ssm-run.test.js'],
    ['ssm-run.js gives SSM the whole --wait to deliver the command again', '.claude/scripts/ssm-run.js', "'--timeout-seconds', String(DELIVERY_S),", "'--timeout-seconds', String(REMOTE_EXEC_TIMEOUT_S),", '.claude/scripts/ssm-run.test.js'],
    ['worktree.js loses the removal when a branch deletion fails', '.claude/scripts/worktree.js', 'const firstLine = (e) =>', 'const firstLine = (e) => { throw e; }; const unused = (e) =>', '.claude/scripts/worktree.test.js working'],
    ['worktree removal keeps a worktree for its handoff notes', '.claude/hooks/lib/worktree-files.js', 'if (DISPOSABLE_PREFIXES.some((p) => norm.startsWith(p))) return true;', '', '.claude/scripts/worktree.test.js working'],
    // PR 3: findings from the adoption PRs' reviews.
    ["worktree.js lets the caller's GIT_DIR pick the repository", '.claude/scripts/worktree.js', 'for (const k of Object.keys(process.env)) if (REPO_LOCAL_ENV.test(k)) delete process.env[k];', '', '.claude/scripts/worktree.test.js working'],
    ['worktree.js keeps config injected through the environment, which can redirect origin', '.claude/scripts/worktree.js', String.raw`|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+`, '', '.claude/scripts/worktree.test.js working'],
    ["the review helper takes CodeRabbit's empty reply review for the round", '.claude/scripts/coderabbit-prompt.js', 'const latest = reviews.filter(isRound).pop() || reviews[reviews.length - 1];', 'const latest = reviews[reviews.length - 1];', '.claude/scripts/coderabbit-prompt.test.js'],
    ['the review helper counts a review holding only replies as a round', '.claude/scripts/coderabbit-prompt.js', ' && !c.in_reply_to_id);', ');', '.claude/scripts/coderabbit-prompt.test.js'],
    ['the review helper skips an empty approval, reopening the round it closed', '.claude/scripts/coderabbit-prompt.js', 'const isRound = (r) => VERDICTS.has(r.state) || ', 'const isRound = (r) => ', '.claude/scripts/coderabbit-prompt.test.js'],
    ["the review helper reads CodeRabbit's verdict on the head only", '.claude/scripts/coderabbit-prompt.js', 'latestBy.set(r.user.login, r);', "if (r.user.login === BOT && !sameSha(r.commit_id || '', sha)) continue;\n    latestBy.set(r.user.login, r);", '.claude/scripts/coderabbit-prompt.test.js'],
    ['the review helper takes a COMMENTED review for a verdict', '.claude/scripts/coderabbit-prompt.js', 'if (!r.user || !VERDICTS.has(r.state)) continue;', 'if (!r.user) continue;', '.claude/scripts/coderabbit-prompt.test.js'],
    // The fair-use rule for a rate-limited head (2026-10-13); the merge guard relies on --merge-ready.
    ['the review helper never waives a rate-limited review', '.claude/scripts/coderabbit-prompt.js', 'const waived = (eta != null && eta * 1000 > WAIVE_AFTER_MS) || now - reportedAt >= WAIVE_AFTER_MS;', 'const waived = false;', '.claude/scripts/coderabbit-prompt.test.js'],
    ['the review helper waives a short cooldown', '.claude/scripts/coderabbit-prompt.js', '(eta != null && eta * 1000 > WAIVE_AFTER_MS)', '(eta != null)', '.claude/scripts/coderabbit-prompt.test.js'],
    ['the review helper waives a cooldown with no ETA at once', '.claude/scripts/coderabbit-prompt.js', '|| now - reportedAt >= WAIVE_AFTER_MS;', '|| eta == null;', '.claude/scripts/coderabbit-prompt.test.js'],
    ["the review helper waives a person's request for changes with the review", '.claude/scripts/coderabbit-prompt.js', 'if (waived && r.user.login === BOT) continue;', 'if (waived) continue;', '.claude/scripts/coderabbit-prompt.test.js'],
    // Fewer prompts (2026-10-13): your own branch's fast-forward runs unasked, and a clean round that
    // posts no review is clean.
    ['git-policy lets another branch take a push that is not a fast-forward', '.claude/hooks/check-git-policy.js', "if (ctx.tryGit(['merge-base', '--is-ancestor', tip, src]) === null) return", 'if (false) return', '.claude/hooks/check-git-policy.test.js'],
    ["git-policy lets a push to another branch carry someone else's commits", '.claude/hooks/check-git-policy.js', 'if (who.size) return `it carries commits by', 'if (false) return `it carries commits by', '.claude/hooks/check-git-policy.test.js'],
    ["git-policy never reads origin's tip before a push to another branch", '.claude/hooks/check-git-policy.js', "const head = ctx.tryGit(['log', merged.LOG_FORMAT, '-1', tip]);", "const head = '';", '.claude/hooks/check-git-policy.test.js'],
    ['git-policy ignores co-authors on a push to another branch', '.claude/hooks/lib/merged.js', 'for (const t of c.body.matchAll(CO_AUTHOR))', 'for (const t of [])', '.claude/hooks/check-git-policy.test.js'],
    ['git-policy reads commits in a shallow clone on a push to another branch', '.claude/hooks/check-git-policy.js', "if (shallow !== 'false') return", 'if (false) return', '.claude/hooks/check-git-policy.test.js'],
    ['git-policy reads past its commit limit on a push to another branch', '.claude/hooks/check-git-policy.js', 'if (count !== null && Number(count) > MAX_PUSH_COMMITS) return', 'if (false) return', '.claude/hooks/check-git-policy.test.js'],
    ["git-policy takes a cloud agent's commits for the developer's", '.claude/hooks/check-git-policy.js', "if (ctx.cloudAgent) return \"a cloud agent's identity", "if (false) return \"a cloud agent's identity", '.claude/hooks/check-git-policy.test.js'],
    ['the PR guard asks about --repo naming this very repository', '.claude/hooks/check-pr-sync.js', ' && !namesThisRepo(repoNamed, git)) {', ') {', '.claude/hooks/check-pr-sync.test.js'],
    ['the review helper never calls a round with no review clean', '.claude/scripts/coderabbit-prompt.js', "state: ready.ready ? 'clean' : rateLimited ? 'rate-limited' : waiting ? 'pending' : 'blocked'", "state: false ? 'clean' : rateLimited ? 'rate-limited' : waiting ? 'pending' : 'blocked'", '.claude/scripts/coderabbit-prompt.test.js'],
    ['the review helper stops waiting on a round with no review while CodeRabbit is still on it', '.claude/scripts/coderabbit-prompt.js', "state: ready.ready ? 'clean' : rateLimited ? 'rate-limited' : waiting ? 'pending' : 'blocked'", "state: ready.ready ? 'clean' : rateLimited ? 'rate-limited' : 'blocked'", '.claude/scripts/coderabbit-prompt.test.js'],
    ['the review helper reports a no-review rate limit as plain pending', '.claude/scripts/coderabbit-prompt.js', "state: ready.ready ? 'clean' : rateLimited ? 'rate-limited' : waiting ? 'pending' : 'blocked'", "state: ready.ready ? 'clean' : false ? 'rate-limited' : waiting ? 'pending' : 'blocked'", '.claude/scripts/coderabbit-prompt.test.js'],
    ['the review helper gives a no-review rate limit no retrigger time', '.claude/scripts/coderabbit-prompt.js', 'if (rateLimited) Object.assign(out, retriggerInfo(rateLimitInfo(facts.issueComments), st, now));', '', '.claude/scripts/coderabbit-prompt.test.js'],
    // The orchestrator (PR 3): subagent asks, spawns, leads, short-lived branches, deletion.
    ['the core lets a Claude Code subagent ask the developer', '.claude/hooks/lib/guard-core.js', "const handedBack = decision === 'ask' && Boolean(payload && payload.subagent);", 'const handedBack = false;', '.claude/hooks/check-git-policy.test.js'],
    ['the core reads a Grok child as a Claude Code subagent', '.claude/hooks/lib/guard-core.js', "const subagent = host === 'claude' ? firstString(obj.agent_id) : '';", 'const subagent = firstString(obj.agent_id, obj.subagentType);', '.claude/hooks/check-git-policy.test.js'],
    ['git-policy lets a lead spawn any subagent', '.claude/hooks/check-git-policy.js', "if (payload.agentType === 'lead' && !HELPERS.has(type)) {", 'if (false) {', '.claude/hooks/check-git-policy.test.js'],
    ["git-policy lets a caller override a helper's pinned model", '.claude/hooks/check-git-policy.js', 'if (HELPERS.has(type) && input.model) {', 'if (false) {', '.claude/hooks/check-git-policy.test.js'],
    ['git-policy lets a subagent merge a PR', '.claude/hooks/check-git-policy.js', "if (ctx.sub) return verdict('deny', 'A subagent never merges", "if (false) return verdict('deny', 'A subagent never merges", '.claude/hooks/check-git-policy.test.js'],
    ['the Jira guard skips the ask where repo.json sets up no Jira project', '.claude/hooks/check-jira-create.js', "} else if (unasked || !cfg || ((cfg.mcp && cfg.mcp.servers) || []).includes('atlassian')) {", '} else if (false) {', '.claude/hooks/check-jira-create.test.js'],
    ['the Jira guard lets an unreadable Jira edit through', '.claude/hooks/check-jira-create.js', 'return /createJiraIssue|editJiraIssue|transitionJiraIssue|addCommentToJiraIssue|addOrEditJiraIssueComment|executeDestructive|executeWrite/.test(raw) ? out.ask(', 'return /createJiraIssue|executeDestructive|executeWrite/.test(raw) ? out.ask(', '.claude/hooks/check-jira-create.test.js'],
    ['the Jira guard with no core lets a Jira edit through', '.claude/hooks/check-jira-create.js', '    if (/createJiraIssue|editJiraIssue|transitionJiraIssue|addCommentToJiraIssue|addOrEditJiraIssueComment|executeDestructive|executeWrite/.test(raw)) {', '    if (/createJiraIssue/.test(raw)) {', '.claude/hooks/check-jira-create.test.js'],
    ['git-policy lets a subagent run a --read check on production', '.claude/hooks/check-git-policy.js', '  if (!ctx.sub && ssmReadCheck(words, i, ctx, deps, f)) return ALLOW;', '  if (ssmReadCheck(words, i, ctx, deps, f)) return ALLOW;', '.claude/hooks/check-git-policy.test.js'],
    ['git-policy lets a session message carry a live code', '.claude/hooks/check-git-policy.js', "if (SESSION_MESSAGE.test(payload.toolName || '') && carriesLiveCode(stringsIn(payload.input).join('\\n'))) {", 'if (false) {', '.claude/hooks/check-git-policy.test.js'],
    ['the Jira guard lets a subagent write to Jira', '.claude/hooks/check-jira-create.js', 'if ((generic || JIRA_WRITE.test(op)) && core.isSubagent(payload)) {', 'if (false) {', '.claude/hooks/check-jira-create.test.js'],
    ["the Jira guard lets a subagent's Jira write through executeWrite", '.claude/hooks/check-jira-create.js', 'if ((generic || JIRA_WRITE.test(op)) && core.isSubagent(payload)) {', 'if (!generic && JIRA_WRITE.test(op) && core.isSubagent(payload)) {', '.claude/hooks/check-jira-create.test.js'],
    ["the Jira guard reads every executeWrite as another product's", '.claude/hooks/check-jira-create.js', 'if (generic && !isJiraOp(opName(payload.input))) return out.allow();', 'if (generic) return out.allow();', '.claude/hooks/check-jira-create.test.js'],
    ['the Jira guard reads every executeWrite as a Jira write', '.claude/hooks/check-jira-create.js', 'const isJiraOp = (name) => !NOT_JIRA.test(name) || /jira|issue/i.test(name);', 'const isJiraOp = () => true;', '.claude/hooks/check-jira-create.test.js'],
    ['the Jira guard reads a Confluence operation that names a Jira issue as Confluence', '.claude/hooks/check-jira-create.js', 'const isJiraOp = (name) => !NOT_JIRA.test(name) || /jira|issue/i.test(name);', 'const isJiraOp = (name) => !NOT_JIRA.test(name);', '.claude/hooks/check-jira-create.test.js'],
    ['a create through executeWrite is judged on the wrapper, not its inputs', '.claude/hooks/check-jira-create.js', 'const opInput = generic ? payload.input.inputs : payload.input;', 'const opInput = payload.input;', '.claude/hooks/check-jira-create.test.js'],
    ['the PR guard lets a subagent open a PR', '.claude/hooks/check-pr-sync.js', 'if (core.isSubagent(payload)) return out.deny(', 'if (false) return out.deny(', '.claude/hooks/check-pr-sync.test.js'],
    ['the PR guard judges a REST create on another host by this checkout', '.claude/hooks/check-pr-sync.js', 'if (rest && rest.host) return out.ask(', 'if (false) return out.ask(', '.claude/hooks/check-pr-sync.test.js'],
    // Subagent containment (PR 3, section E): every tool's subagents, pushes, ref writes, the claim,
    // branches, PRs, the API, worktree.js and deleting run worktrees by hand.
    ['the core misses a Cursor subagent', '.claude/hooks/lib/guard-core.js', '(payload.subagent || payload.parentToolCallId || payload.grokChild)', '(payload.subagent || payload.grokChild)', '.claude/hooks/check-git-policy.test.js'],
    ['the core misses a Grok child', '.claude/hooks/lib/guard-core.js', '(payload.subagent || payload.parentToolCallId || payload.grokChild)', '(payload.subagent || payload.parentToolCallId)', '.claude/hooks/check-git-policy.test.js'],
    ["the core reads Grok's child marker in any tool", '.claude/hooks/lib/guard-core.js', "const grokChild = host === 'grok' ? firstString(obj.subagentType, obj.subagent_type) : '';", 'const grokChild = firstString(obj.subagentType, obj.subagent_type);', '.claude/hooks/check-git-policy.test.js'],
    ['git-policy treats every call as the main session', '.claude/hooks/check-git-policy.js', 'const sub = core.isSubagent(payload);', 'const sub = false;', '.claude/hooks/check-git-policy.test.js'],
    ["git-policy skips the main session's update-ref with its commits", '.claude/hooks/check-git-policy.js', "!words.includes('update-ref')", 'true', '.claude/hooks/check-git-policy.test.js'],
    ['git-policy lets a subagent push', '.claude/hooks/check-git-policy.js', "if (ctx.sub && !p.dryRun) return verdict('deny', 'A subagent never pushes", "if (false) return verdict('deny', 'A subagent never pushes", '.claude/hooks/check-git-policy.test.js'],
    ['git-policy lets a subagent write refs in a main checkout', '.claude/hooks/check-git-policy.js', 'if (same(dirs[0], dirs[1])) {', 'if (false) {', '.claude/hooks/check-git-policy.test.js'],
    ['git-policy lets a subagent write on a long-lived branch', '.claude/hooks/check-git-policy.js', "return verdict('deny', `A subagent writes only on its own temp branch", "if (false) return verdict('deny', `A subagent writes only on its own temp branch", '.claude/hooks/check-git-policy.test.js'],
    ['git-policy lets a subagent write where it cannot tell the checkout', '.claude/hooks/check-git-policy.js', "if (dirs.length !== 2) return verdict('deny',", "if (false) return verdict('deny',", '.claude/hooks/check-git-policy.test.js'],
    ['git-policy lets two agents write in one worktree', '.claude/hooks/check-git-policy.js', 'if (held && held.agent !== ctx.agentId && claims.isFresh(held, Date.now(), ctx.transcript)) {', 'if (false) {', '.claude/hooks/check-git-policy.test.js'],
    ['git-policy never claims a worktree', '.claude/hooks/check-git-policy.js', 'claims.writeClaim(dirs[0], ctx.agentId, Date.now(), ctx.transcript);', '', '.claude/hooks/check-git-policy.test.js'],
    ['a worktree claim never goes stale', '.claude/hooks/lib/claim.js', 'if (file == null) return now - claim.at < CLAIM_FRESH_MS;', 'if (file == null) return true;', '.claude/hooks/check-git-policy.test.js'],
    ['git-policy lets a subagent use the stash', '.claude/hooks/check-git-policy.js', "if (verb === 'stash') {", 'if (false) {', '.claude/hooks/check-git-policy.test.js'],
    ['git-policy lets a subagent reset a branch with checkout -B or switch -C', '.claude/hooks/check-git-policy.js', 'return `A subagent never resets a branch to a new place', '`A subagent never resets a branch to a new place', '.claude/hooks/check-git-policy.test.js'],
    ['git-policy lets a subagent check out a long-lived branch', '.claude/hooks/check-git-policy.js', 'return branch ? `A subagent works only on its own temp branch', 'return false ? `A subagent works only on its own temp branch', '.claude/hooks/check-git-policy.test.js'],
    ["git-policy reads a new branch's start point as a checkout", '.claude/hooks/check-git-policy.js', "if (creating) return '';", '', '.claude/hooks/check-git-policy.test.js'],
    ['git-policy lets a subagent run update-ref', '.claude/hooks/check-git-policy.js', "if (verb === 'update-ref') return verdict('deny', 'A subagent never moves refs", "if (false) return verdict('deny', 'A subagent never moves refs", '.claude/hooks/check-git-policy.test.js'],
    ['git-policy lets update-ref -d delete any branch', '.claude/hooks/check-git-policy.js', "return ref.startsWith('refs/heads/') ? judgeDeletion(", 'return false ? judgeDeletion(', '.claude/hooks/check-git-policy.test.js'],
    ['git-policy lets update-ref --stdin through', '.claude/hooks/check-git-policy.js', "if (args.includes('--stdin')) return verdict('ask',", "if (false) return verdict('ask',", '.claude/hooks/check-git-policy.test.js'],
    ['git-policy lets a subagent force, rename or copy a branch', '.claude/hooks/check-git-policy.js', 'if (ctx.sub && (moveOrCopy || (force && !del))) {', 'if (false) {', '.claude/hooks/check-git-policy.test.js'],
    ['git-policy lets branch -M/-C overwrite a branch', '.claude/hooks/check-git-policy.js', "return judgeDeletion(dest, ctx, deps, 'local', true);", 'return ALLOW;', '.claude/hooks/check-git-policy.test.js'],
    ['git-policy lets a subagent reopen, ready or retarget a PR', '.claude/hooks/check-git-policy.js', "const verb = words.slice(words.indexOf('pr') + 1)", "return ALLOW; const verb = words.slice(words.indexOf('pr') + 1)", '.claude/hooks/check-git-policy.test.js'],
    ['git-policy lets anyone open a PR through the REST API', '.claude/hooks/check-git-policy.js', String.raw`if (/(?:^|\/)pulls\/?$/.test(endpoint)) return verdict('deny', API_OPENS_PR);`, '', '.claude/hooks/check-git-policy.test.js'],
    ['git-policy lets anyone open a PR through GraphQL', '.claude/hooks/check-git-policy.js', String.raw`if (/\b(createPullRequest|reopenPullRequest)\b/.test(text)) return verdict('deny', API_OPENS_PR);`, '', '.claude/hooks/check-git-policy.test.js'],
    ['git-policy lets a subagent change a PR through the REST API', '.claude/hooks/check-git-policy.js', String.raw`if (ctx.sub && /(?:^|\/)pulls(?:\/|$)/.test(endpoint)) return verdict('deny', API_SUB_PR);`, '', '.claude/hooks/check-git-policy.test.js'],
    ["the REST helpers drop gh api's --hostname", '.claude/hooks/lib/gh-rest.js', "else if (name === '--hostname') r.hostname = value;", '', '.claude/hooks/gh-rest.test.js'],
    ['git-policy lets a subagent change a PR through a GraphQL mutation', '.claude/hooks/check-git-policy.js', String.raw`if (ctx.sub && /\bmutation\b/.test(text) && /PullRequest/.test(text)) return verdict('deny', API_SUB_PR);`, '', '.claude/hooks/check-git-policy.test.js'],
    ['git-policy lets a subagent run worktree.js add', '.claude/hooks/check-git-policy.js', 'if (i === -1 || !WORKTREE_SCRIPT.test(words[i]) || WORKTREE_SUBAGENT_OK.has(words[i + 1])) return ALLOW;', 'return ALLOW;', '.claude/hooks/check-git-policy.test.js'],
    // 2026-10-26: worktree.js counts only as the main module node runs, not as a word anywhere.
    ['git-policy reads worktree.js anywhere in a node command as running it', '.claude/hooks/check-git-policy.js', 'const i = mainModule(words);', 'const i = words.findIndex((w) => WORKTREE_SCRIPT.test(w));', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy takes node --check for a run of the script', '.claude/hooks/check-git-policy.js', "if (NODE_NO_MAIN.has(w.split('=')[0])) return -1;", '', '.claude/hooks/check-git-policy.test.js table'],
    ["git-policy reads a node option's value as the main module", '.claude/hooks/check-git-policy.js', 'if (NODE_VALUE.has(w)) i++;', '', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy denies a subagent worktree.js list', '.claude/hooks/check-git-policy.js', "const WORKTREE_SUBAGENT_OK = new Set(['list', 'suite']);", 'const WORKTREE_SUBAGENT_OK = new Set([]);', '.claude/hooks/check-git-policy.test.js'],
    ['git-policy lets rm -rf take a run worktree', '.claude/hooks/check-git-policy.js', 'if (at !== -1 && parts.length - at <= 2) {', 'if (false) {', '.claude/hooks/check-git-policy.test.js'],
    ['git-policy asks about deleting inside a run worktree', '.claude/hooks/check-git-policy.js', 'if (at !== -1 && parts.length - at <= 2) {', 'if (at !== -1) {', '.claude/hooks/check-git-policy.test.js'],
    ['git-policy lets a pattern under agent-worktrees through', '.claude/hooks/check-git-policy.js', 'if (!/agent-worktrees/i.test(t)) continue;', 'continue;', '.claude/hooks/check-git-policy.test.js'],
    // The Workflow tool (PR 3, Pass C): no isolation, no helper model, an approved run plan.
    ['git-policy never judges the Workflow tool', '.claude/hooks/check-git-policy.js', "if (payload.toolName === 'Workflow') return judgeWorkflow(payload, deps);", '', '.claude/hooks/check-git-policy.test.js'],
    ['git-policy lets a workflow pass isolation', '.claude/hooks/check-git-policy.js', String.raw`if (/\bisolation\s*:/.test(script)) {`, 'if (false) {', '.claude/hooks/check-git-policy.test.js'],
    ['git-policy lets a workflow give a helper a model', '.claude/hooks/check-git-policy.js', String.raw`.some((o) => /agentType\s*:\s*['"` + '`' + String.raw`](?:scout|verifier)['"` + '`' + String.raw`]/.test(o) && /\bmodel\s*:/.test(o))`, '.some(() => false)', '.claude/hooks/check-git-policy.test.js'],
    ['git-policy reads only inline workflow scripts', '.claude/hooks/check-git-policy.js', "if (typeof input.scriptPath === 'string' && input.scriptPath) candidates.push(", "if (false) candidates.push(", '.claude/hooks/check-git-policy.test.js'],
    ['git-policy lets a subagent start a workflow', '.claude/hooks/check-git-policy.js', "if (core.isSubagent(payload)) return verdict('deny', 'A subagent never starts a workflow", "if (false) return verdict('deny', 'A subagent never starts a workflow", '.claude/hooks/check-git-policy.test.js'],
    ['git-policy lets any workflow spawn leads unasked', '.claude/hooks/check-git-policy.js', "if (/['\"`]lead['\"`]/.test(script)) return verdict('ask',", "if (false) return verdict('ask',", '.claude/hooks/check-git-policy.test.js'],
    ['git-policy lets an orchestrated build run from plan mode', '.claude/hooks/check-git-policy.js', "if (payload.permissionMode === 'plan') {", 'if (false) {', '.claude/hooks/check-git-policy.test.js'],
    ['git-policy takes any approval hash', '.claude/hooks/check-git-policy.js', "if (String(args.approval || '').toLowerCase() !== approved.sha) {", 'if (false) {', '.claude/hooks/check-git-policy.test.js'],
    ['git-policy ignores a plan run after the approval', '.claude/hooks/check-git-policy.js', 'if (approved.planRunAfter) return verdict(', 'if (false) return verdict(', '.claude/hooks/check-git-policy.test.js'],
    ['git-policy takes a quoted approval message for an approval', '.claude/hooks/check-git-policy.js', "if (c.type === 'tool_result' && exits.has(c.tool_use_id) && !c.is_error", "if (c.type === 'tool_result' && !c.is_error", '.claude/hooks/check-git-policy.test.js'],
    ['git-policy takes a rejected plan for an approval', '.claude/hooks/check-git-policy.js', 'if (/^User has approved your plan/.test(said)) {', 'if (true) {', '.claude/hooks/check-git-policy.test.js'],
    ['git-policy keeps the first approval, not the last', '.claude/hooks/check-git-policy.js', '          plan = e.toolUseResult.plan;', '          plan = plan === null ? e.toolUseResult.plan : plan;', '.claude/hooks/check-git-policy.test.js'],
    // The Workflow tool (EX-766, T-run): a persisted approval, the plan file and tasks bound to the
    // approval, and any workflow agent that can write.
    ['git-policy reads an approval persisted out of the transcript as none', '.claude/hooks/check-git-policy.js', ").replace(PERSISTED, '');", ');', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy takes any plan file for the approved one', '.claude/hooks/check-git-policy.js', 'if (planSha(planFile.text) !== approved.sha) {', 'if (false) {', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy lets a build launch tasks the plan never names', '.claude/hooks/check-git-policy.js', 'if (unnamed.length) {', 'if (false) {', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy finds a task id inside another word of the plan', '.claude/hooks/check-git-policy.js', '(?<![A-Za-z0-9_.-])${esc}', '${esc}', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy lets any workflow agent write unasked', '.claude/hooks/check-git-policy.js', "if (writer !== undefined) return verdict('ask',", "if (false) return verdict('ask',", '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy takes an agent with no type for a read-only one', '.claude/hooks/check-git-policy.js', '.find((type) => !READ_ONLY_AGENTS.has(type));', '.find((type) => type && !READ_ONLY_AGENTS.has(type));', '.claude/hooks/check-git-policy.test.js table'],
    // Fail closed on agents the guard cannot see, only the vendored orchestrate-run, an absolute plan file.
    ['git-policy allows a workflow whose script starts no agent it can see', '.claude/hooks/check-git-policy.js', "if (!calls.length) return verdict('ask',", "if (false) return verdict('ask',", '.claude/hooks/check-git-policy.test.js table'],
    // A built-in workflow by name (/deep-research): a hook's ask makes Claude Code's approval send an
    // empty script, so the guard defers; never for the name the approved-plan rules bind.
    ['git-policy asks before a built-in workflow by name (its approval then runs an empty script)', '.claude/hooks/check-git-policy.js', "if (!file && typeof input.script !== 'string' && !input.scriptPath && typeof input.name === 'string' && input.name && input.name !== 'orchestrate-run') return ALLOW;", 'if (false) return ALLOW;', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy passes the name orchestrate-run unread when no file holds it', '.claude/hooks/check-git-policy.js', " && input.name !== 'orchestrate-run') return ALLOW;", ') return ALLOW;', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy misses a nested workflow', '.claude/hooks/check-git-policy.js', String.raw`if (/(?<![\w$])workflow(?![\w$])/.test(code)) return 'runs a nested workflow';`, '', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy misses agent used other than as a direct call', '.claude/hooks/check-git-policy.js', String.raw`if (/\.\s*$/.test(code.slice(Math.max(0, m.index - 16), m.index)) || !/^\s*\(/.test(code.slice(m.index + 5, m.index + 64))) return`, 'if (false) return', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy reads the words in prompts and comments as code', '.claude/hooks/check-git-policy.js', 'const code = codeOf(script);', 'const code = script;', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy takes an inline script for orchestrate-run by its own meta name', '.claude/hooks/check-git-policy.js', 'const orchestrate = Boolean(file) && vendoredOrchestrate(file, deps);', 'const orchestrate = (Boolean(file) && vendoredOrchestrate(file, deps)) || /orchestrate-run/.test(script);', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy takes the name orchestrate-run for whatever script runs beside it', '.claude/hooks/check-git-policy.js', 'const orchestrate = Boolean(file) && vendoredOrchestrate(file, deps);', "const orchestrate = input.name === 'orchestrate-run' || (Boolean(file) && vendoredOrchestrate(file, deps));", '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy takes any orchestrate-run.js for the vendored script', '.claude/hooks/check-git-policy.js', "const same = process.platform === 'win32' ? got.toLowerCase() === want.toLowerCase() : got === want;", "const same = path.basename(got) === 'orchestrate-run.js';", '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy takes a copy under another .claude/workflows for the vendored script', '.claude/hooks/check-git-policy.js', "const same = process.platform === 'win32' ? got.toLowerCase() === want.toLowerCase() : got === want;", String.raw`const same = /(?:^|[\\/])\.claude[\\/]workflows[\\/]orchestrate-run\.js$/.test(got);`, '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy takes an edited or unsynced orchestrate-run.js for the vendored script', '.claude/hooks/check-git-policy.js', "if ((deps.lockedAsset ? deps.lockedAsset(ORCHESTRATE_REL, base) : 'unlocked') !== 'match') return false;", '', '.claude/hooks/check-git-policy.test.js table'],
    ["git-policy takes the cwd repo's orchestrate-run for the session's", '.claude/hooks/check-git-policy.js', 'const base = deps.guardRoot || deps.root || deps.cwd;', 'const base = deps.root || deps.cwd;', '.claude/hooks/check-git-policy.test.js table'],
    ['the real hook loses the checkout it runs from', '.claude/hooks/check-git-policy.js', '    guardRoot,\n    sessionList: session,', '    guardRoot: undefined,\n    sessionList: session,', '.claude/hooks/check-git-policy.test.js'],
    ["the real hook reads the session's lock in the cwd repo", '.claude/hooks/check-git-policy.js', 'lockedAsset: (rel, at = root) => lockedAsset(at, rel),', 'lockedAsset: (rel) => lockedAsset(root, rel),', '.claude/hooks/check-git-policy.test.js'],
    ['git-policy reads a relative plan file', '.claude/hooks/check-git-policy.js', String.raw`if (!/^(?:[A-Za-z]:[\\/]|\/)/.test(file)) return { error:`, 'if (false) return { error:', '.claude/hooks/check-git-policy.test.js table'],
    // Production workflows (PR 3b): the repo's list, gh workflow run and gh run rerun, the dispatch
    // and rerun API calls, a broken repo.json, and a subagent handed back in every tool. The table
    // catches each, so these pay for the table only.
    ['git-policy misses a listed production workflow by its file', '.claude/hooks/check-git-policy.js', 'if (prod.has(file)) return { production: true', 'if (false) return { production: true', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy misses a production workflow by its display name', '.claude/hooks/check-git-policy.js', 'const hit = named.find((w) => prod.has(w.file.toLowerCase()));', 'const hit = null;', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy misses a workflow that calls a production one', '.claude/hooks/check-git-policy.js', 'if (!prod.has(f) && w.calls.some((c) => prod.has(c.toLowerCase()))) {', 'if (false) {', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy lets a workflow id through', '.claude/hooks/check-git-policy.js', String.raw`if (/^\d+$/.test(s)) return { unknown: true`, String.raw`if (/^\d+$/.test(s)) return {}; if (false) return { unknown: true`, '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy lets gh run rerun through', '.claude/hooks/check-git-policy.js', "return askOrHandBack(ctx, '`gh run rerun` runs", "return ALLOW; return askOrHandBack(ctx, '`gh run rerun` runs", '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy lets the workflow dispatch API through', '.claude/hooks/check-git-policy.js', 'const dispatch = /^repos', 'const dispatch = null && /^repos', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy lets the rerun API through', '.claude/hooks/check-git-policy.js', String.raw`const rerun = /(?:^|\/)actions`, String.raw`const rerun = false && /(?:^|\/)actions`, '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy lets a repository dispatch through', '.claude/hooks/check-git-policy.js', 'const repoDispatch = /^repos', 'const repoDispatch = false && /^repos', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy asks in a repo with no production list', '.claude/hooks/check-git-policy.js', 'if (list.length) return { list };', 'return { list };', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy reads a broken repo.json as no production list', '.claude/hooks/check-git-policy.js', '} else if (!deps.configMissing) return { broken:', '} else if (false) return { broken:', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy asks a subagent instead of handing the action back', '.claude/hooks/check-git-policy.js', "const askOrHandBack = (ctx, reason) => (ctx.sub ? verdict('deny', ctx.handBack(reason)) : verdict('ask', reason));", "const askOrHandBack = (ctx, reason) => verdict('ask', reason);", '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy lets -R start a workflow in another repository unasked', '.claude/hooks/check-git-policy.js', "return ctx.originSlug && slug === ctx.originSlug ? '' : `-R ${repo} names another repository`;", "return '';", '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy takes --help=false for help', '.claude/hooks/check-git-policy.js', "if (name === '--help') r.help = eq === -1 || GO_TRUE.has(a.slice(eq + 1));", "if (name === '--help') r.help = true;", '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy takes -h=false for help', '.claude/hooks/check-git-policy.js', "if (a[j] === 'h') r.help = GO_TRUE.has(a.slice(j + 2));", "if (a[j] === 'h') r.help = true;", '.claude/hooks/check-git-policy.test.js table'],
    // The developer's ~/.agent-tooling folder (PR 3b): the credentials named, a path inside it, and a
    // relative path read from where a cd left the command.
    ['git-policy lets a command name the Jira credentials', '.claude/hooks/check-git-policy.js', 'if (CREDENTIALS_NAMED.test(cmd)) return DEV_FOLDER;', '', '.claude/hooks/check-git-policy.test.js table'],
    ["git-policy lets a path inside the developer's folder through", '.claude/hooks/check-git-policy.js', 'if (inside(abs)) return DEV_FOLDER;', '', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy cuts a word at a quoted home reference ("$HOME"/.agent-tooling)', '.claude/hooks/check-git-policy.js', "const joined = cmd.replace(QUOTED_PIECE, '$2');", 'const joined = cmd;', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy reads a relative path from the session directory, past a cd', '.claude/hooks/check-git-policy.js', 'const where = core.effectiveCwd(cmd, dialects, deps.cwd, m.index);', 'const where = { cwd: deps.cwd };', '.claude/hooks/check-git-policy.test.js table'],
    // jira.js (PR 3b): every delete asks, a subagent hands it back, and only the synced copy runs.
    ['git-policy lets a jira.js delete run unasked', '.claude/hooks/check-git-policy.js', 'if (args.every((a) => JIRA_HELP.has(a))) return ALLOW;', 'return ALLOW;', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy lets a subagent run jira.js', '.claude/hooks/check-git-policy.js', 'if (args.every((a) => JIRA_HELP.has(a))) return ALLOW;', 'if (ctx.sub || args.every((a) => JIRA_HELP.has(a))) return ALLOW;', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy runs a jira.js edited since the sync', '.claude/hooks/check-git-policy.js', "if (!same || (deps.lockedAsset ? deps.lockedAsset(JIRA_REL) : 'unlocked') !== 'match') {", 'if (!same) {', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy misses a jira.js named without .js', '.claude/hooks/check-git-policy.js', 'return isFile(`${abs}.js`) || isWant(`${abs}.js`) ? `${abs}.js` : null;', 'return null;', '.claude/hooks/check-git-policy.test.js table'],
    ['repo-config takes a workflow name without .yml', '.claude/hooks/lib/repo-config.js', 'const WORKFLOW_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*[.]ya?ml$/;', 'const WORKFLOW_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;', '.claude/hooks/check-git-policy.test.js table'],
    ["the core's hand-back loses its prefix", '.claude/hooks/lib/guard-core.js', 'return `HAND BACK: ${reason}', 'return `${reason}', '.claude/hooks/check-git-policy.test.js table'],
    // Claim liveness (PR 3b): a claim ends with its owner. The owner's own transcript, found from the
    // caller's transcript_path (workflow agents' included), decides; without it, the 60-minute rule.
    ["a quiet lead's claim still blocks the next lead", '.claude/hooks/lib/claim.js', 'return now - last < (inToolCall(file) ? CLAIM_FRESH_MS : OWNER_IDLE_MS);', 'return true;', '.claude/hooks/check-git-policy.test.js table'],
    ["a live lead's claim lapses", '.claude/hooks/lib/claim.js', 'return now - last < (inToolCall(file) ? CLAIM_FRESH_MS : OWNER_IDLE_MS);', 'return false;', '.claude/hooks/check-git-policy.test.js table'],
    ["a finished workflow agent's claim still blocks", '.claude/hooks/lib/claim.js', 'if (finished(file, claim.agent)) return false;', '', '.claude/hooks/check-git-policy.test.js table'],
    ["a journal's start line ends the claim", '.claude/hooks/lib/claim.js', "return e && e.type === 'result' && e.agentId === agent;", 'return e && e.agentId === agent;', '.claude/hooks/check-git-policy.test.js table'],
    ["another agent's result ends the claim", '.claude/hooks/lib/claim.js', "return e && e.type === 'result' && e.agentId === agent;", "return e && e.type === 'result';", '.claude/hooks/check-git-policy.test.js table'],
    ['the idle window shrinks back to 10 minutes', '.claude/hooks/lib/claim.js', 'const OWNER_IDLE_MS = 15 * 60 * 1000;', 'const OWNER_IDLE_MS = 10 * 60 * 1000;', '.claude/hooks/check-git-policy.test.js table'],
    ['a lead inside a long tool call loses its claim', '.claude/hooks/lib/claim.js', '(inToolCall(file) ? CLAIM_FRESH_MS : OWNER_IDLE_MS)', '(OWNER_IDLE_MS)', '.claude/hooks/check-git-policy.test.js table'],
    ["a dead lead's dangling tool call holds the claim forever", '.claude/hooks/lib/claim.js', '(inToolCall(file) ? CLAIM_FRESH_MS : OWNER_IDLE_MS)', '(inToolCall(file) ? Infinity : OWNER_IDLE_MS)', '.claude/hooks/check-git-policy.test.js table'],
    ["the claim misses the owner from a subagent's own transcript path", '.claude/hooks/lib/claim.js', "return at !== -1 ? transcript.slice(0, at + '/subagents'.length) : path.join(", 'return path.join(', '.claude/hooks/check-git-policy.test.js table'],
    ["the claim misses a workflow agent's transcript", '.claude/hooks/lib/claim.js', 'const t = d.isDirectory() && depth < SCAN_DEPTH ? find(path.join(dir, d.name), depth + 1) : null;', 'const t = null;', '.claude/hooks/check-git-policy.test.js table'],
    ["git-policy judges a claim without the caller's transcript", '.claude/hooks/check-git-policy.js', 'claims.isFresh(held, Date.now(), ctx.transcript)', 'claims.isFresh(held)', '.claude/hooks/check-git-policy.test.js table'],
    ['the claim refusal is not a HAND BACK', '.claude/hooks/check-git-policy.js', "return verdict('deny', `HAND BACK: Another agent (", "return verdict('deny', `Another agent (", '.claude/hooks/check-git-policy.test.js table'],
    // A finished Agent-tool subagent lets go at once, and a claim records its writer's transcript, so a
    // reader from another session, or worktree.js, still finds the owner (fix pass 9).
    ["a finished Agent-tool subagent's claim still blocks", '.claude/hooks/lib/claim.js', 'if (endedTurn(file)) return false;', '', '.claude/hooks/check-git-policy.test.js table'],
    ["a tool result that did not end the turn ends the claim", '.claude/hooks/lib/claim.js', "if (last.type === 'user') return last.toolEndsTurn === true;", "if (last.type === 'user') return last.toolEndsTurn !== undefined;", '.claude/hooks/check-git-policy.test.js table'],
    ["a final plain-text answer keeps the claim", '.claude/hooks/lib/claim.js', "return !!last.message && last.message.stop_reason === 'end_turn';", 'return false;', '.claude/hooks/check-git-policy.test.js table'],
    ["a streaming text message ends the claim", '.claude/hooks/lib/claim.js', "return !!last.message && last.message.stop_reason === 'end_turn';", 'return !!last.message;', '.claude/hooks/check-git-policy.test.js table'],
    ["a trailing attachment hides the result that ended the turn", '.claude/hooks/lib/claim.js', ".filter((e) => e && (e.type === 'user' || e.type === 'assistant')).pop();", '.pop();', '.claude/hooks/check-git-policy.test.js table'],
    ["a resumed subagent loses its claim to its old result", '.claude/hooks/lib/claim.js', ".filter((e) => e && (e.type === 'user' || e.type === 'assistant')).pop();", ".filter((e) => e && e.toolEndsTurn === true).pop();", '.claude/hooks/check-git-policy.test.js table'],
    ["the claim forgets its own transcript", '.claude/hooks/lib/claim.js', ' || agentTranscript(claim.transcript, claim.agent);', ';', '.claude/hooks/check-git-policy.test.js table'],
    ["readClaim drops the claim's transcript", '.claude/hooks/lib/claim.js', "transcript: typeof c.transcript === 'string' ? c.transcript : ''", "transcript: ''", '.claude/hooks/check-git-policy.test.js table'],
    ["writeClaim drops the writer's transcript", '.claude/hooks/lib/claim.js', '? { agent, at: now, transcript } :', '? { agent, at: now } :', '.claude/hooks/check-git-policy.test.js table'],
    ["git-policy claims without the writer's transcript", '.claude/hooks/check-git-policy.js', 'claims.writeClaim(dirs[0], ctx.agentId, Date.now(), ctx.transcript);', 'claims.writeClaim(dirs[0], ctx.agentId, Date.now());', '.claude/hooks/check-git-policy.test.js table'],
    // jira.js itself (PR 3b): the token goes to Atlassian only, is never printed or read from the
    // environment, and nothing is deleted unless every issue passes.
    ['jira.js sends the token to any site', '.claude/scripts/jira.js', 'if (!SITE.test(siteText)) return refuse(', 'if (false) return refuse(', '.claude/scripts/jira.test.js'],
    ['jira.js echoes a malformed credentials file', '.claude/scripts/jira.js', '  } catch {\n    // Fixed text: a JSON error message quotes the file', '  } catch (e) {\n    return { file, problems: [String(e.message)] };\n    // Fixed text: a JSON error message quotes the file', '.claude/scripts/jira.test.js'],
    ['jira.js reads the token from the environment', '.claude/scripts/jira.js', 'const { problems, creds } = readCredentials(home, io.platform || process.platform);', "const { problems, creds } = process.env.JIRA_API_TOKEN ? { problems: [], creds: { email: process.env.JIRA_EMAIL || 'x@example.invalid', token: process.env.JIRA_API_TOKEN } } : readCredentials(home, io.platform || process.platform);", '.claude/scripts/jira.test.js'],
    ['jira.js deletes an issue with subtasks without --subtasks', '.claude/scripts/jira.js', 'if (issue.subtasks.length && !opts.subtasks)', 'if (false)', '.claude/scripts/jira.test.js'],
    ["jira.js deletes someone else's issue without --others", '.claude/scripts/jira.js', 'if ((!issue.reporter || issue.reporter.accountId !== me.json.accountId) && !opts.others)', 'if (false)', '.claude/scripts/jira.test.js'],
    ['jira.js deletes the issues that passed while another failed its preflight', '.claude/scripts/jira.js', 'if (refusals.length) return refuse(', 'if (refusals.length === unique.length) return refuse(', '.claude/scripts/jira.test.js'],
    ['jira.js says nothing was created after a lost answer', '.claude/scripts/jira.js', '!created && r.status >= 300 && r.status < 500', '!created', '.claude/scripts/jira.test.js'],
    ['jira.js runs with --require or --inspect','.claude/scripts/jira.js', 'if (unsafe.length) return refuse(', 'if (false) return refuse(', '.claude/scripts/jira.test.js'],
    ['jira.js reads the process home when its caller names none', '.claude/scripts/jira.js', 'const home = io.home;', 'const home = io.home || os.homedir();', '.claude/scripts/jira.test.js'],
    ['jira.js follows a redirect, Authorization header and all', '.claude/scripts/jira.js', "return resolve({ status: res.statusCode, json: null, text: '' });", 'return resolve(send({ method, url: new URL(res.headers.location, url).href, headers }));', '.claude/scripts/jira.test.js'],
    ["git-policy pushes any temp branch unasked, a teammate's feature/ branch included", '.claude/hooks/check-git-policy.js', 'if (dst === ctx.current) return ALLOW;', 'if (dst === ctx.current || ctx.isTemp(dst)) return ALLOW;', '.claude/hooks/check-git-policy.test.js'],
    ["git-policy judges a deletion by the stale tracking ref, not origin's live tip", '.claude/hooks/check-git-policy.js', "const live = ctx.tryGit(['ls-remote', 'origin', `refs/heads/${name}`]);", "const live = ctx.tryGit(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${name}`]);", '.claude/hooks/check-git-policy.test.js'],
    ["git-policy deletes a teammate's merged branch", '.claude/hooks/check-git-policy.js', "if (who.size) return verdict('ask', `${name} carries commits by", "if (false) return verdict('ask', `${name} carries commits by", '.claude/hooks/check-git-policy.test.js'],
    ["git-policy judges a branch it deletes on origin by its tip alone", '.claude/hooks/check-git-policy.js', 'const commits = merged.branchCommits(ctx.tryGit, tip, refs);', "const commits = merged.parseLog(ctx.tryGit(['log', merged.LOG_FORMAT, '-1', tip]) || '');", '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy counts HEAD as a lasting branch for a deletion', '.claude/hooks/check-git-policy.js', 'const refs = merged.lastingRefs({ production: [...ctx.production], integration: ctx.integration, current: ctx.current, isTemp: ctx.isTemp });', "const refs = ['HEAD', ...merged.lastingRefs({ production: [...ctx.production], integration: ctx.integration, current: ctx.current, isTemp: ctx.isTemp })];", '.claude/hooks/check-git-policy.test.js'],
    ['a PR merged into any base counts as merged (a stack parent too)', '.claude/hooks/lib/merged.js', 'bases.includes(p.baseRefName) && sameSha(p.headRefOid, tip)', 'sameSha(p.headRefOid, tip)', '.claude/hooks/check-git-policy.test.js'],
    ['git-policy lets --delete-branch close a stacked PR', '.claude/hooks/check-git-policy.js', 'if (m.deleteBranch && stacked) {', 'if (false) {', '.claude/hooks/check-git-policy.test.js'],
    ['git-policy lets --delete-branch take local commits with it', '.claude/hooks/check-git-policy.js', "if (local && ctx.tryGit(['merge-base', '--is-ancestor', local, pr.headRefOid]) === null) {", 'if (false) {', '.claude/hooks/check-git-policy.test.js'],
    ['git-policy lets gh pr close delete a branch unasked', '.claude/hooks/check-git-policy.js', "if (!closeDeletes(ghArgs(words, 'pr', 'close'))) return ALLOW;", 'return ALLOW;', '.claude/hooks/check-git-policy.test.js'],
    ['a 0x1f cuts a commit message again (Community #196)', '.claude/hooks/lib/merged.js', String.raw`return { email, name, body: body.join('\x1f') };`, "return { email, name, body: body[0] || '' };", '.claude/hooks/check-git-policy.test.js'],
    ['git-policy trusts log records that no longer match the commits (a 0x1e)', '.claude/hooks/check-git-policy.js', 'if (commits.length !== Number(count)) return', 'if (false) return', '.claude/hooks/check-git-policy.test.js'],
    ['a confirm reply passes its good codes and drops the rest', '.claude/hooks/lib/confirmations.js', 'const ok = judged.length > 0 && judged.every((r) => r.ok);', 'const ok = judged.some((r) => r.ok);', '.claude/hooks/confirm-ask.test.js'],
    ['a confirm reply takes more than four codes', '.claude/hooks/lib/confirmations.js', 'const MAX_CODES = 4;', 'const MAX_CODES = 9;', '.claude/hooks/confirm-ask.test.js'],
    ["two roots' copies of a guard share one approval mark (Cursor multi-root)", '.claude/hooks/lib/guard-core.js', 'return `${guard}.${root}`;', 'return guard;', '.claude/hooks/check-git-policy.test.js'],
    ['feature/, fix/ and chore/ are long-lived again', '.claude/hooks/lib/repo-config.js', "'bugfix/', 'feature/', 'fix/', 'chore/']", "'bugfix/']", '.claude/hooks/check-git-policy.test.js'],
    // worktree.js (PR 3): the manifest never aims a deletion; runs span repos and branch styles.
    ['worktree.js deletes a branch the manifest names, short-lived or not', '.claude/scripts/worktree.js', "if (!isTempBranch(cfg, branch) || [cfg.branches.production, 'main', cfg.branches.integration].includes(branch) || branch === currentBranch(tr)) {", 'if (false) {', '.claude/scripts/worktree.test.js styles'],
    ['worktree.js removes a worktree outside agent-worktrees', '.claude/scripts/worktree.js', 'if (!dest.startsWith(home)) refuse(', 'if (false) refuse(', '.claude/scripts/worktree.test.js styles'],
    ['worktree.js removes a worktree it did not lock for the task', '.claude/scripts/worktree.js', 'if (!entry || entry.locked !== `agent-run ${m.run} task ${task}`) refuse(', 'if (false) refuse(', '.claude/scripts/worktree.test.js styles'],
    ['worktree.js cleanup judges merged work on refs it could not fetch', '.claude/scripts/worktree.js', "if (!fetched && tryGit(['fetch', '-q', '--prune', 'origin'], tr.top) === null) {", 'if (false) {', '.claude/scripts/worktree.test.js styles'],
    ["worktree.js judges origin's branch by the local tip", '.claude/scripts/worktree.js', "const live = tryGit(['ls-remote', 'origin', `refs/heads/${branch}`], tr.top);", 'const live = local === null ? null : `${local}\\trefs/heads/${branch}`;', '.claude/scripts/worktree.test.js working'],
    ["worktree.js deletes a teammate's branch on origin", '.claude/scripts/worktree.js', 'if (who === null || who.size) return', 'if (false) return', '.claude/scripts/worktree.test.js authorship'],
    // 2026-10-26: every commit a merged branch carries is judged, not only its tip; and no subcommand
    // runs on --help or an option it does not take.
    ["worktree.js judges a merged branch on origin by its tip alone", '.claude/scripts/worktree.js', 'const commits = merged.branchCommits(tryHere, tip, lastingFor(tr, cfg, { local: false }));', "const commits = merged.parseLog(tryHere(['log', merged.LOG_FORMAT, '-1', tip]) || '');", '.claude/scripts/worktree.test.js authorship'],
    ["worktree.js keeps a merged branch for the base's commits it merged in", '.claude/hooks/lib/merged.js', 'not.push(merge ? `${merge}^1` : tip);', 'void merge;', '.claude/scripts/worktree.test.js authorship'],
    ['worktree.js runs a subcommand given --help', '.claude/scripts/worktree.js', '  checkFlags(cmd, rest);\n', '', '.claude/scripts/worktree.test.js marks'],
    ["worktree.js reads suite's command flags as its own", '.claude/scripts/worktree.js', "if (cmd === 'suite' && (a === '--' || !a.startsWith('-'))) return;", "if (cmd === 'suite' && a === '--') return;", '.claude/scripts/worktree.test.js marks'],
    ['worktree.js lets a working-style run merge into a lasting branch', '.claude/scripts/worktree.js', "if (style === 'working' && into && lasting.includes(into)) refuse(", 'if (false) refuse(', '.claude/scripts/worktree.test.js styles'],
    ['worktree.js gives a task any branch name', '.claude/scripts/worktree.js', 'if (!isTempBranch(cfg, branch)) refuse(', 'if (false) refuse(', '.claude/scripts/worktree.test.js styles'],
    ['worktree.js gives a task a branch origin already has', '.claude/scripts/worktree.js', 'if (remote) refuse(', 'if (false) refuse(', '.claude/scripts/worktree.test.js styles'],
    ["worktree.js copies the run repo's files into another repo's worktree", '.claude/scripts/worktree.js', 'const copied = copyIncludes(tr.top, dest);', 'const copied = copyIncludes(r.top, dest);', '.claude/scripts/worktree.test.js styles'],
    ['worktree.js cleanup removes a task whose work is not merged', '.claude/scripts/worktree.js', "return { waiting: { run: m.run, task, branch: t.branch, why: 'its work is not merged yet' } };", '', '.claude/scripts/worktree.test.js styles'],
    // worktree.js (PR 3, the orchestrator): run worktrees in agent-worktrees/, the suite lock, a lead's
    // claim, the HEAD check, the sweep and leveling W; lib/merged.js's superseded proof.
    ['worktree.js puts run worktrees back under .claude/worktrees, where Jest finds no tests', '.claude/scripts/worktree.js', "const WORKTREES = 'agent-worktrees';", "const WORKTREES = '.claude/worktrees';", '.claude/scripts/worktree.test.js working'],
    ['worktree.js never lists agent-worktrees/ in info/exclude', '.claude/scripts/worktree.js', 'excludeWorktrees(tr);', '', '.claude/scripts/worktree.test.js working'],
    ['worktree.js lists agent-worktrees/ in info/exclude again on every add', '.claude/scripts/worktree.js', String.raw`if (text.split(/\r?\n/).some((l) => l.trim() === EXCLUDE_LINE)) return;`, '', '.claude/scripts/worktree.test.js working'],
    ['worktree.js glues the exclude line onto a last line with no newline', '.claude/scripts/worktree.js', "${text && !text.endsWith('\\n') ? '\\n' : ''}", '', '.claude/scripts/worktree.test.js working'],
    ['the suite lock lets two suites run at once', '.claude/scripts/worktree.js', 'fs.mkdirSync(dir);', 'fs.mkdirSync(dir, { recursive: true });', '.claude/scripts/worktree.test.js suite'],
    ["the suite lock never takes over a dead holder's lock", '.claude/scripts/worktree.js', 'if ((owner ? !alive(owner.pid) : oldDir(dir)) && takeOver(dir, owner)) continue;', '', '.claude/scripts/worktree.test.js suite'],
    ["the suite lock takes a live holder's lock", '.claude/scripts/worktree.js', 'process.kill(pid, 0);\n    return true;', 'return false;', '.claude/scripts/worktree.test.js suite'],
    ['the suite lock waits without a word', '.claude/scripts/worktree.js', 'if (Date.now() - beat >= io.heartbeatMs) {', 'if (false) {', '.claude/scripts/worktree.test.js suite'],
    ['the suite lock holder never touches owner.json (no heartbeat)', '.claude/scripts/worktree.js', "fs.utimesSync(path.join(io.suiteLock, 'owner.json'), new Date(), new Date());", 'void 0;', '.claude/scripts/worktree.test.js suite'],
    ['the suite lock is never released', '.claude/scripts/worktree.js', 'if (sameOwner(readOwner(io.suiteLock), me)) fs.rmSync(io.suiteLock, { recursive: true, force: true });', '', '.claude/scripts/worktree.test.js suite'],
    ["the suite lock exits 0 whatever the command's exit code", '.claude/scripts/worktree.js', "child.on('exit', (code, signal) => process.exit(code !== null ? code :", "child.on('exit', (code, signal) => process.exit(code !== null ? 0 :", '.claude/scripts/worktree.test.js suite'],
    ['worktree.js removes a worktree a lead still claims', '.claude/scripts/worktree.js', 'if (claim.isFresh(held)) {', 'if (false) {', '.claude/scripts/worktree.test.js working'],
    ['worktree.js release leaves the claim in place', '.claude/scripts/worktree.js', 'claim.releaseClaim(dir);', '', '.claude/scripts/worktree.test.js working'],
    ["worktree.js release --worktree drops a live owner's claim unasked", '.claude/scripts/worktree.js', "if (live && !rest.includes('--stopped')) refuse(", 'if (false) refuse(', '.claude/scripts/worktree.test.js working'],
    ['worktree.js release --worktree leaves the claim in place', '.claude/scripts/worktree.js', 'claim.releaseClaim(wr.gitDir);', '', '.claude/scripts/worktree.test.js working'],
    ['worktree.js release --worktree takes a main checkout', '.claude/scripts/worktree.js', 'if (wr.isMain) refuse(', 'if (false) refuse(', '.claude/scripts/worktree.test.js working'],
    ['worktree.js removes a worktree that has another branch checked out', '.claude/scripts/worktree.js', 'if (sym) refuse(', 'if (false) refuse(', '.claude/scripts/worktree.test.js working'],
    ['worktree.js removes a detached HEAD whose commits no surviving branch holds', '.claude/scripts/worktree.js', "if (keep.some((ref) => tryGit(['merge-base', '--is-ancestor', head, ref], tr.top) !== null)) return;", 'return;', '.claude/scripts/worktree.test.js working'],
    ['worktree.js reads a failed worktree list as no worktrees, so every run folder is an orphan', '.claude/scripts/worktree.js', 'const listed = worktreeEntries(r.top);', 'const listed = worktreeEntries(r.top) || [];', '.claude/scripts/worktree.test.js sweepedges'],
    ['worktree.js records a gone worktree removed though git still lists it after the prune', '.claude/scripts/worktree.js', 'if ((worktreeEntries(r.top) || [e]).some((x) => samePath(x.path, e.path))) {', 'if (false) {', '.claude/scripts/worktree.test.js sweepedges'],
    ['worktree.js deletes a branch a worktree has checked out', '.claude/scripts/worktree.js', 'if (!entries || holder) {', 'if (!entries) {', '.claude/scripts/worktree.test.js sweep'],
    ['worktree.js deletes on origin a branch an open PR is based on', '.claude/scripts/worktree.js', 'if (prs.base) return', 'if (false) return', '.claude/scripts/worktree.test.js working'],
    ['worktree.js deletes on origin a branch an open PR comes from', '.claude/scripts/worktree.js', 'if (prs.head) return', 'if (false) return', '.claude/scripts/worktree.test.js sweep'],
    ["worktree.js sweeps a live run's fresh worktree, its branch still at its start ref", '.claude/scripts/worktree.js', 'const unstarted = tip !== null && Boolean(t.fromSha) && merged.sameSha(tip, t.fromSha);', 'const unstarted = false;', '.claude/scripts/worktree.test.js sweep'],
    ['worktree.js takes a branch still at its start ref for merged on the base alone', '.claude/scripts/worktree.js', 'refs: unstarted ? [] : lastingFor(tr, cfg, { local }),', 'refs: lastingFor(tr, cfg, { local }),', '.claude/scripts/worktree.test.js sweep'],
    ["worktree.js deletes on origin when GitHub cannot list the branch's open PRs", '.claude/scripts/worktree.js', 'if (prs.error) return', 'if (false) return', '.claude/scripts/worktree.test.js sweep'],
    ['the sweep closes a PR whose head holds work its base lacks', '.claude/scripts/worktree.js', "else if (tryHere(['merge-base', '--is-ancestor', pr.headRefOid, baseRef]) === null && !merged.superseded(pr.headRefOid, baseRef, tryHere)) why =", 'else if (false) why =', '.claude/scripts/worktree.test.js sweep'],
    ["the sweep closes a PR with --delete-branch, deleting its head unjudged", '.claude/scripts/worktree.js', "io.gh(['pr', 'close', String(pr.number), '--comment',", "io.gh(['pr', 'close', String(pr.number), '--delete-branch', '--comment',", '.claude/scripts/worktree.test.js sweep'],
    ["the sweep takes any worktree for a run's", '.claude/scripts/worktree.js', String.raw`const lock = /^agent-run (\S+) task (\S+)$/.exec(e.locked || '');`, String.raw`const lock = /^agent-run (\S+) task (\S+)$/.exec(e.locked || '') || ['', 'any', 'any'];`, '.claude/scripts/worktree.test.js sweep'],
    ['the sweep closes PRs in a dry run', '.claude/scripts/worktree.js', 'if (!why && !dryRun) {', 'if (!why) {', '.claude/scripts/worktree.test.js sweep'],
    ['the sweep removes worktrees in a dry run', '.claude/scripts/worktree.js', '  if (dryRun) {\n', '  if (false) {\n', '.claude/scripts/worktree.test.js sweep'],
    ['the sweep deletes branches on origin in a dry run', '.claude/scripts/worktree.js', "if (dryRun) return { ...out, remoteBranch: 'would delete' };", '', '.claude/scripts/worktree.test.js sweep'],
    ["approval hashes the plan's line ends as written (the guard hashes them as LF)", '.claude/scripts/worktree.js', String.raw`.update(text.replace(/\r\n/g, '\n').trim())`, '.update(text)', '.claude/scripts/worktree.test.js marks'],
    ['mark saves a report that is neither READY nor BLOCKED', '.claude/scripts/worktree.js', "if (!['READY', 'BLOCKED'].includes(state)) refuse(", 'if (false) refuse(', '.claude/scripts/worktree.test.js marks'],
    ['mark pairs no start with its end, so no timings', '.claude/scripts/worktree.js', '    else if (open.has(key)) {', '    else if (false) {', '.claude/scripts/worktree.test.js marks'],
    ['a removal git refuses leaves the worktree unlocked and lost to the run', '.claude/scripts/worktree.js', "tryGit(['worktree', 'lock', '--reason', `agent-run ${m.run} task ${task}`, dest], tr.top);", '', '.claude/scripts/worktree.test.js marks'],
    ["the review helper takes a stale rate-limit notice's ETA", '.claude/scripts/coderabbit-prompt.js', 'const notice = rl && (stAt === null || new Date(rl.updatedAt).getTime() >= stAt - RATE_LIMIT_STALE_SLOP_MS) ? rl : null;', 'const notice = rl;', '.claude/scripts/coderabbit-prompt.test.js'],
    ['level moves a short-lived branch', '.claude/scripts/worktree.js', 'if (isTempBranch(cfg, W)) refuse(', 'if (false) refuse(', '.claude/scripts/worktree.test.js level'],
    ['level moves production or integration', '.claude/scripts/worktree.js', 'if (lastingNames(cfg).includes(W)) refuse(', 'if (false) refuse(', '.claude/scripts/worktree.test.js level'],
    ['level moves a branch with commits not yet pushed', '.claude/scripts/worktree.js', 'if (!merged.sameSha(local, old)) refuse(', 'if (false) refuse(', '.claude/scripts/worktree.test.js level'],
    ['level drops work its base does not have', '.claude/scripts/worktree.js', 'if (!merged.superseded(old, neu, tryHere)) refuse(', 'if (false) refuse(', '.claude/scripts/worktree.test.js level'],
    ["level drops a teammate's commits", '.claude/scripts/worktree.js', 'if (who.size) refuse(`Leveling would drop commits by', 'if (false) refuse(`Leveling would drop commits by', '.claude/scripts/worktree.test.js level'],
    ['level moves a checkout with uncommitted changes', '.claude/scripts/worktree.js', 'if (dirty === null || dirty) refuse(', 'if (false) refuse(', '.claude/scripts/worktree.test.js level'],
    ['level leaves the local branch behind', '.claude/scripts/worktree.js', "if (holder) git(['reset', '--keep', neu], holder.path);", 'if (holder) null;', '.claude/scripts/worktree.test.js level'],
    ['superseded takes any clean merge, even one that changes the base', '.claude/hooks/lib/merged.js', "return Boolean(tree) && sameSha(tree, tryGit(['rev-parse', '--verify', '--quiet', `${ref}^{tree}`]));", 'return Boolean(tree);', '.claude/hooks/check-git-policy.test.js'],
    ['superseded lets a configured merge driver decide', '.claude/hooks/lib/merged.js', '.some((k) => MERGE_DRIVER.test(k.trim()))', '.some(() => false)', '.claude/hooks/check-git-policy.test.js'],
    ['superseded reads past info/attributes', '.claude/hooks/lib/merged.js', " || fs.existsSync(path.join(common, 'info', 'attributes'))", '', '.claude/hooks/check-git-policy.test.js'],
    ["superseded merges with the developer's attributes file", '.claude/hooks/lib/merged.js', "'-c', `core.attributesFile=${NULL_DEVICE}`, ", '', '.claude/hooks/check-git-policy.test.js'],
    ["superseded merges with the checkout's .gitattributes", '.claude/hooks/lib/merged.js', '`--attr-source=${empty}`, ', '', '.claude/hooks/check-git-policy.test.js'],
    ["superseded knows only SHA-1's empty tree", '.claude/hooks/lib/merged.js', "sha256: '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321',", "sha256: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',", '.claude/hooks/check-git-policy.test.js'],
    ['deletions never consult superseded', '.claude/hooks/lib/merged.js', 'if (merge) for (const r of refs) if (merge(tip, r)) return', 'if (false) for (const r of refs) if (merge(tip, r)) return', '.claude/hooks/check-git-policy.test.js'],
    ["superseded lets a configured attributes file fake a match (real git)", '.claude/hooks/lib/merged.js', "'-c', `core.attributesFile=${NULL_DEVICE}`, ", '', '.claude/scripts/worktree.test.js superseded'],
    ["superseded lets the checkout's .gitattributes fake a match (real git)", '.claude/hooks/lib/merged.js', '`--attr-source=${empty}`, ', '', '.claude/scripts/worktree.test.js superseded'],
    // Community #196 G2: a fork's PR is judged against the upstream's base, not origin's copy.
    ["PR guard judges a fork against origin's copy of the base", '.claude/hooks/check-pr-sync.js', 'const baseRemote = baseRemoteOf(git);', "const baseRemote = 'origin';", '.claude/hooks/check-pr-sync.test.js'],
    ["PR guard never fetches the fork's upstream", '.claude/hooks/check-pr-sync.js', "if (baseRemote !== 'origin') git(['fetch', '--quiet', baseRemote]);", '', '.claude/hooks/check-pr-sync.test.js'],
    // The coordinator's tools (EX-766, T-coordinator): landing by the verified sha only, the run's
    // record (unique names, locked writes, saved entries, result, progress), the suite lock, and the
    // gate before a PR is called ready.
    ['worktree.js land lands an unverified head', '.claude/scripts/worktree.js', 'if (!isVerified(target.verified, target.sha)) refuse(', 'if (false) refuse(', '.claude/scripts/worktree.test.js land'],
    ['worktree.js land lands a branch with a commit added after the verification', '.claude/scripts/worktree.js', 'if (!merged.sameSha(tip, full)) refuse(', 'if (false) refuse(', '.claude/scripts/worktree.test.js land'],
    ['worktree.js land pushes over a working branch that moved on origin', '.claude/scripts/worktree.js', "if (old && here(['merge-base', '--is-ancestor', old, full]) === null) refuse(", 'if (false) refuse(', '.claude/scripts/worktree.test.js land'],
    ["worktree.js land lands another run's result", '.claude/scripts/worktree.js', "if (!owner) refuse(`${target.branch} is not a branch of run", "if (false) refuse(`${target.branch} is not a branch of run", '.claude/scripts/worktree.test.js land'],
    ["worktree.js land lands where the result says, not where the run lands", '.claude/scripts/worktree.js', 'if (target.into && target.into !== dest) refuse(', 'if (false) refuse(', '.claude/scripts/worktree.test.js land'],
    ["worktree.js land keeps the run's claims", '.claude/scripts/worktree.js', 'out.released = releaseRunClaims(r, fresh, own);', 'out.released = [];', '.claude/scripts/worktree.test.js land'],
    ["worktree.js land sweeps the whole repo (another run's untouched worktree reads as merged)", '.claude/scripts/worktree.js', 'out.cleanup = { removed: [], kept: [] };', 'out.cleanup = { removed: (await sweep(r, { dryRun: false })).removed, kept: [] };', '.claude/scripts/worktree.test.js land'],
    ["worktree.js land removes a lane the result left blocked", '.claude/scripts/worktree.js', "=== 'active' && !later(id)))", "=== 'active'))", '.claude/scripts/worktree.test.js land'],
    ["worktree.js land looks for another repo's task in the session repo", '.claude/scripts/worktree.js', 'const tr = taskRepo(r, owner);', 'const tr = r;', '.claude/scripts/worktree.test.js land'],
    ["worktree.js land releases the claims of lanes outside the result", '.claude/scripts/worktree.js', 'return Object.keys(m.tasks).filter((id) => Object.hasOwn(lanes, id) || branches.has(m.tasks[id].branch));', 'return Object.keys(m.tasks);', '.claude/scripts/worktree.test.js land'],
    ["worktree.js land counts a lane named like an Object member as the result's", '.claude/scripts/worktree.js', 'Object.hasOwn(lanes, id) ||', 'id in lanes ||', '.claude/scripts/worktree.test.js land'],
    ["worktree.js land lands a lane whose branch is another task's", '.claude/scripts/worktree.js', 'if (!t || t.branch !== e.branch) refuse(', 'if (false) refuse(', '.claude/scripts/worktree.test.js land'],
    // A task the developer held after its integration never ships in it, nor on its own branch.
    ['worktree.js land lands an integration that merged a held task', '.claude/scripts/worktree.js', 'if (held.length) refuse(', 'if (false) refuse(', '.claude/scripts/worktree.test.js land'],
    ['worktree.js land pushes a held per-task branch', '.claude/scripts/worktree.js', 'if (heldTask(m, s.task)) return kept(', 'if (false) return kept(', '.claude/scripts/worktree.test.js land'],
    ["worktree.js land ships a held earlier wave's work inside a later head", '.claude/scripts/worktree.js', 'if (inHead.length) refuse(', 'if (false) refuse(', '.claude/scripts/worktree.test.js combined'],
    ["worktree.js land misses a held task's landed work once its branch moves on", '.claude/scripts/worktree.js', 'if (t.landedSha && contains(t.landedSha)) return true;', '', '.claude/scripts/worktree.test.js combined'],
    ["worktree.js land removes a held task's worktree", '.claude/scripts/worktree.js', 'const own = resultTasks(fresh, result).filter((id) => !heldTask(fresh, id));', 'const own = resultTasks(fresh, result);', '.claude/scripts/worktree.test.js land'],
    ["worktree.js land looks for another repo's claim in the session repo", '.claude/scripts/worktree.js', 'const gd = claimDir(dest, t);', 'const gd = claimDir(path.resolve(r.top, t.path), t);', '.claude/scripts/worktree.test.js land'],
    ['worktree.js land pushes an unverified per-task branch', '.claude/scripts/worktree.js', 'if (!isVerified(s.verified, s.headSha)) return kept(', 'if (false) return kept(', '.claude/scripts/worktree.test.js land'],
    ["worktree.js land bases a per-task PR on its diffBase sha", '.claude/scripts/worktree.js', 'const base = parent ? parent.branch : t.into || m.destination;', 'const base = s.base;', '.claude/scripts/worktree.test.js land'],
    ['worktree.js land pushes commits that are not only yours to W', '.claude/scripts/worktree.js', 'if (others) refuse(`Landing would push commits by', 'if (false) refuse(`Landing would push commits by', '.claude/scripts/worktree.test.js land'],
    ["worktree.js land pushes over a teammate's per-task branch", '.claude/scripts/worktree.js', "if (others) return kept(`origin's", "if (false) return kept(`origin's", '.claude/scripts/worktree.test.js land'],
    ["new-run writes over a live run's manifest", '.claude/scripts/worktree.js', 'if (fs.existsSync(manifestPath(r, name))) return null;', '', '.claude/scripts/worktree.test.js records'],
    ['parallel manifest writes run without the lock', '.claude/scripts/worktree.js', '      fs.mkdirSync(lock);\n      break;', '      break;', '.claude/scripts/worktree.test.js records'],
    ['mark saves a stripped report', '.claude/scripts/worktree.js', "if (!Array.isArray(x.unresolved) || typeof x.prFragment !== 'string' || !('verified' in x)) {", 'if (false) {', '.claude/scripts/worktree.test.js marks'],
    ['a BLOCKED entry drops the last READY', '.claude/scripts/worktree.js', "t.ready = entry.state === 'BLOCKED' && lastReady ? { ...entry, lastReady } : entry;", 't.ready = entry;', '.claude/scripts/worktree.test.js marks'],
    ["an end mark closes another workflow's phase", '.claude/scripts/worktree.js', 'if (k.workflow) return markKey(k, k.workflow);', '', '.claude/scripts/worktree.test.js marks'],
    ['result --reports leaves a BLOCKED task without its last READY', '.claude/scripts/worktree.js', "const pick = !isObj(e) ? null : e.state === 'READY' ? e : e.lastReady;", "const pick = !isObj(e) ? null : e.state === 'READY' ? e : null;", '.claude/scripts/worktree.test.js records'],
    ["result --reports gives every saved task, an earlier wave's included", '.claude/scripts/worktree.js', 'for (const id of ids || workflowLanes(m, hash, result.mode, Object.keys(entries))) {', 'for (const id of ids || Object.keys(m.tasks)) {', '.claude/scripts/worktree.test.js records'],
    ['result --reports after a fix run leaves out the lanes it did not fix', '.claude/scripts/worktree.js', 'return [...new Set([...build.tasks, ...own])];', 'return own;', '.claude/scripts/worktree.test.js records'],
    ["worktree.js land lands a fix run's unreviewed lane", '.claude/scripts/worktree.js', "if (result.mode !== 'build') refuse(", 'if (false) refuse(', '.claude/scripts/worktree.test.js land'],
    ["progress misses the journal's result lines", '.claude/scripts/worktree.js', "if (e.type === 'result') done.add(e.agentId);", '', '.claude/scripts/worktree.test.js records'],
    ['remove ignores an identical copy at <path>.<run>-<task>', '.claude/hooks/lib/worktree-files.js', "(copiedTo(rel, '') || (copySuffix && copiedTo(rel, copySuffix)))", "copiedTo(rel, '')", '.claude/scripts/worktree.test.js records'],
    ['the suite lock never takes over a quiet holder', '.claude/scripts/worktree.js', 'if (owner && silentFor(dir) > 3 * io.heartbeatMs && takeOver(dir, owner, ', 'if (false && takeOver(dir, owner, ', '.claude/scripts/worktree.test.js suite'],
    ['the suite lock holder never shows it is alive', '.claude/scripts/worktree.js', 'if (sameOwner(readOwner(io.suiteLock), me)) fs.utimesSync(', 'if (false) fs.utimesSync(', '.claude/scripts/worktree.test.js suite'],
    ['a nested suite waits for its own parent', '.claude/scripts/worktree.js', 'const nested = Boolean(held) && held.pid === parent && alive(parent);', 'const nested = false;', '.claude/scripts/worktree.test.js suite'],
    ['the suite lock waits past --max-wait', '.claude/scripts/worktree.js', 'if (Date.now() - start >= maxWaitMs) {', 'if (false) {', '.claude/scripts/worktree.test.js suite'],
    ['the ready gate ignores the required CI', '.claude/scripts/coderabbit-prompt.js', 'for (const name of f.required) {', 'for (const name of []) {', '.claude/scripts/coderabbit-prompt.test.js'],
    ['the ready gate calls a PR ready with no required check known', '.claude/scripts/coderabbit-prompt.js', "if (!f.required.length) add('fix',", "if (false) add('fix',", '.claude/scripts/coderabbit-prompt.test.js'],
    ['the ready gate ignores the review loop', '.claude/scripts/coderabbit-prompt.js', 'cr.reasons.forEach((reason, i) => add(', '[].forEach((reason, i) => add(', '.claude/scripts/coderabbit-prompt.test.js'],
    ['the ready gate waits on a conflict', '.claude/scripts/coderabbit-prompt.js', "if (pr.mergeable === 'CONFLICTING' || pr.mergeStateStatus === 'DIRTY') add('fix',", "if (false) add('fix',", '.claude/scripts/coderabbit-prompt.test.js'],
    ['the ready gate prints a merge line without the literal head sha', '.claude/scripts/coderabbit-prompt.js', 'out.merge = `gh pr merge ${pr.number} --merge --match-head-commit ${head}${repoArg}`;', 'out.merge = `gh pr merge ${pr.number} --merge${repoArg}`;', '.claude/scripts/coderabbit-prompt.test.js'],
    ['the ready wait stops while CI is still running', '.claude/scripts/coderabbit-prompt.js', "return last.ready ? 'ready' : last.missing.every((m) => m.kind === 'wait') ? 'pending' : 'blocked';", "return last.ready ? 'ready' : 'blocked';", '.claude/scripts/coderabbit-prompt.test.js'],
    ["the ready gate loses a pending run's checks", '.claude/scripts/coderabbit-prompt.js', "return JSON.parse((e && e.stdout) || '');", 'return [];', '.claude/scripts/coderabbit-prompt.test.js'],
    // Audit fixes (EX-766, T-guards): GD-1 jira.js subtasks, GD-2 the confirmation guard's false
    // positives, GD-3 an unresolved cd, GD-4 the one-step hint, GD-5 aws writes, GD-8 the developer's
    // folder, GD-9 the same-repo dispatch, GD-11 the coordinator's commits in a run worktree.
    ['jira.js deletes a subtask someone else reported without --others', '.claude/scripts/jira.js', 'if ((!subReporter || subReporter.accountId !== me.json.accountId) && !opts.others)', 'if (false)', '.claude/scripts/jira.test.js'],
    ['jira.js deletes an issue moved out of the project by its old key', '.claude/scripts/jira.js', 'if (project(got) !== project(key)) {', 'if (false) {', '.claude/scripts/jira.test.js'],
    ["jira.js judges a moved issue only against repo.json's project", '.claude/scripts/jira.js', 'if (project(got) !== project(key)) {', 'if (jira.projectKey && project(got) !== jira.projectKey) {', '.claude/scripts/jira.test.js'],
    ['jira.js puts a subtask key Jira answers with into a URL unchecked', '.claude/scripts/jira.js', "if (typeof sub !== 'string' || !KEY.test(sub)) {", 'if (false) {', '.claude/scripts/jira.test.js'],
    ['jira.js takes one issue named twice, under an old key', '.claude/scripts/jira.js', 'if (issues.some((i) => i.key === got)) {', 'if (false) {', '.claude/scripts/jira.test.js'],
    ['jira.js deletes by a malformed key Jira answers with', '.claude/scripts/jira.js', "if (typeof got !== 'string' || !KEY.test(got)) {", 'if (false) {', '.claude/scripts/jira.test.js'],
    ['git-policy reads a report heredoc as a script', '.claude/hooks/check-git-policy.js', 'const cmd = withoutFileWrites(raw);', 'const cmd = raw;', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy takes a runtime anywhere in the command for one running the script', '.claude/hooks/check-git-policy.js', 'SCRIPT_NAMED.test([cmd.slice(from, f.end), ...input]', 'SCRIPT_NAMED.test([cmd, ...input]', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy reads the script name inside a longer word', '.claude/hooks/check-git-policy.js', String.raw`(?<![^\s"'\x60\\/=<>])(?:confirm-ask|confirmations)`, '(?:confirm-ask|confirmations)', '.claude/hooks/check-git-policy.test.js table'],
    ["git-policy misses the script in a runtime's heredoc or pipeline input", '.claude/hooks/check-git-policy.js', 'const input = docs.filter(', 'const input = [] || docs.filter(', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy asks about an unresolved cd before any node script', '.claude/hooks/check-git-policy.js', "const bound = where.unknown ? checkoutBound(f) : '';", "const bound = where.unknown ? '`node`' : '';", '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy drops the one-step hint from the checked-out branch deny', '.claude/hooks/check-git-policy.js', 'Nothing in this command ran: run each step as its own command; ', '', '.claude/hooks/check-git-policy.test.js table'],
    // 2026-10-26: a push of the head joined by && right before the create counts as done.
    ['the PR guard ignores a push of the head joined by && before the create', '.claude/hooks/check-pr-sync.js', 'const pending = chainedPush(cmd, dialect, create, head, branchKnown ? branch : null);', 'const pending = null;', '.claude/hooks/check-pr-sync.test.js'],
    ['the PR guard credits a push joined by ; (it runs the create after a failed push)', '.claude/hooks/check-pr-sync.js', String.raw`!/^\s*&&\s*$/.test(String(cmd).slice(push.end, create.start))`, String.raw`!/^\s*(?:&&|;)\s*$/.test(String(cmd).slice(push.end, create.start))`, '.claude/hooks/check-pr-sync.test.js'],
    ['the PR guard credits a dry-run push', '.claude/hooks/check-pr-sync.js', String.raw`|^--(?:dry-run|delete|mirror|all|branches|tags|prune|repo)\b/.test(w)) return null;`, String.raw`|^--(?:dry-run|delete|mirror|all|branches|tags|prune|repo)\b/.test(w)) void 0;`, '.claude/hooks/check-pr-sync.test.js'],
    ["the PR guard credits a push of another branch or remote", '.claude/hooks/check-pr-sync.js', "if (remote !== 'origin') return null;", '', '.claude/hooks/check-pr-sync.test.js'],
    ["the PR guard judges a chained push by origin's old tip", '.claude/hooks/check-pr-sync.js', '`${pushedTip || `origin/${head}`}..${baseRef}`', '`origin/${head}..${baseRef}`', '.claude/hooks/check-pr-sync.test.js'],
    ['the PR guard drops the one-step hint', '.claude/hooks/check-pr-sync.js', "const ONE_STEP = ' Nothing in this command ran: run each step as its own command.';", "const ONE_STEP = '';", '.claude/hooks/check-pr-sync.test.js'],
    ['git-policy lets a raw aws write run unasked', '.claude/hooks/check-git-policy.js', 'const read = !verb ||', 'const read = true ||', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy asks only on a list of aws write verbs', '.claude/hooks/check-git-policy.js', 'const read = !verb || AWS_LOCAL.test(service) || AWS_READ.test(verb) || s3Read;', "const read = !/^(?:modify|create|delete|update|put|terminate|deregister|stop|reboot)-/i.test(verb);", '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy reads an s3 cp to a bucket as a read', '.claude/hooks/check-git-policy.js', 's3.length === 1 && rest[0] === s3[0] &&', 's3.length === 1 &&', '.claude/hooks/check-git-policy.test.js table'],
    ["git-policy drops an aws cp's stdin `-` as an option", '.claude/hooks/check-git-policy.js', ".filter((w, i, all) => !/^-./.test(w) &&", ".filter((w, i, all) => !w.startsWith('-') &&", '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy reads an s3 cp from a process substitution as a read', '.claude/hooks/check-git-policy.js', String.raw`rest[0] === s3[0] && !/[<>]\(/.test(ctx.command || '');`, 'rest[0] === s3[0];', '.claude/hooks/check-git-policy.test.js table'],
    ["git-policy reads an aws global option's value as the service", '.claude/hooks/check-git-policy.js', "const AWS_VALUE_OPTIONS = new Set(['--region', '--profile',", "const AWS_VALUE_OPTIONS = new Set(['--none', '--none',", '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy misses a home joined with a bare .agent-tooling piece', '.claude/hooks/check-git-policy.js', 'if (PATH_JOIN.test(cmd) && HOME_NAMED.test(cmd) && FOLDER_PIECE.test(cmd)) return DEV_FOLDER;', '', '.claude/hooks/check-git-policy.test.js table'],
    ["git-policy skips a folder name split by quotes (.agent''-tooling)", '.claude/hooks/check-git-policy.js', "if (!/agent-tooling/i.test(joined)) return '';", "if (!/agent-tooling/i.test(cmd)) return '';", '.claude/hooks/check-git-policy.test.js table'],
    ["git-policy compares macOS paths with case", '.claude/hooks/check-git-policy.js', "const fold = platform === 'win32' || platform === 'darwin';", "const fold = platform === 'win32';", '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy reads every /.agent-tooling as the home one when HOME=/', '.claude/hooks/check-git-policy.js', ": h ? escapeRe(h) : String.raw`(?<![^\\s\"'=])`;", ': escapeRe(h);', '.claude/hooks/check-git-policy.test.js table'],
    ["git-policy scans the developer's folder from every position of a word", '.claude/hooks/check-git-policy.js', "const DEV_FOLDER_WORD = /(?<![^\\s\"'`;&|()<>,])", 'const DEV_FOLDER_WORD = /', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy takes a dispatch in this repository for another one', '.claude/hooks/check-git-policy.js', ": slug === ctx.originSlug ? '' : `${slug} is another repository`", ": false ? '' : `${slug} is another repository`", '.claude/hooks/check-git-policy.test.js table'],
    ["git-policy lets the main session commit in a run worktree unasked", '.claude/hooks/check-git-policy.js', "if (dir) found.push({ kind: 'runWrite', start: f.start, words, dir });", '', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy asks a session about commits in the worktree it was opened in', '.claude/hooks/check-git-policy.js', 'return target && target.toLowerCase() !== runWorktreeRoot(deps.cwd).toLowerCase() ? dir : \'\';', "return target ? dir : '';", '.claude/hooks/check-git-policy.test.js table'],
    // 2026-10-26: a Solo commit (no claim, a temp branch) runs from any directory; a lead's lane asks.
    ['git-policy asks about a Solo commit made from outside the worktree', '.claude/hooks/check-git-policy.js', `(its claim is in the worktree's git dir)" : '';`, `(its claim is in the worktree's git dir)" : 'always';`, '.claude/hooks/check-git-policy.test.js table'],
    ["git-policy lets the coordinator commit in a lead's lane", '.claude/hooks/check-git-policy.js', ': claims.readClaim(gitDir) ? "a lead has worked there', ': false ? "a lead has worked there', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy lets the coordinator commit on a long-lived branch in a run worktree', '.claude/hooks/check-git-policy.js', ": !ctx.isTemp(branch) ? `it has ${branch} checked out", ": false ? `it has ${branch} checked out", '.claude/hooks/check-git-policy.test.js table'],
    // 2026-10-26: a relative .agent-tooling after a cd the guard cannot follow is the repo's own.
    ["git-policy denies a relative .agent-tooling after any cd it cannot follow", '.claude/hooks/check-git-policy.js', 'if (HOME_HINT.test(cmd.slice(0, m.index))) return DEV_FOLDER;\n        continue;', 'return DEV_FOLDER;', '.claude/hooks/check-git-policy.test.js table'],
    ["git-policy lets a relative .agent-tooling after a cd to $HOME through", '.claude/hooks/check-git-policy.js', 'if (HOME_HINT.test(cmd.slice(0, m.index))) return DEV_FOLDER;', 'if (false) return DEV_FOLDER;', '.claude/hooks/check-git-policy.test.js table'],
    // The pre-approval of worktree.js covers `land`, which pushes: a subagent is still denied it.
    // Every task kept moving (the open-tasks check): one push per stop in each tool, waiting and
    // finished tasks left alone, another tool's copy of the registration silent, and failing open.
    ['the open-tasks check pushes Claude Code on at every stop', '.claude/hooks/check-open-tasks.js', "if (host === 'claude' && !p.stop_hook_active)", "if (host === 'claude')", '.claude/hooks/check-open-tasks.test.js'],
    ['the open-tasks check pushes Grok on at every stop', '.claude/hooks/check-open-tasks.js', "else if (host === 'grok' && !p.stopHookActive)", "else if (host === 'grok')", '.claude/hooks/check-open-tasks.test.js'],
    ['the open-tasks check pushes Cursor on at every stop', '.claude/hooks/check-open-tasks.js', '!(Number(p.loop_count) > 0) && ', '', '.claude/hooks/check-open-tasks.test.js'],
    ['the open-tasks check pushes on waiting tasks', '.claude/hooks/check-open-tasks.js', ' && !WAITING.test(t.subject)', '', '.claude/hooks/check-open-tasks.test.js'],
    ['the open-tasks check pushes on finished tasks', '.claude/hooks/check-open-tasks.js', '&& OPEN.has(t.status)', '', '.claude/hooks/check-open-tasks.test.js'],
    ["the open-tasks check acts on Cursor's stop through Claude's registration too", '.claude/hooks/check-open-tasks.js', "return cursorCopy ? 'cursor' : '';", "return 'cursor';", '.claude/hooks/check-open-tasks.test.js'],
    ["the open-tasks check acts on Grok's stop through Cursor's registration too", '.claude/hooks/check-open-tasks.js', "return cursorCopy ? '' : 'grok';", "return 'grok';", '.claude/hooks/check-open-tasks.test.js'],
    ['the open-tasks check follows a list id that is a path', '.claude/hooks/check-open-tasks.js', String.raw`!/[\\/\0]/.test(v) && `, '', '.claude/hooks/check-open-tasks.test.js'],
    ['the open-tasks check blocks a stop on a list it cannot read', '.claude/hooks/check-open-tasks.js', "  } catch {\n    // no list to push on; the Jira reminders below still look\n    tasks = null;\n  }", "  } catch {\n    return { decision: 'block', reason: 'unreadable' };\n  }", '.claude/hooks/check-open-tasks.test.js'],
    // The install notice: a lock with no node_modules tells the agent to install, and only as a
    // session starts or resumes.
    ['the install notice never fires', '.claude/hooks/check-installs.js', "  if (!fs.existsSync(path.join(root, 'package-lock.json')) || fs.existsSync(path.join(root, 'node_modules'))) return null;", '  return null;', '.claude/hooks/check-installs.test.js'],
    ['the install notice fires after a compaction', '.claude/hooks/check-installs.js', "new Set(['startup', 'resume'])", "new Set(['startup', 'resume', 'compact'])", '.claude/hooks/check-installs.test.js'],
    // Jira keeps itself current: the milestone hook reminds and marks, a Jira write clears the mark,
    // a transition to Done reminds of the parent, and the stop check holds the turn once while the
    // mark is pending.
    ['the Jira milestone hook never fires', '.claude/hooks/jira-milestones.js', "  if (!what) return '';", "  return '';", '.claude/hooks/jira-milestones.test.js'],
    ['a Jira write never clears the milestone mark', '.claude/hooks/jira-milestones.js', "    clearMilestones(root, p.session_id);\n    return '';", "    return '';", '.claude/hooks/jira-milestones.test.js'],
    ["the milestone hook reads executeWrite as itself, never as the tool it names", '.claude/hooks/jira-milestones.js', '  if (generic) p = {', '  if (false) p = {', '.claude/hooks/jira-milestones.test.js'],
    ['the parent reminder never fires', '.claude/hooks/jira-milestones.js', 'if (/__transitionJiraIssue$/.test(tool) && movedToDone(p.tool_response)) {', 'if (false) {', '.claude/hooks/jira-milestones.test.js'],
    // Only a merge into the production branch moves Jira: not a merge into another branch, not a
    // lookup that failed, and not any other milestone.
    ['the milestone hook asks after a merge into any branch', '.claude/hooks/jira-milestones.js', 'if (base && base === production) return { production, cwd: dir };', 'if (base) return { production, cwd: dir };', '.claude/hooks/jira-milestones.test.js'],
    ['the milestone hook asks when the base lookup fails', '.claude/hooks/jira-milestones.js', "continue; // this merge's base cannot be told: no ask for it", 'return { production: loadRepoConfig(dir).config.branches.production, cwd: dir };', '.claude/hooks/jira-milestones.test.js'],
    ['the milestone hook asks after every milestone again', '.claude/hooks/jira-milestones.js', ": { production: '' };\n  const production = merge.production;", ": { production: 'main' };\n  const production = merge.production;", '.claude/hooks/jira-milestones.test.js'],
    ['the stop check never blocks on a pending Jira milestone', '.claude/hooks/check-open-tasks.js', 'if (m && m.milestones.length && tracked.length) jira = {', 'if (false) jira = {', '.claude/hooks/check-open-tasks.test.js'],
    ['the stop check reminds of a Jira milestone at every stop', '.claude/hooks/check-open-tasks.js', '    if (m) clearMilestones(root, p.session_id);\n', '', '.claude/hooks/check-open-tasks.test.js'],
    // The Jira sweep: a search of the developer's open sprint records its time, the milestone hook
    // records every prompt, each in its session's own record, and the stop check holds a turn's end once
    // when no search followed that session's latest prompt, in a repo with Jira.
    ['the sweep never holds', '.claude/hooks/check-open-tasks.js', 'if (Number(s.prompt) > since && ', 'if (false && ', '.claude/hooks/check-open-tasks.test.js'],
    ['the sweep holds at every stop of a prompt', '.claude/hooks/check-open-tasks.js', 'const since = Math.max(Number(s.at) || 0, Number(s.reminded) || 0);', 'const since = Number(s.at) || 0;', '.claude/hooks/check-open-tasks.test.js'],
    ['the sweep holds after a sweep since the prompt', '.claude/hooks/check-open-tasks.js', 'const since = Math.max(Number(s.at) || 0, Number(s.reminded) || 0);', 'const since = Number(s.reminded) || 0;', '.claude/hooks/check-open-tasks.test.js'],
    ["every session shares one sweep record", '.claude/hooks/check-open-tasks.js', '`jira-sweep-${sessionId}.json`', "'jira-sweep.json'", '.claude/hooks/check-open-tasks.test.js'],
    // Only a session that tracks a task is held for the sweep, and a hold asks for the task groups only
    // when the list has an open task (amendment 69: no Jira or empty task lists in chats that track nothing).
    ['the sweep holds a session that tracks nothing', '.claude/hooks/check-open-tasks.js', 'if (project && tracked.length && hasJira(project)) {', 'if (project && hasJira(project)) {', '.claude/hooks/check-open-tasks.test.js'],
    ['a hold asks a session with nothing open for the task groups', '.claude/hooks/check-open-tasks.js', 'const withTasks = (tasks || []).some((t) => t.subject && OPEN.has(t.status));', "const withTasks = on.has('tasks');", '.claude/hooks/check-open-tasks.test.js'],
    ['a jira.js sweep search never records the sweep', '.claude/hooks/jira-milestones.js', "features(env).has('jira') && jiraJsSweep(", "features(env).has('jira') && false && jiraJsSweep(", '.claude/hooks/jira-milestones.test.js'],
    ['a jira.js search that failed records the sweep', '.claude/hooks/jira-milestones.js', "return searched && /^\\d+ issues?\\b/m.test(String(said || ''));", 'return searched;', '.claude/hooks/jira-milestones.test.js'],
    ['any jira.js search records the sweep', '.claude/hooks/jira-milestones.js', 'const searched = searches.length === 1 && SWEEP_JQL(searches[0][2]);', 'const searched = searches.length === 1;', '.claude/hooks/jira-milestones.test.js'],
    ['a heredoc body counts as a jira.js sweep search', '.claude/hooks/jira-milestones.js', 'const searches = splitChain(withoutHeredocs(command)).map(', "const searches = splitChain(String(command || '')).map(", '.claude/hooks/jira-milestones.test.js'],
    ['a heredoc body counts as a jira.js write', '.claude/hooks/jira-milestones.js', 'const writes = splitChain(withoutHeredocs(command)).map(', "const writes = splitChain(String(command || '')).map(", '.claude/hooks/jira-milestones.test.js'],
    ["a fallback search's count records a failed sweep search", '.claude/hooks/jira-milestones.js', 'const searched = searches.length === 1 && SWEEP_JQL(searches[0][2]);', 'const searched = searches.some((m) => SWEEP_JQL(m[2]));', '.claude/hooks/jira-milestones.test.js'],
    ['git-policy asks before a jira.js search', '.claude/hooks/check-git-policy.js', "  if (args[0] === 'search') return ALLOW;\n", '', '.claude/hooks/check-git-policy.test.js table'],
    ['jira.js search reads only the first page', '.claude/scripts/jira.js', '} while (token && issues.length < opts.max);', '} while (false);', '.claude/scripts/jira.test.js'],
    ['jira.js search stops at an empty page that is not the last', '.claude/scripts/jira.js', 'token = r.json.isLast !== true &&', 'token = r.json.issues.length && r.json.isLast !== true &&', '.claude/scripts/jira.test.js'],
    ['jira.js search asks for a page token twice', '.claude/scripts/jira.js', "if (asked.has(token)) return refuse('The search failed", "if (false) return refuse('The search failed", '.claude/scripts/jira.test.js'],
    ['jira.js search has no page bound', '.claude/scripts/jira.js', 'if (asked.size === SEARCH_PAGES) return refuse(', 'if (false) return refuse(', '.claude/scripts/jira.test.js'],
    ['jira.js search drops the UTC offset of the update', '.claude/scripts/jira.js', '`${when[1]} ${when[2]} ${when[3]}`', '`${when[1]} ${when[2]}`', '.claude/scripts/jira.test.js'],
    ['jira.js search never says more match', '.claude/scripts/jira.js', 'const more = Boolean(token) || issues.length > shown.length;', 'const more = false;', '.claude/scripts/jira.test.js'],
    ['the milestone hook never records a prompt', '.claude/hooks/jira-milestones.js', "    if (features(env).has('jira') && hasJira(root)) writeSweep(root, p.session_id, { prompt: now });\n", '', '.claude/hooks/jira-milestones.test.js'],
    ['the milestone hook records a prompt in a repo without Jira', '.claude/hooks/jira-milestones.js', "    if (features(env).has('jira') && hasJira(root)) writeSweep(", "    if (features(env).has('jira')) writeSweep(", '.claude/hooks/jira-milestones.test.js'],
    ['a Jira search never records the sweep', '.claude/hooks/jira-milestones.js', ')) writeSweep(root, p.session_id, { at: now });', ')) null;', '.claude/hooks/jira-milestones.test.js'],
    // Each session's own task file (.agent-tooling/state/tasks/<session id>.json), which the push names.
    ['every session reads one shared task file', '.claude/hooks/check-open-tasks.js', '`${sessionId}.json`)', "'tasks.json')", '.claude/hooks/check-open-tasks.test.js'],
    ["the push never names the session's task file", '.claude/hooks/check-open-tasks.js', ": listFile ? ` Keep this session's list in ${listFile}.` : '';", ": '';", '.claude/hooks/check-open-tasks.test.js'],
    ['a session id that is a path names a task file', '.claude/hooks/check-open-tasks.js', "const fileStem = (v) => typeof v === 'string' && /^[\\w.-]+$/.test(v) && !/^\\.+$/.test(v);", "const fileStem = (v) => typeof v === 'string';", '.claude/hooks/check-open-tasks.test.js'],
    // Holds and reminders only for the features the person ticked (agent.features): unset, none.
    ['an unset agent.features ticks every feature', '.claude/hooks/lib/features.js', 'const features = (env = process.env) => parse(raw(env));', "const features = (env = process.env) => parse(raw(env) ?? 'all');", '.claude/hooks/check-open-tasks.test.js'],
    ['the stop check pushes on open tasks without the tasks feature', '.claude/hooks/check-open-tasks.js', "  if (!on.has('tasks')) tasks = null;\n", '', '.claude/hooks/check-open-tasks.test.js'],
    ['a jira.js write later in a chain is not seen', '.claude/hooks/jira-milestones.js', 'splitChain(withoutHeredocs(command)).map((part) => JIRA_JS_WRITE', '[withoutHeredocs(command)].map((part) => JIRA_JS_WRITE', '.claude/hooks/jira-milestones.test.js'],
    ['a jira.js write hides a merge after it', '.claude/hooks/jira-milestones.js', 'return answer([wrote, milestoneReminder(p, tool, { env, root, now, gh })]', "return answer([wrote, jw ? '' : milestoneReminder(p, tool, { env, root, now, gh })]", '.claude/hooks/jira-milestones.test.js'],
    ['each jira.js write reads the first line for its issue', '.claude/hooks/jira-milestones.js', 'lines.findIndex((l, k) => k >= at && (', 'lines.findIndex((l, k) => (', '.claude/hooks/jira-milestones.test.js'],
    ['only the first jira.js move to Done reminds', '.claude/hooks/jira-milestones.js', 'jw.done.map((key) => doneReminder(', 'jw.done.slice(0, 1).map((key) => doneReminder(', '.claude/hooks/jira-milestones.test.js'],
    ['the milestone hook reminds of Jira without the jira feature','.claude/hooks/jira-milestones.js', "const tracked = features(env).has('jira') ? trackedTasks(p, root) : [];", 'const tracked = trackedTasks(p, root);', '.claude/hooks/jira-milestones.test.js'],
    ['the autopilot gives its notice unticked', '.claude/hooks/context-autopilot.js', '  if (state.notices || !autopilotOn(env)) {', '  if (state.notices) {', '.claude/hooks/context-autopilot.test.js'],
    ['the autopilot hands over a first message unticked', '.claude/hooks/context-autopilot.js', 'const out = autopilotOn(env) ? context(', 'const out = true ? context(', '.claude/hooks/context-autopilot.test.js'],
    ['the autopilot steers a compaction unticked', '.claude/hooks/context-autopilot.js', '    if (!autopilotOn(env)) return null;\n', '', '.claude/hooks/context-autopilot.test.js'],
    ['the session start shows no checklist when the setting is unset', '.claude/hooks/session-role.js', '  if (value === null) {', '  if (false) {', '.claude/hooks/session-role.test.js'],
    ['the session start names no task file with tasks ticked', '.claude/hooks/session-role.js', "if (on.has('tasks')) lines.push(", 'if (false) lines.push(', '.claude/hooks/session-role.test.js'],
    ['the session start names no file for Jira without tasks', '.claude/hooks/session-role.js', "else if (on.has('jira')) lines.push(", 'else if (false) lines.push(', '.claude/hooks/session-role.test.js'],
    ['the checklist suggests no tick', '.claude/hooks/lib/features.js', "picks up from it after', true],", "picks up from it after'],", '.claude/hooks/features.test.js'],
    // A cloud session is only a helper the laptop starts (2026-11-12): the retired state repo's token stays off limits.
    ['a command may print the state repo token', '.claude/hooks/check-git-policy.js', "  if (STATE_TOKEN.test(cmd)) return verdict('deny', STATE_TOKEN_WHY);", '', '.claude/hooks/check-git-policy.test.js'],
    ["a notebook's SQL is never read", '.claude/hooks/check-destructive-sql.js', "  if (kind === 'notebook') return judgeNotebook(payload.input, out);", '', '.claude/hooks/check-destructive-sql.test.js'],
    ['a notebook with a destructive cell is allowed', '.claude/hooks/check-destructive-sql.js', '    if (why) return out.ask(`Notebook database cell ${i + 1}: ${why}`);', '', '.claude/hooks/check-destructive-sql.test.js'],
    ['running a notebook is no longer guarded', '.claude/hooks/lib/supabase-tools.js', "  'run_notebook',\n", '', '.claude/hooks/check-destructive-sql.test.js'],
    ['a merge naming another repository is looked up in this checkout', '.claude/hooks/jira-milestones.js', 'const dir = slug ? checkoutOf(slug, at.cwd, core, repoSlug) : at.cwd;', 'const dir = at.cwd;', '.claude/hooks/jira-milestones.test.js'],
    ['a merge naming a repository with no checkout beside this one is looked up in this checkout', '.claude/hooks/jira-milestones.js', 'const dir = slug ? checkoutOf(slug, at.cwd, core, repoSlug) : at.cwd;', 'const dir = (slug ? checkoutOf(slug, at.cwd, core, repoSlug) : \'\') || at.cwd;', '.claude/hooks/jira-milestones.test.js'],
    ['a merge turned to auto-merge off counts as a merge', '.claude/hooks/jira-milestones.js', String.raw`if (!/\s--disable-auto\b/.test(words)) found.push('a PR merge');`, "found.push('a PR merge');", '.claude/hooks/jira-milestones.test.js'],
    ['a merge turned to auto-merge off, chained with a real one, is looked up', '.claude/hooks/jira-milestones.js', 'if (m.disableAuto) continue; // turns auto-merge off: it merges nothing', '', '.claude/hooks/jira-milestones.test.js'],
    ['the install notice fires in a linked worktree', '.claude/hooks/check-installs.js', 'if (linkedWorktree(root) || parentModules(root)) return null;', 'if (parentModules(root)) return null;', '.claude/hooks/check-installs.test.js'],
    ["the install notice fires when a parent checkout's node_modules resolves", '.claude/hooks/check-installs.js', 'if (linkedWorktree(root) || parentModules(root)) return null;', 'if (linkedWorktree(root)) return null;', '.claude/hooks/check-installs.test.js'],
    ['the install notice fires under Cursor and Grok', '.claude/hooks/check-installs.js', "if (!isClaudeCode(p, env) || p.hook_event_name", "if (p.hook_event_name", '.claude/hooks/check-installs.test.js'],
    // A run's branch style: working unless the developer's agent.branchStyle says otherwise; its one
    // combined branch made from origin's base, landed on, and kept by the sweep while the run is live.
    ['worktree.js takes the per-task style when agent.branchStyle is unset', '.claude/scripts/worktree.js', "tryGit(['config', 'agent.branchStyle'], r.top) || 'working';", "tryGit(['config', 'agent.branchStyle'], r.top) || 'per-task';", '.claude/scripts/worktree.test.js styles'],
    ['worktree.js never creates the combined branch', '.claude/scripts/worktree.js', "if (style === 'working' && into === combinedBranch(run)) startCombined(tr, cfg, into);", '', '.claude/scripts/worktree.test.js combined'],
    ["worktree.js starts the combined branch from the local base, not origin's", '.claude/scripts/worktree.js', "tryGit(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${base}^{commit}`], tr.top) || ", '', '.claude/scripts/worktree.test.js combined'],
    ['worktree.js land refuses the combined branch (a short-lived one)', '.claude/scripts/worktree.js', 'if (!W || lastingNames(cfg).includes(W)) refuse(', 'if (!W || isTempBranch(cfg, W) || lastingNames(cfg).includes(W)) refuse(', '.claude/scripts/worktree.test.js combined'],
    ["the sweep deletes a live run's combined branch, which reads as merged", '.claude/scripts/worktree.js', 'if (going.has(b)) report.kept.push(', 'if (false) report.kept.push(', '.claude/scripts/worktree.test.js combined'],
    ['level takes the checked-out base when no branch is named', '.claude/scripts/worktree.js', 'const W = branch || (current && !isTempBranch(cfg, current) && !lastingNames(cfg).includes(current) ? current : null);', 'const W = branch || current;', '.claude/scripts/worktree.test.js level'],
    // The sweep clears other agents' merged worktrees under agent-worktrees/ and .claude/worktrees/,
    // through the checks remove makes, and keeps the rest.
    ["the sweep only reports an agent's merged worktree", '.claude/scripts/worktree.js', "const AGENT_HOMES = [WORKTREES, path.join('.claude', 'worktrees')];", 'const AGENT_HOMES = [];', '.claude/scripts/worktree.test.js foreign'],
    ["the sweep removes an agent's worktree whose work is not merged", '.claude/scripts/worktree.js', 'if (tip === null || !(await mergedTip(r, cfg, e.branch, tip, { local: true })).merged) return kept(', 'if (false) return kept(', '.claude/scripts/worktree.test.js foreign'],
    ["the sweep removes an agent's worktree with uncommitted changes", '.claude/scripts/worktree.js', 'if (dirty === null || dirty) return kept(', 'if (false) return kept(', '.claude/scripts/worktree.test.js foreign'],
    ["the sweep removes an agent's worktree holding ignored files worth keeping", '.claude/scripts/worktree.js', 'if (risk.atRisk.length || risk.truncated) return kept(', 'if (false) return kept(', '.claude/scripts/worktree.test.js foreign'],
    ["the sweep removes an agent's worktree a fresh claim holds", '.claude/scripts/worktree.js', 'if (claim.isFresh(held)) return kept(', 'if (false) return kept(', '.claude/scripts/worktree.test.js foreign'],
    ['the sweep unlocks a worktree a running Claude Code session holds', '.claude/scripts/worktree.js', 'if (holder && alive(Number(holder[1]))) return kept(', 'if (false) return kept(', '.claude/scripts/worktree.test.js foreign'],
    ['the sweep unlocks a worktree any lock holds', '.claude/scripts/worktree.js', 'if (e.locked !== null && !holder) return kept(', 'if (false) return kept(', '.claude/scripts/worktree.test.js foreign'],
    // Ready means every check green: a failed check that is not required, and GitHub's UNSTABLE.
    ['the ready gate ignores a failed check that is not required', '.claude/scripts/coderabbit-prompt.js', 'for (const name of others) {', 'for (const name of []) {', '.claude/scripts/coderabbit-prompt.test.js'],
    ['the ready gate calls an unstable PR ready', '.claude/scripts/coderabbit-prompt.js', "else if (pr.mergeStateStatus === 'UNSTABLE' && !missing.length) add(", 'else if (false) add(', '.claude/scripts/coderabbit-prompt.test.js'],
    ['the merge guard lets an unstable PR merge below production', '.claude/hooks/check-git-policy.js', "      if (state === 'HAS_HOOKS') {", "      if (state === 'UNSTABLE' && !ctx.production.has(pr.baseRefName)) {} else if (state === 'HAS_HOOKS') {", '.claude/hooks/check-git-policy.test.js table'],
    ['the merge guard asks, not denies, on an unstable PR', '.claude/hooks/check-git-policy.js', "      if (state === 'HAS_HOOKS') {", "      if (state === 'HAS_HOOKS' || state === 'UNSTABLE') {", '.claude/hooks/check-git-policy.test.js table'],
    // The ready gate's merge line always names its repository (the developer pastes it anywhere).
    ['the ready gate prints a merge line with no repository', '.claude/scripts/coderabbit-prompt.js', "(pr.url || '')", "('')", '.claude/scripts/coderabbit-prompt.test.js'],
    // A consumer re-sync review: a branch rule GitHub enforces, a failed `gh pr checks`, and a cd out
    // of the session's repo before a production workflow.
    ["the ready gate calls a reviewer's requested changes a branch rule", '.claude/scripts/coderabbit-prompt.js', "else if (pr.reviewDecision === 'CHANGES_REQUESTED') add(", 'else if (false) add(', '.claude/scripts/coderabbit-prompt.test.js'],
    ['the ready gate calls a PR blocked by a branch rule ready', '.claude/scripts/coderabbit-prompt.js', "else if (pr.mergeStateStatus === 'BLOCKED' && !missing.length) {", 'else if (false) {', '.claude/scripts/coderabbit-prompt.test.js'],
    // A PR blocked only by a required approval: the link for the developer, never a merge line.
    ['the ready gate reads a missing approval as a branch rule', '.claude/scripts/coderabbit-prompt.js', "if (pr.reviewDecision === 'REVIEW_REQUIRED') add('approval',", "if (false) add('approval',", '.claude/scripts/coderabbit-prompt.test.js'],
    ['the ready gate drops the link of a PR awaiting approval', '.claude/scripts/coderabbit-prompt.js', "} else if (missing.length === 1 && missing[0].kind === 'approval') {", '} else if (false) {', '.claude/scripts/coderabbit-prompt.test.js'],
    ["the ready gate's --wait drops gh's own error", '.claude/scripts/coderabbit-prompt.js', 'failure = e; // gh', 'failure = null; // gh', '.claude/scripts/coderabbit-prompt.test.js'],
    ["the ready gate skips repo.json's checks with --repo naming this checkout", '.claude/scripts/coderabbit-prompt.js', "if (!m || m[1].toLowerCase() !== repo.toLowerCase()) return [];", 'return [];', '.claude/scripts/coderabbit-prompt.test.js'],
    // A broken session repo.json after a cd: ask, never "no list".
    ['git-policy reads a broken session repo.json as no list after a cd', '.claude/hooks/check-git-policy.js', 's.missing ? [] : { broken: s.error }', '[]', '.claude/hooks/check-git-policy.test.js'],
    ['git-policy reads a broken session list as none', '.claude/hooks/check-git-policy.js', "if (!Array.isArray(s)) return { broken: (s && s.broken) || 'it could not be read' };", 'if (!Array.isArray(s)) return { none: true };', '.claude/hooks/check-git-policy.test.js table'],
    // A run's own workflow copy: only its meta name and description may differ from the synced script.
    ["git-policy takes a run's copy with another body", '.claude/hooks/check-git-policy.js', 'return a !== null && a === header(vendored);', 'return a !== null;', '.claude/hooks/check-git-policy.test.js table'],
    ["git-policy refuses a run's own copy of the synced script", '.claude/hooks/check-git-policy.js', "return runCopyMatches(fs.readFileSync(got, 'utf8'), fs.readFileSync(want, 'utf8'));", 'return false;', '.claude/hooks/check-git-policy.test.js table'],
    ["git-policy takes code in a run copy's meta name", '.claude/hooks/check-git-policy.js', String.raw`const META_LITERAL = /^ {2}(name|description): (?:"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'),(\r?)$/;`, String.raw`const META_LITERAL = /^ {2}(name|description): .*,(\r?)$/;`, '.claude/hooks/check-git-policy.test.js table'],
    ['worktree.js names no run in its workflow copy', '.claude/scripts/worktree.js', 'lines[i] = `  ${m[1]}: ${JSON.stringify(values[m[1]])},${m[2]}`;', 'lines[i] = `  ${m[1]}: ${values[m[1]]},${m[2]}`;', '.claude/scripts/worktree.test.js styles'],
    ['worktree.js new-run hides the run it made when its workflow copy fails', '.claude/scripts/worktree.js', "    } catch (e) {\n      workflowError = `the run's own workflow copy", "    } catch (e) {\n      throw e;\n      workflowError = `the run's own workflow copy", '.claude/scripts/worktree.test.js styles'],
    // Landing checks authorship even where origin has no tip for the branch yet.
    ['land pushes a new per-task branch unchecked', '.claude/scripts/worktree.js', 'const others = othersInPush(here, tr.top, full, old || NOT_ON_ORIGIN, { withTip: Boolean(old) });', "const others = old ? othersInPush(here, tr.top, full, old, { withTip: true }) : '';", '.claude/scripts/worktree.test.js land'],
    // Runs clean up after themselves: long paths, a removal git fails partway, links never followed.
    ['worktree.js removes a worktree without core.longpaths', '.claude/scripts/worktree.js', "git([...LONG_PATHS, 'worktree', 'remove', dest], tr.top);", "git(['worktree', 'remove', dest], tr.top);", '.claude/scripts/worktree.test.js sweepedges'],
    ['worktree.js leaves the folder of a worktree git let go of partway', '.claude/scripts/worktree.js', 'if (!entries || entries.some((x) => samePath(x.path, dest))) {', 'if (true) {', '.claude/scripts/worktree.test.js sweepedges'],
    ['worktree.js follows a junction when it clears a folder', '.claude/scripts/worktree.js', 'st = fs.lstatSync(p);', 'st = fs.statSync(p);', '.claude/scripts/worktree.test.js sweep'],
    ['the sweep deletes a real file in an orphaned run folder', '.claude/scripts/worktree.js', 'const left = pruneLeftovers(dir, { dry: dryRun });', 'const left = pruneLeftovers(dir, { files: !dryRun, dry: dryRun });', '.claude/scripts/worktree.test.js sweep'],
    ['the sweep leaves orphaned run folders', '.claude/scripts/worktree.js', 'if (listed.some((e) => samePath(e.path, dir))) continue;', 'continue;', '.claude/scripts/worktree.test.js sweep'],
    ['the sweep clears the folder of a run still going', '.claude/scripts/worktree.js', 'if (owner && runGoing(r, owner.m, listed)) {', 'if (false) {', '.claude/scripts/worktree.test.js sweep'],
    ['the sweep keeps a run worktree whose folder is gone', '.claude/scripts/worktree.js', 'if (folderMissing(e.path)) {', 'if (false) {', '.claude/scripts/worktree.test.js sweep'],
    // The Jira create guard: every task or story in a sprint.
    ['the Jira create guard lets a task in no sprint through', '.claude/hooks/check-jira-create.js', 'else if (!setsSprint(input, field)) problem.push(', 'else if (false) problem.push(', '.claude/hooks/check-jira-create.test.js'],
    ['the Jira create guard takes a missing sprint field as a refusal', '.claude/hooks/check-jira-create.js', 'if (!field) ask.push(', 'if (false) ask.push(', '.claude/hooks/check-jira-create.test.js'],
    ['the ready gate reads every failed gh pr checks as no checks', '.claude/scripts/coderabbit-prompt.js', "if (/no (?:required )?checks reported/i.test(String((e && e.message) || ''))) return [];\n          throw e;", 'return [];', '.claude/scripts/coderabbit-prompt.test.js'],
    ["git-policy drops the session repo's production workflows after a cd", '.claude/hooks/check-git-policy.js', 'return session.length ? { list: session } : { none: true };', 'return { none: true };', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy lets a subagent land a run', '.claude/hooks/check-git-policy.js', "const WORKTREE_SUBAGENT_OK = new Set(['list', 'suite']);", "const WORKTREE_SUBAGENT_OK = new Set(['list', 'suite', 'land']);", '.claude/hooks/check-git-policy.test.js table'],
    // The open-tasks check: a "Waiting:" with no reason, plan mode, Cursor's reminder line, its
    // turn-status filter and the Cursor payload it must recognize.
    ['the open-tasks check takes "Waiting:" with no reason as a wait', '.claude/hooks/check-open-tasks.js', 'const bare = (tasks || []).filter((t) => t.subject && OPEN.has(t.status) && NO_REASON.test(t.subject));', 'const bare = [];', '.claude/hooks/check-open-tasks.test.js'],
    ['the open-tasks check pushes on in plan mode', '.claude/hooks/check-open-tasks.js', "if (p.permission_mode === 'plan' || p.permissionMode === 'plan') return null;", '', '.claude/hooks/check-open-tasks.test.js'],
    ["the open-tasks check's Cursor follow-up reads as the developer's own message", '.claude/hooks/check-open-tasks.js', "const from = host === 'cursor' ? [", 'const from = false ? [', '.claude/hooks/check-open-tasks.test.js'],
    ['the open-tasks check pushes Cursor on after an aborted turn', '.claude/hooks/check-open-tasks.js', "(!p.status || p.status === 'completed')", 'true', '.claude/hooks/check-open-tasks.test.js'],
    ["the open-tasks check never recognizes Cursor's stop", '.claude/hooks/check-open-tasks.js', "if (p.hook_event_name === 'stop' || 'loop_count' in p || 'cursor_version' in p || 'conversation_id' in p) return cursorCopy ? 'cursor' : '';", '', '.claude/hooks/check-open-tasks.test.js'],
    // The Jira create guard: every task or story under an epic, every issue assigned, no assignee's
    // name in a title, and no false deny for an ordinary word.
    ['the Jira create guard lets an unassigned issue through', '.claude/hooks/check-jira-create.js', 'if (!assigneeOf(input)) {', 'if (false) {', '.claude/hooks/check-jira-create.test.js'],
    ['the Jira create guard lets a task outside the epics through', '.claude/hooks/check-jira-create.js', 'if (!epics.some((e) => e.key.toUpperCase() === parent)) {', 'if (false) {', '.claude/hooks/check-jira-create.test.js'],
    ['the Jira create guard takes every type as a subtask', '.claude/hooks/check-jira-create.js', 'else if (!SUBTASK_TYPES.has(type)) {', 'else if (false) {', '.claude/hooks/check-jira-create.test.js'],
    // Localized subtasks, unknown types, epics, numeric parents and common-word names (2026-10-20 review).
    ['the Jira create guard knows only the English subtask', '.claude/hooks/check-jira-create.js', "new Set(['subtask', 'subtarea'])", "new Set(['subtask'])", '.claude/hooks/check-jira-create.test.js'],
    ['the Jira create guard denies on an issue type it does not know', '.claude/hooks/check-jira-create.js', 'const problem = known ? deny : ask;', 'const problem = deny;', '.claude/hooks/check-jira-create.test.js'],
    ['the Jira create guard lets an epic through unasked', '.claude/hooks/check-jira-create.js', 'else if (EPIC_TYPES.has(type)) ask.push(', 'else if (EPIC_TYPES.has(type)) [].push(', '.claude/hooks/check-jira-create.test.js'],
    ['the Jira create guard denies a parent given by its numeric id', '.claude/hooks/check-jira-create.js', String.raw`if (/^\d+$/.test(parent)) ask.push(`, 'if (false) ask.push(', '.claude/hooks/check-jira-create.test.js'],
    ['the Jira create guard denies a first name that may be an ordinary word', '.claude/hooks/check-jira-create.js', 'const who = named.find((x) => x.sure);', 'const who = named[0];', '.claude/hooks/check-jira-create.test.js'],
    ['the Jira create guard lets a possible name through unasked', '.claude/hooks/check-jira-create.js', 'else if (maybe) ask.push(', 'else if (false) ask.push(', '.claude/hooks/check-jira-create.test.js'],
    ['the Jira create guard denies a first name only in brackets', '.claude/hooks/check-jira-create.js', String.raw`if (/^\s*[.!]?\s*$/.test(after) && TRAIL_SEP.test(before)) return`, 'if (false) return', '.claude/hooks/check-jira-create.test.js'],
    ['the Jira create guard lets a title name its assignee', '.claude/hooks/check-jira-create.js', 'if (who) deny.push(', 'if (false) deny.push(', '.claude/hooks/check-jira-create.test.js'],
    // Only the assignee's name is a confirmed problem; another name asks (2026-10-20 review).
    ['the Jira create guard denies any bracketed name, a client\'s included', '.claude/hooks/check-jira-create.js', 'const who = named.find((x) => x.sure);', 'const who = named.find((x) => x.sure) || (bracketed && { name: bracketed });', '.claude/hooks/check-jira-create.test.js'],
    ['the Jira create guard lets a bracketed name through unasked', '.claude/hooks/check-jira-create.js', 'else if (bracketed) ask.push(', 'else if (false) ask.push(', '.claude/hooks/check-jira-create.test.js'],
    ["the Jira create guard lets the developer's name through when it cannot place the assignee", '.claude/hooks/check-jira-create.js', 'else if (devNamed) ask.push(', 'else if (false) ask.push(', '.claude/hooks/check-jira-create.test.js'],
    ['the Jira create guard takes every assignee for the developer', '.claude/hooks/check-jira-create.js', 'return accountIds.length && [...mine].some((i) => ACCOUNT_ID.test(i)) ? false : null;', 'return true;', '.claude/hooks/check-jira-create.test.js'],
    ['the Jira create guard reads any bracketed word as a name', '.claude/hooks/check-jira-create.js', ".every((w) => !skip.has(w.toLowerCase()))", '.every(() => true)', '.claude/hooks/check-jira-create.test.js'],
    ["the Jira create guard reads a title's first word as the developer's name", '.claude/hooks/check-jira-create.js', '(m.index > 0 || ', '(true || ', '.claude/hooks/check-jira-create.test.js'],
    ['the Jira create guard lets a task through when no epics are listed', '.claude/hooks/check-jira-create.js', 'if (!epics.length) ask.push(', 'if (false) ask.push(', '.claude/hooks/check-jira-create.test.js'],
    ["the Jira create guard judges Cursor's other MCP calls as creates", '.claude/hooks/check-jira-create.js', 'if (op !== TOOL) return out.allow();', '', '.claude/hooks/check-jira-create.test.js'],
    // Grok's file tools: the guard judges the path its native deny cannot (an absolute one).
    ["git-policy lets Grok's file tools into the developer's folder", '.claude/hooks/check-git-policy.js', 'if (GROK_FILE_TOOLS.has(payload.toolName)) return judgeFileTool(payload, deps);', '', '.claude/hooks/check-git-policy.test.js table'],
    ["git-policy reads only Grok's assumed target_file field", '.claude/hooks/check-git-policy.js', "const GROK_PATH_FIELDS = ['target_file', 'file_path', 'path', 'file', 'target_directory', 'directory'];", "const GROK_PATH_FIELDS = ['target_file', 'file_path', 'target_directory'];", '.claude/hooks/check-git-policy.test.js table'],
    ["git-policy judges only the first path a Grok file call carries", '.claude/hooks/check-git-policy.js', 'for (const p of paths) {', 'for (const p of paths.slice(0, 1)) {', '.claude/hooks/check-git-policy.test.js table'],
    ["git-policy lets a Grok grep search the developer's folder from above", '.claude/hooks/check-git-policy.js', "const reaches = payload.toolName === 'grep' ? holds : inside;", 'const reaches = inside;', '.claude/hooks/check-git-policy.test.js table'],
    // Other spellings of the home folder (2026-10-20 review): a short name, a link, a device prefix.
    ["git-policy reads a Grok path only as written, never as the file system names it", '.claude/hooks/check-git-policy.js', 'if (reaches(abs) || reaches(real) || reaches(abs, realFolder) || reaches(real, realFolder)) return', 'if (reaches(abs)) return', '.claude/hooks/check-git-policy.test.js table'],
    ["git-policy needs a Grok path to resolve before it sees the credentials", '.claude/hooks/check-git-policy.js', 'if (CREDENTIALS_NAMED.test(p) || CONFIRMATION_STORE.test(p)) return verdict(', 'if (false) return verdict(', '.claude/hooks/check-git-policy.test.js table'],
    ["git-policy keeps Windows' device prefix on a Grok path", '.claude/hooks/check-git-policy.js', String.raw`.replace(/^(?:[\\/]{2}[?.]|[\\/]\?\?)[\\/]/, '')`, '', '.claude/hooks/check-git-policy.test.js table'],
    ["git-policy keeps the loopback share on a Grok path", '.claude/hooks/check-git-policy.js', "'i'), '$1:');", "'i'), '$&');", '.claude/hooks/check-git-policy.test.js table'],
    // GH_REPO points gh at another repository's PR of the same number.
    ['git-policy merges with GH_REPO set', '.claude/hooks/check-git-policy.js', "if (ghRepo) return verdict('deny', `${ghRepo}, so gh may merge", "if (false) return verdict('deny', `${ghRepo}, so gh may merge", '.claude/hooks/check-git-policy.test.js table'],
    // The security review of 2026-10-21: a lower-case gh_repo (Windows' names ignore case), GH_REPO
    // already in the environment, `..` after a POSIX link, other local spellings of a drive, an admin
    // share it cannot place, and realpath on a network path.
    ['git-policy reads only an upper-case GH_REPO in the command', '.claude/hooks/check-git-policy.js', String.raw`if (/\bGH_(?:REPO|HOST)\b/i.test(ctx.command || ''))`, String.raw`if (/\bGH_(?:REPO|HOST)\b/.test(ctx.command || ''))`, '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy ignores GH_REPO in the environment gh inherits', '.claude/hooks/check-git-policy.js', 'if (Object.keys(env).some((k) => /^GH_(?:REPO|HOST)$/i.test(k) && env[k])) return', 'if (false) return', '.claude/hooks/check-git-policy.test.js table'],
    ["git-policy folds a Grok path's `..` as text on POSIX", '.claude/hooks/check-git-policy.js', "if ((deps.platform || process.platform) === 'win32') return path.resolve(base, p);", 'return path.resolve(base, p);', '.claude/hooks/check-git-policy.test.js table'],
    ["git-policy knows no loopback address but 127.0.0.1", '.claude/hooks/check-git-policy.js', String.raw`String.raw` + '`127(?:\\.\\d+){1,3}`', String.raw`String.raw` + '`127\\.0\\.0\\.1`', '.claude/hooks/check-git-policy.test.js table'],
    ["git-policy does not know this machine's own name", '.claude/hooks/check-git-policy.js', "String.raw`0--1\\.ipv6-literal\\.net`, ...own].join('|');", "String.raw`0--1\\.ipv6-literal\\.net`].join('|');", '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy lets an admin share it cannot place through', '.claude/hooks/check-git-policy.js', "if (ADMIN_SHARE.test(local)) return verdict('ask'", "if (false) return verdict('ask'", '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy waits on realpath for a network path', '.claude/hooks/check-git-policy.js', String.raw`const real = /^[\\/]{2}/.test(local) ? abs : realPath(abs, deps);`, 'const real = realPath(abs, deps);', '.claude/hooks/check-git-policy.test.js table'],
    ['the Jira create guard denies any first name in brackets', '.claude/hooks/check-jira-create.js', String.raw`if (open && close && /^\s*[.!?]?\s*$/.test(close[1]) && (!open[1].trim() || TRAIL_SEP.test(open[1]))) return`, 'if (open && close) return', '.claude/hooks/check-jira-create.test.js'],
    ['the Jira create guard never denies a first name in brackets mid-title', '.claude/hooks/check-jira-create.js', String.raw`if (open && close && /^\s*[.!?]?\s*$/.test(close[1]) && (!open[1].trim() || TRAIL_SEP.test(open[1]))) return`, 'if (false) return', '.claude/hooks/check-jira-create.test.js'],
    // Surface parity and the app's connector (amendments 24 and 27).
    ["the Jira create guard reads only the .mcp.json server's issue type field", '.claude/hooks/check-jira-create.js', 'const typeOf = (input) => text(input.issueTypeName) || text(input.issueType);', 'const typeOf = (input) => text(input.issueTypeName);', '.claude/hooks/check-jira-create.test.js'],
    ["the Jira create guard reads only the .mcp.json server's assignee field", '.claude/hooks/check-jira-create.js', 'return text(input.assignee_account_id) || text(input.assignee) || (isObj(af.assignee)', 'return text(input.assignee_account_id) || (isObj(af.assignee)', '.claude/hooks/check-jira-create.test.js'],
    ["the Jira create guard ignores the connector's assignToSprint", '.claude/hooks/check-jira-create.js', 'if (text(input.assignToSprint)) return true;', '', '.claude/hooks/check-jira-create.test.js'],
    ['git-policy leaves production EC2 to the ask rule under Claude Code', '.claude/hooks/check-git-policy.js', "if (ctx.host !== 'cursor' && ctx.host !== 'claude') return ALLOW;", "if (ctx.host !== 'cursor') return ALLOW;", '.claude/hooks/check-git-policy.test.js table'],
    ["the ready gate ignores CodeRabbit's check run on the head", '.claude/scripts/coderabbit-prompt.js', 'if (!latestStatus(statuses)) {', 'if (false) {', '.claude/scripts/coderabbit-prompt.test.js'],
    ['the ready gate reads a finished check run by its raw title, not as a completed review', '.claude/scripts/coderabbit-prompt.js', "description: /skipped/i.test(title) ? title : 'Review completed'", 'description: title', '.claude/scripts/coderabbit-prompt.test.js'],
    ['the milestone stop check counts a read-only remote command', '.claude/hooks/jira-milestones.js', '&& !readOnlyRemote(whole ? splitChain(whole[2])[0] : ssm[2])', '', '.claude/hooks/jira-milestones.test.js'],
    ['the milestone stop check counts a run under a test harness', '.claude/hooks/jira-milestones.js', 'const ssm = /\\bAGENT_TOOLING_[A-Z_]+=/.test(lead) ? null : RUN.exec(words);', 'const ssm = RUN.exec(words);', '.claude/hooks/jira-milestones.test.js'],
    ['the milestone stop check counts a heredoc that mentions ssm-run.js', '.claude/hooks/jira-milestones.js', '  for (const part of command.split(CHAIN)) {', "  for (const part of String(rawCommand || '').split(CHAIN)) {", '.claude/hooks/jira-milestones.test.js'],
    ["the milestone stop check never sees the claude.ai connector's Jira writes", '.claude/hooks/jira-milestones.js', 'const JIRA_WRITE = /__(', 'const JIRA_WRITE = /mcp__atlassian__(', '.claude/hooks/jira-milestones.test.js'],
    ['the milestone stop check ignores a new issue as a Jira write', '.claude/hooks/jira-milestones.js', '|editJiraIssue|createJiraIssue)$/;', '|editJiraIssue)$/;', '.claude/hooks/jira-milestones.test.js'],
    ['the autopilot holds an idle compaction', '.claude/hooks/context-autopilot.js', 'if (Number.isFinite(lastActive) && now - lastActive >= IDLE_MS) return allow();', '', '.claude/hooks/context-autopilot.test.js'],
    ['the autopilot lets an idle compaction through unrecorded (no first message, no archived summary)', '.claude/hooks/context-autopilot.js', 'if (Number.isFinite(lastActive) && now - lastActive >= IDLE_MS) return allow();', 'if (Number.isFinite(lastActive) && now - lastActive >= IDLE_MS) return generic();', '.claude/hooks/context-autopilot.test.js'],
    ["the autopilot's first message outgrows the app's 10,000-character cap", '.claude/hooks/context-autopilot.js', 'const MESSAGE_MAX = 9500;', 'const MESSAGE_MAX = 12000;', '.claude/hooks/context-autopilot.test.js'],
    ["the autopilot clips the note without counting the message's own framing", '.claude/hooks/context-autopilot.js', 'MESSAGE_MAX - before.length)}`', 'MESSAGE_MAX)}`', '.claude/hooks/context-autopilot.test.js'],
    ['the autopilot opens a 200k window at a share of the 1M range, long before it compacts', '.claude/hooks/context-autopilot.js', 'const start = window >= MILLION ? cfg.start : Math.max(0, Math.min(window, cfg.start + BUFFER) - BUFFER);', 'const start = Math.round(cfg.start * (window / MILLION));', '.claude/hooks/context-autopilot.test.js'],
    ['the milestone stop check counts a read-only program given a changing argument', '.claude/hooks/jira-milestones.js', 'return READ_ONLY_PROGRAMS.has(w[0]) && readOnlyArgs(w[0], w.slice(1));', 'return READ_ONLY_PROGRAMS.has(w[0]);', '.claude/hooks/jira-milestones.test.js'],
    ['the ready gate takes any check run named CodeRabbit for CodeRabbit', '.claude/scripts/coderabbit-prompt.js', "&& (app.id === CODERABBIT_APP_ID || app.slug === 'coderabbitai');", ';', '.claude/scripts/coderabbit-prompt.test.js'],
    ['git-policy lets a foreign PR URL carry --delete-branch', '.claude/hooks/check-git-policy.js', 'if ((!ctx.originSlug || slug !== ctx.originSlug) && m.deleteBranch) {', 'if (false) {', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy delegates a merge naming two repositories', '.claude/hooks/check-git-policy.js', "if (url[1].toLowerCase() !== 'github.com' || named !== `${url[2]}/${url[3]}`.toLowerCase()) {", 'if (false) {', '.claude/hooks/check-git-policy.test.js table'],
    ['the autopilot never says the note is already saved', '.claude/hooks/context-autopilot.js', "if (fresh) out.push('The handoff note is already saved", "if (false) out.push('The handoff note is already saved", '.claude/hooks/context-autopilot.test.js'],
    ["git-policy denies a sibling checkout's merge outright (every PR in another repo goes to the developer)", '.claude/hooks/check-git-policy.js', 'return (await foreignMerge(slug, m.repo, words, ctx, deps)) || noCheckout(slug, m.repo, deps);', 'return noCheckout(slug, m.repo, deps);', '.claude/hooks/check-git-policy.test.js table'],
    ["git-policy judges a sibling's PR URL merge outright denied", '.claude/hooks/check-git-policy.js', 'return (await foreignMerge(slug, `${url[2]}/${url[3]}`, words, ctx, deps)) || noCheckout(slug, `${url[2]}/${url[3]}`, deps);', 'return noCheckout(slug, `${url[2]}/${url[3]}`, deps);', '.claude/hooks/check-git-policy.test.js table'],
    ["git-policy judges a sibling's merge with this checkout's own repo.json", '.claude/hooks/check-git-policy.js', 'const c2 = { ...(await context(d2)), deadline: ctx.deadline,', 'const c2 = { ...ctx, originSlug: slug, deadline: ctx.deadline,', '.claude/hooks/check-git-policy.test.js table'],
    ["git-policy judges a sibling's merge though its repo.json cannot be read", '.claude/hooks/check-git-policy.js', '  if (!d2.configOk) return null;\n', '', '.claude/hooks/check-git-policy.test.js table'],
    ['the foreign-merge deny forgets the alternative', '.claude/hooks/check-git-policy.js', "Run the merge from that repository's own checkout instead", 'Ask someone else to merge it', '.claude/hooks/check-git-policy.test.js table'],
    ['the autopilot default range goes back to 400k', '.claude/hooks/context-autopilot.js', 'const DEFAULTS = { start: 550000, deadline: 650000 };', 'const DEFAULTS = { start: 400000, deadline: 500000 };', '.claude/hooks/context-autopilot.test.js'],
    // Amendment 41 (the compaction audit of 4 Nov): a meter that reads the main model's own pass and
    // an image at a flat cost, false episodes that end, one notice (answer first on a prompt), and a
    // lean restart.
    ['the autopilot sums the passes of an advisor turn (803k at a real 402k)', '.claude/hooks/context-autopilot.js', 'const v = i < 0 ? u : it[i];', 'const v = u;', '.claude/hooks/context-autopilot.test.js'],
    ["the autopilot reads an advisor turn's last pass whatever its type (the advisor's own, when it comes last)", '.claude/hooks/context-autopilot.js', "const i = it.map((x) => x && x.type).lastIndexOf('message');", 'const i = it.length - 1;', '.claude/hooks/context-autopilot.test.js'],
    ['the autopilot drops the advice the main model reads next (an advisor pass that comes last)', '.claude/hooks/context-autopilot.js', 'const after = i < 0 ? 0 : it.slice(i + 1)', 'const after = 0 && it.slice(i + 1)', '.claude/hooks/context-autopilot.test.js'],
    ['the autopilot weighs an image by its base64 length (908k at a real 771k)', '.claude/hooks/context-autopilot.js', "v.type === 'image' ? IMAGE : v", "false ? IMAGE : v", '.claude/hooks/context-autopilot.test.js'],
    ["the autopilot weighs a Read image's pending output by its base64 length", '.claude/hooks/context-autopilot.js', "const pending = isTool ? weigh(p.tool_response === undefined ? '' : p.tool_response) : '';", "const pending = isTool ? JSON.stringify(p.tool_response === undefined ? '' : p.tool_response) : '';", '.claude/hooks/context-autopilot.test.js'],
    ['the autopilot keeps a false episode open, so its old note counts as fresh later', '.claude/hooks/context-autopilot.js', 'if (state.episodeTs && !state.held) {', 'if (false) {', '.claude/hooks/context-autopilot.test.js'],
    ['the autopilot ends a held episode on a dip, restarting its 30-minute limit', '.claude/hooks/context-autopilot.js', 'if (state.episodeTs && !state.held) {', 'if (state.episodeTs) {', '.claude/hooks/context-autopilot.test.js'],
    ['the autopilot reminds the agent again in the same episode', '.claude/hooks/context-autopilot.js', '  if (state.notices || !autopilotOn(env)) {\n    a.save();\n    return null;\n  }\n', '  if (!autopilotOn(env)) {\n    a.save();\n    return null;\n  }\n','.claude/hooks/context-autopilot.test.js'],
    ["the autopilot keeps the developer waiting for the save on a prompt's notice", '.claude/hooks/context-autopilot.js', "openNotice(ctx.tokens, range, notePath, opts, event === 'UserPromptSubmit')", 'openNotice(ctx.tokens, range, notePath, opts)', '.claude/hooks/context-autopilot.test.js'],
    ['the autopilot calls a stale note fresh-sounding to the summarizer', '.claude/hooks/context-autopilot.js', 'so it may be stale: wherever it and the conversation disagree, the conversation wins,', 'written before the most recent work', '.claude/hooks/context-autopilot.test.js'],
    ['the autopilot points the summary at the note again', '.claude/hooks/context-autopilot.js', "const out = [...standing(runs), ...reread, ''];", "const out = [...standing(runs), ...reread, `End the summary by naming the handoff note ${notePath} as the first thing to read.`, ''];", '.claude/hooks/context-autopilot.test.js'],
    ['the autopilot points the first message at the note again', '.claude/hooks/context-autopilot.js', '    return `${before}${clip(note.first, notePath, MESSAGE_MAX - before.length)}`;', '    return `${before}${clip(note.first, notePath, MESSAGE_MAX - before.length)}\\n\\n(The full handoff note: \\`${notePath}\\`.)`;', '.claude/hooks/context-autopilot.test.js'],
    ['the ready gate reads a queued or running CodeRabbit check run by its conclusion, not as pending', '.claude/scripts/coderabbit-prompt.js', "  if (run.status && run.status !== 'completed') return { ...base, state: 'pending', description: 'Review in progress' };\n", '', '.claude/scripts/coderabbit-prompt.test.js'],
    ['a session /clear started gets no start line', '.claude/hooks/session-role.js', "const SOURCES = new Set(['startup', 'resume', 'clear', 'fork']);", "const SOURCES = new Set(['startup', 'resume', 'fork']);", '.claude/hooks/session-role.test.js'],
    ['a forked session gets no start line', '.claude/hooks/session-role.js', "const SOURCES = new Set(['startup', 'resume', 'clear', 'fork']);", "const SOURCES = new Set(['startup', 'resume', 'clear']);", '.claude/hooks/session-role.test.js'],
    ['the autopilot takes an unanswered prompt for idleness', '.claude/hooks/context-autopilot.js', 'const lastActive = Math.max(ctx.lastRealTs ?? -Infinity, ctx.lastUserTs ?? -Infinity);', 'const lastActive = ctx.lastRealTs ?? -Infinity;', '.claude/hooks/context-autopilot.test.js'],
    ['the milestone stop check reads quoted arguments with their quotes', '.claude/hooks/jira-milestones.js', ".map((x) => x.replace(/[\"']/g, ''))", '', '.claude/hooks/jira-milestones.test.js'],
    ['the milestone stop check takes journalctl --cursor-file for a read', '.claude/hooks/jira-milestones.js', '|smart-relinquish|cursor-f)', '|smart-relinquish)', '.claude/hooks/jira-milestones.test.js'],
    ['the ready gate takes any app whose slug contains coderabbit for CodeRabbit', '.claude/scripts/coderabbit-prompt.js', "(app.id === CODERABBIT_APP_ID || app.slug === 'coderabbitai')", '/coderabbit/i.test(app.slug || "")', '.claude/scripts/coderabbit-prompt.test.js'],
    ['git-policy keeps the github.com host on a --repo selector', '.claude/hooks/check-git-policy.js', String.raw`.replace(/^(?:www\.)?github\.com\//, '')`, '', '.claude/hooks/check-git-policy.test.js table'],
    ['the sweep takes an unreadable run worktree folder for gone', '.claude/scripts/worktree.js', 'if (folderMissing(e.path)) {', 'if (!fs.existsSync(e.path)) {', '.claude/scripts/worktree.test.js sweepedges'],
    // A cloud session is only a helper the laptop starts.
    ['a cloud session gets the laptop start instead of the helper line', '.claude/hooks/session-role.js', '  if (isCloud(env)) return decideCloud(p, { env, root });\n', '', '.claude/hooks/session-role.test.js'],
    ['a cloud session merges over REST', '.claude/hooks/check-git-policy.js', "if (ctx.cloud && !ctx.sub && pulls && pulls.rest === '' && effective === 'POST') return ALLOW;", "if (ctx.cloud && !ctx.sub && pulls && pulls.rest === '' && effective === 'POST') return ALLOW;\n    if (ctx.cloud && pulls && /^\\/[^/]+\\/merge$/.test(pulls.rest)) return ALLOW;", '.claude/hooks/check-git-policy.test.js table'],
    ['a cloud session takes an Anthropic git identity', '.claude/hooks/session-role.js', "if (!id.email || ANTHROPIC.test(id.email)) return '';", "if (!id.email) return '';", '.claude/hooks/session-role.test.js'],
    // One-time codes in a Claude Code cloud session (item 2).
    ['a cloud ask is left as a prompt nobody sees', '.claude/hooks/lib/guard-core.js', "if (cloud && decision === 'ask' && !handedBack) {", 'if (false) {', '.claude/hooks/confirm-ask.test.js'],
    ['a cloud code is bound to no session', '.claude/hooks/lib/guard-core.js', '{ ...payload, conversationId: payload.sessionId }', "{ ...payload, conversationId: 'any-session' }", '.claude/hooks/confirm-ask.test.js'],
    ['a laptop session reads a confirm as a cloud one', '.claude/hooks/confirm-ask.js', "env.CLAUDE_CODE_REMOTE !== 'true' || payload.hook_event_name", 'payload.hook_event_name', '.claude/hooks/confirm-ask.test.js'],
    ['a cloud session deletes Jira issues', '.claude/hooks/check-git-policy.js', "if (ctx.cloud) return verdict('deny', `Jira deletes stay on the laptop", "if (false) return verdict('deny', `Jira deletes stay on the laptop", '.claude/hooks/check-git-policy.test.js table'],
    // The cloud session's start on the integration branch (item 7).
    ['a cloud start moves a checkout off a branch with its own commits', '.claude/hooks/session-role.js', "if (!clean || own !== '0' || localAhead !== '0') return", "if (!clean || localAhead !== '0') return", '.claude/hooks/session-role.test.js'],
    ['a cloud start moves a checkout with uncommitted changes', '.claude/hooks/session-role.js', "if (!clean || own !== '0' || localAhead !== '0') return", "if (own !== '0' || localAhead !== '0') return", '.claude/hooks/session-role.test.js'],
    // The developer's identity in a cloud session (item 5).
    ['a cloud session keeps Anthropic as its git identity', '.claude/hooks/session-role.js', '    email = applyIdentity(root, { env });', "    email = '';", '.claude/hooks/session-role.test.js'],
    ['a cloud session takes no identity from its environment', '.claude/hooks/session-role.js', 'const id = { name: env.AGENT_TOOLING_GIT_NAME, email: env.AGENT_TOOLING_GIT_EMAIL };', "const id = { name: '', email: '' };", '.claude/hooks/session-role.test.js'],
    // GitHub without GraphQL in a cloud session (item 4).
    ['a laptop opens a PR over REST', '.claude/hooks/check-git-policy.js', 'if (ctx.cloud && !ctx.sub && pulls && pulls.rest === \'\' && effective === \'POST\') return ALLOW;', "if (pulls && pulls.rest === '') return ALLOW;", '.claude/hooks/check-git-policy.test.js table'],
    ["a cloud REST create skips the PR guard's checks", '.claude/hooks/check-pr-sync.js', 'const rest = !found && core.isCloud(process.env) ? restCreate(cmd, dialects) : null;', 'const rest = null;', '.claude/hooks/check-pr-sync.test.js'],
    ['unreadable review threads deny a cloud merge outright', '.claude/hooks/check-git-policy.js', "ready.kinds.every((k) => k === 'in-progress' || k === 'unverified')", "ready.kinds.every((k) => k === 'in-progress')", '.claude/hooks/check-git-policy.test.js table'],
    ['the review helper reads unknown cloud threads as none', '.claude/scripts/coderabbit-prompt.js', 'return opened.length ? { total: opened.length, nodes: [], unverified: true } : { total: 0, nodes: [] };', 'return { total: 0, nodes: [] };', '.claude/scripts/coderabbit-prompt.test.js'],
    ['the REST translation reads a failed check run as still running', '.claude/hooks/lib/gh-rest.js', "if (['failure', 'timed_out', 'action_required', 'startup_failure', 'stale'].includes(c)) return 'fail';", '', '.claude/hooks/gh-rest.test.js'],
    ["the REST translation takes a reviewer's first verdict", '.claude/hooks/lib/gh-rest.js', 'if (r && r.user && VERDICTS.has(r.state)) latest.set(r.user.login, r.state);', 'if (r && r.user && VERDICTS.has(r.state) && !latest.has(r.user.login)) latest.set(r.user.login, r.state);', '.claude/hooks/gh-rest.test.js'],
    ['the REST translation reads one page of check runs', '.claude/hooks/lib/gh-rest.js', "check-runs?per_page=100`, paginate: true, key: 'check_runs' }", "check-runs?per_page=100`, key: 'check_runs' }", '.claude/hooks/gh-rest.test.js'],
    ['the REST translation wraps gh on a laptop', '.claude/hooks/lib/gh-rest.js', 'const wrapAsync = (gh, env = process.env) => (isCloud(env) ? (args) => runAsync(args, gh) : gh);', 'const wrapAsync = (gh) => (args) => runAsync(args, gh);', '.claude/hooks/gh-rest.test.js'],
    ['a REST merge is no Jira milestone', '.claude/hooks/jira-milestones.js', "/\\/pulls\\/\\d+\\/merge\\b/.test(words) && ", 'false && ', '.claude/hooks/jira-milestones.test.js'],
    // Every connector naming, and the connector's generic delete (item 3).
    ['executeDestructive runs unasked', '.claude/hooks/check-jira-create.js', 'if (bareName(payload.toolName) === DESTRUCTIVE) return judgeDestructive(payload, out);', '', '.claude/hooks/check-jira-create.test.js'],
    ['a cloud session deletes through the Atlassian connector', '.claude/hooks/check-jira-create.js', "if (payload.host === 'claude' && core.isCloud(env)) return out.deny(", 'if (false) return out.deny(', '.claude/hooks/check-jira-create.test.js'],
    ['any value of the cloud marker reads as a cloud','.claude/hooks/lib/guard-core.js', "env.CLAUDE_CODE_REMOTE === 'true'", 'Boolean(env.CLAUDE_CODE_REMOTE)', '.claude/hooks/check-git-policy.test.js table'],
    // Read-only checks on any box with ssm-run.js --read (the developer's yes, 2026-11-11): the script's
    // allowlist is the trust boundary, and the guard lets through only what that script will judge.
    ['ssm-run.js --read sends a check with shell syntax in it', '.claude/scripts/ssm-run.js', 'if (bad !== undefined) die(', 'if (false) die(', '.claude/scripts/ssm-run.test.js'],
    ['ssm-run.js --read sends any command', '.claude/scripts/ssm-run.js', 'if (!READ_FORMS.some(([, re]) => re.test(check))) {', 'if (false) {', '.claude/scripts/ssm-run.test.js'],
    ['ssm-run.js --read takes a check that only starts like a read-only form', '.claude/scripts/ssm-run.js', 'new RegExp(`^${words}$`)', 'new RegExp(`^${words}`)', '.claude/scripts/ssm-run.test.js'],
    ['ssm-run.js --read drops the arguments after the check', '.claude/scripts/ssm-run.js', 'if (args.length !== 1) die(', 'if (false) die(', '.claude/scripts/ssm-run.test.js'],
    ['ssm-run.js --read skips the allowlist', '.claude/scripts/ssm-run.js', 'const command = READ ? readCheck(rest) : rest[0];', 'const command = rest[0];', '.claude/scripts/ssm-run.test.js'],
    ['git-policy lets a --read call through after a runtime option', '.claude/hooks/check-git-policy.js', "if (i !== 1 || words[i + 1] !== '--read'", "if (words[i + 1] !== '--read'", '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy lets a --read call carry a word that is not plain text', '.claude/hooks/check-git-policy.js', ' || !words.slice(i + 2).every((w) => SSM_READ_WORD.test(w))', '', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy lets a --read line carry a substitution the tokenizer drops', '.claude/hooks/check-git-policy.js', " || /[$`]|[<>]\\(/.test(ctx.command || '')) return false;", " || /[<>]\\(/.test(ctx.command || '')) return false;", '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy lets a --read line carry a process substitution', '.claude/hooks/check-git-policy.js', " || /[$`]|[<>]\\(/.test(ctx.command || '')) return false;", " || /[$`]/.test(ctx.command || '')) return false;", '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy trusts an edited ssm-run.js with --read', '.claude/hooks/check-git-policy.js', "return same && (deps.lockedAsset ? deps.lockedAsset(SSM_REL) : 'unlocked') === 'match';", 'return same;', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy trusts any script named ssm-run.js with --read', '.claude/hooks/check-git-policy.js', 'return same && (deps.lockedAsset', 'return true && (deps.lockedAsset', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy asks on a --read check', '.claude/hooks/check-git-policy.js', 'if (!ctx.sub && ssmReadCheck(words, i, ctx, deps, f)) return ALLOW;', '', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy allows a --read check behind a prefix or another command', '.claude/hooks/check-git-policy.js', "if (!f || (ctx.command || '').slice(0, f.start).trim() !== '') return false;", '', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy reads a --read check\'s alias as --read', '.claude/hooks/check-git-policy.js', "(words[i + 1] === '--read' ? words[i + 2] : words[i + 1]) || ''", "words[i + 1] || ''", '.claude/hooks/check-git-policy.test.js table'],
    ['a --read check is a production milestone', '.claude/hooks/jira-milestones.js', '      if (ssm && !read && ', '      if (ssm && ', '.claude/hooks/jira-milestones.test.js'],
    // The catch-all for ssm-run.js and jira.js named in a spelling the finder never reads (judgeUnlocated).
    ['git-policy never runs the catch-all for a line the finder found nothing on', '.claude/hooks/check-git-policy.js', '  if (!found.length) return unlocated();', '  if (!found.length) return ALLOW;', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy never runs the catch-all after the calls it did find', '.claude/hooks/check-git-policy.js', '    verdicts.push(unlocated());\n', '', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy lets one located call silence every other mention (presence, not a count)', '.claude/hooks/check-git-policy.js', 'if (spec.mention.test(text) && (dialects.length', 'if (spec.mention.test(text) && !found.some((f) => f.hit && f.hit[spec.key]) && (dialects.length', '.claude/hooks/check-git-policy.test.js table'],
    ["git-policy takes a located call's whole text away, a command substitution in its arguments too", '.claude/hooks/check-git-policy.js', 'if (m) text = blank(text, f.start + m.index, f.start + m.index + m[0].length);', 'if (m) text = blank(text, f.start, f.end);', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy counts a located ssm-run.js call twice (its judge no longer marks it)', '.claude/hooks/check-git-policy.js', 'f.hit.ssm = true;', '', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy counts a located jira.js call twice (its judge no longer marks it)', '.claude/hooks/check-git-policy.js', 'f.hit.jira = true;', '', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy reads ssm-run.js in lower case only in the catch-all', '.claude/hooks/check-git-policy.js', 'mention: /ssm-run(?:\\.js)?(?![\\w.-])/i,', 'mention: /ssm-run(?:\\.js)?(?![\\w.-])/,', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy reads jira.js in lower case only in the catch-all', '.claude/hooks/check-git-policy.js', '[\\\\/]scripts[\\\\/]jira(?![\\w.-])/i,', '[\\\\/]scripts[\\\\/]jira(?![\\w.-])/,', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy misses ssm-run without its extension in the catch-all', '.claude/hooks/check-git-policy.js', 'mention: /ssm-run(?:\\.js)?(?![\\w.-])/i,', 'mention: /ssm-run\\.js(?![\\w.-])/i,', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy takes ssm-run.test.js for the script in the catch-all', '.claude/hooks/check-git-policy.js', 'mention: /ssm-run(?:\\.js)?(?![\\w.-])/i,', 'mention: /ssm-run(?:\\.js)?/i,', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy asks under Grok about an unread ssm-run.js call (the catch-all ignores the tool)', '.claude/hooks/check-git-policy.js', "if (spec.hosts && !spec.hosts.includes(deps.host)) continue;", '', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy lets a line that echoes a command substitution through the catch-all', '.claude/hooks/check-git-policy.js', "  if (/[$`]|[<>]\\(/.test(s)) return true;\n", '', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy takes every command for one that only names the script', '.claude/hooks/check-git-policy.js', String.raw`if (seg && (!NAMES_ONLY.has(first) || (/^(?:git|gh)$/.test(first) && GIT_RUNS.test(seg)))) return true;`, '', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy takes a git alias that runs a shell for a read', '.claude/hooks/check-git-policy.js', String.raw` || (/^(?:git|gh)$/.test(first) && GIT_RUNS.test(seg))`, '', '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy reads a heredoc body an interpreter runs as data', '.claude/hooks/check-git-policy.js', 'const s = INTERPRETER.test(scan(bodiesGone).masked) ? text : strip(text);', 'const s = strip(text);', '.claude/hooks/check-git-policy.test.js table'],
    ['a hand-back with the arguments cut short names no issue', '.claude/hooks/check-jira-create.js', 'const which = issue ?', 'const which = false ?', '.claude/hooks/check-jira-create.test.js'],
    ["a create's hand-back names no title", '.claude/hooks/check-jira-create.js', ': title ? ` titled', ': false ? ` titled', '.claude/hooks/check-jira-create.test.js'],
    ['a --read in the remote command makes the call a read check', '.claude/hooks/jira-milestones.js', String.raw`const read = /^(?:node(?:\.exe)?["']?\s+(?:--?\S+\s+)*)?["']?(?:\S*[\\/])?ssm-run\.js["']?\s+--read\s/.test(words);`, String.raw`const read = /ssm-run\.js["']?\s+--read\s/.test(words);`, '.claude/hooks/jira-milestones.test.js'],
    ['git-policy asks a subagent about an unread ssm-run.js call instead of handing it back', '.claude/hooks/check-git-policy.js', "return deps.host === 'claude' ? askOrHandBack(who, why) : verdict('ask', why);", "return verdict('ask', why);", '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy asks a subagent about an unread jira.js call instead of handing it back', '.claude/hooks/check-git-policy.js', ": askOrHandBack(who, 'This command names jira.js, but not", ": verdict('ask', 'This command names jira.js, but not", '.claude/hooks/check-git-policy.test.js table'],
    ['git-policy lets a cloud session ask about an unread jira.js call', '.claude/hooks/check-git-policy.js', `? verdict('deny', "Jira deletes stay on the laptop: this command names`, `? verdict('ask', "Jira deletes stay on the laptop: this command names`, '.claude/hooks/check-git-policy.test.js table'],
  ];
  // Every anchor, every shard, before any suite runs: a stale one fails in seconds, not minutes in.
  for (const [label, file, from] of guardCases) {
    if (!fs.readFileSync(path.join(ROOT, 'assets', file), 'utf8').includes(from)) throw new Error(`mutation anchor not found in ${file} (${label}): ${from.slice(0, 120)}`);
  }
  guardCases = guardCases.filter(mine);

  // ---- orchestrate-run.js (EX-766, T-run) -----------------------------------------------------------
  // Its gates: the verifier's plan-check match, the hand-back wrapper, the empty check set, the task cap,
  // and the rules that keep review findings and post-review commits from being lost.
  orCases = [
    ['the verifier may skip a plan check', 'const missing = target.checks.filter((c) => !ranFromPlan.has(asRun(c, target.worktree)));', 'const missing = [];'],
    ["an agent's hand-backs never reach the run's list", 'if (r && Array.isArray(r.handBacks)) for (const h of r.handBacks) handBacks.push(', 'if (false) for (const h of r.handBacks) handBacks.push('],
    ['an empty check set passes', 'if (!cmds.length) {', 'if (false) {'],
    ['a build run takes any number of tasks', 'if (A.tasks.length > MAX_TASKS) bad(', 'if (false) bad('],
    ['a relaunch takes a stripped report', "if (!Array.isArray(r.unresolved) || typeof r.prFragment !== 'string' || !(r.reviewedSha === null || isSha(r.reviewedSha))) {", 'if (false) {'],
    ['review findings are stored only once the review loop ends', 'let rv = await reviewRound(t, S, r, lenses, [], acc.round, span);\n  keep(rv);', 'let rv = await reviewRound(t, S, r, lenses, [], acc.round, span);'],
    ["a lens that cannot re-review drops its earlier blocking findings", 'for (const f of previous.filter((x) => x.lens === lens)) res.advice[lens].push(', 'for (const f of []) res.advice[lens].push('],
    ['commits made after the review go unreviewed', 'const owed = owedReview(t, S, acc, sha);', 'const owed = null;'],
    ['what lands gets no review', 'let rv = await reviewRound(it, S, summary(sha), lenses, [], 0, { from: null });', "let rv = { stop: '', blocking: [], advice: { correctness: [], risk: [] }, missed: {}, reported: [] };"],
    ['the integrator merges onto a branch it never checked is fresh', '0. Before any merge, git rev-list --count ${INT.into}..HEAD must print 0', '0. Merge on top of what the branch holds'],
    ['a lane waiting on a hand-back still gets its partial set verified', 'if (waiting.length && !A.integratePartial) {', 'if (false) {'],
    ['a saved verification is trusted whatever the tip check found', "if (v && !blockingOf(v).length && sameSha(v.headSha, prior.headSha) && v.clean === true) {", 'if (v) {'],
    ['a plan check that skipped counts as run', "c.source === 'plan' && !skipped(c)", "c.source === 'plan'"],
    ['a skip counts only at the start of the summary', '/(?<!\\d\\s*)\\bskipped\\b|', '/^\\s*skipped\\b|'],
    ['a doubly wrapped plan check counts as not run', 'while (suite.test(c)) c = c.replace(suite, \'\');', 'c = c.replace(suite, \'\');'],
    ['a relayed developer message reaches agents as an instruction', 'prompt = `${prompt}\\n\\n${RELAYED}`;', ''],
    ['a relative plan file is taken', 'if (A.planFile !== undefined && !isAbs(A.planFile)) bad(', 'if (false) bad('],
    ['a saved integration is reused under other checks', 'if (sameLanes && !(Array.isArray(saved.checks) && sameSet(saved.checks, target().checks))) {', 'if (false) {'],
    ['a verified integration saves no checks', 'checks: target().checks, unresolved: unresolved || [] }', 'unresolved: unresolved || [] }'],
    ['a blocking hand-back from the review of what lands leaves it verified', 'return result(sha, false, rv.stop, verdict.checksRun, uniq(unresolved));', "return result(sha, true, '', verdict.checksRun, uniq(unresolved));"],
    ['a plan check whose suite lock stayed busy counts as run', String.raw`|\block busy\b/i`, '/i'],
  ];
  const orText = fs.readFileSync(OR_SCRIPT, 'utf8');
  for (const [label, from] of orCases) if (!orText.includes(from)) throw new Error(`mutation anchor not found in orchestrate-run.js (${label}): ${from.slice(0, 120)}`);
  orCases = orCases.filter(mine);

  // ---- lib/config.js: what a repo.json script may pre-approve (test/config.test.js) -----------------
  // Each case loosens a copy of the validation; the small config suite must go red on it.
  libCases = [
    ['a script prefix may end at a placeholder (npx tsx <file>)', "if ((words[pw.length] || '').startsWith('<')) return", 'if (false) return'],
    ['a script prefix may end on a launcher (npm run, cmd /c)', 'if (LAUNCHERS.includes(last', 'if (false && LAUNCHERS.includes(last'],
    ['a script prefix may carry a wildcard or a quote', 'const odd = pw.find((w) => !PREFIX_WORD.test(w));', 'const odd = null;'],
    ['a script prefix may name a file outside the repo', "const away = pw.find((w) => w.includes('..')", "const away = null && pw.find((w) => w.includes('..')"],
    ['a script prefix may overlap what every tool asks before', 'const asked = askPrefixes(cfg).map(canonical).find(', 'const asked = [].find('],
    // Both the prefix and its unwrapped command are compared in their canonical spelling.
    ['a script prefix is compared with what every tool asks before as spelled (./, .exe, //)', ' = canonical(', ' = String('],
    ['a script prefix may run ssm-run.js on a production box through another launcher', 'if (ssm !== -1) return', 'if (false) return'],
    ['a wrapped asked command may be pre-approved (env aws ssm send-command)', 'const inner = canonical(scriptPrefix(unwrapped(command)));', 'const inner = prefix;'],
    ["timeout's duration is read as the wrapped command (timeout 30 aws ssm send-command)", "if (w === 'timeout' && i < words.length) i++; // its duration", ''],
    ['ec2.region may hold a shell command (the doctor runs it on Windows)', "(typeof e.region !== 'string' || !AWS_REGION.test(e.region))", "typeof e.region !== 'string'"],
    // The defaults a repo.json may leave out, and the unknown keys it refuses (add-a-repo).
    ['the smallest repo.json is judged without its defaults', 'const cfg = withDefaults(raw);', 'const cfg = raw;'],
    ['"mcp": {} gets no server list (it crashed the generator)', 'if (obj(out.mcp) && out.mcp.servers === undefined) out.mcp = { ...out.mcp, servers: [] };', ''],
    ['an unknown key in mcp is let through', "for (const k of Object.keys(cfg.mcp)) if (k !== 'servers')", "for (const k of []) if (k !== 'servers')"],
    ['an unknown key in ec2 is let through', 'for (const k of Object.keys(e)) if (!EC2_KEYS.includes(k))', 'for (const k of []) if (!EC2_KEYS.includes(k))'],
    ['an unknown key in an ec2 target is let through', 'for (const k of Object.keys(t)) if (!TARGET_KEYS.includes(k))', 'for (const k of []) if (!TARGET_KEYS.includes(k))'],
    ["a target's region may hold a shell command", "(typeof t.region !== 'string' || !AWS_REGION.test(t.region))", "typeof t.region !== 'string'"],
  ];
  // ---- test/surface-parity.test.js: the terminal and the desktop app behave the same ----------------
  parityCases = [
    ['a hook branches on the entrypoint', 'assets/.claude/hooks/check-jira-create.js', "const TOOL = 'createJiraIssue';", "const TOOL = process.env.CLAUDE_CODE_ENTRYPOINT === 'cli' ? 'createJiraIssue' : 'createJiraIssue';"],
    ['the Jira create matcher is narrowed to one server name', 'catalog/guards.json', '.*__(createJiraIssue|editJiraIssue|transitionJiraIssue|addCommentToJiraIssue|addOrEditJiraIssueComment|executeDestructive|executeWrite)$', 'mcp__atlassian__(createJiraIssue|editJiraIssue|transitionJiraIssue|addCommentToJiraIssue|addOrEditJiraIssueComment|executeDestructive)'],
    ["the Jira guard stops hearing the connector's executeDestructive", 'catalog/guards.json', '|executeDestructive|executeWrite)$', '|executeWrite)$'],
    ["the Jira guard stops hearing the connector's executeWrite", 'catalog/guards.json', '|executeDestructive|executeWrite)$', '|executeDestructive)$'],
    ["the milestone matcher stops hearing the connector's executeWrite", 'catalog/guards.json', '|searchJiraIssuesUsingJql|executeWrite)$', '|searchJiraIssuesUsingJql)$'],
    ['the connector names lose the pre-approved reads', 'adapters/claude.js', '[r.server, ...(r.connectors || [])]', '[r.server]'],
    ["the cloud's Atlassian connector name is dropped", 'catalog/mcp-servers.json', '"connectors": ["claude_ai_Atlassian_MCP", "Atlassian_MCP"]', '"connectors": ["claude_ai_Atlassian_MCP"]'],
    ["the milestone matcher loses the connector's comment tool", 'catalog/guards.json', 'addOrEditJiraIssueComment|editJiraIssue|createJiraIssue|', 'editJiraIssue|createJiraIssue|'],
    ['a hook event no live check covers is registered', 'catalog/guards.json', '"PostCompact":', '"Notification":'],
    ['the /mcp equivalent is deleted', 'blocks/bug-workflow.md', ' in the terminal, Settings > Connectors in the desktop app', ''],
    ['the /workflows equivalent is deleted', 'blocks/agents-policy.md', " in the terminal; the desktop app's Tasks pane does", ''],
    ['the /add-dir equivalent is deleted', 'assets/.claude/skills/orchestrate/SKILL.md', ' in the terminal, "+ > Add folder" in the desktop app, if not', ' if not'],
    ["a doctor message names /config with no app equivalent", 'lib/doctor.js', "(or switch Auto-compact on in /config; desktop app: Settings > Claude Code).", "(or switch Auto-compact on in /config)."],
  ];
  parityCases = parityCases.filter(mine);
  for (const [label, from] of libCases) if (!CONFIG_TEXT.includes(from)) throw new Error(`mutation anchor not found in lib/config.js (${label}): ${from.slice(0, 120)}`);
  libCases = libCases.filter(mine);
} catch (e) {
  removeAll();
  throw e;
}

// The guard cases, a few at a time: each one is a whole suite run, and one after another they
// outgrew the 10-minute limit test/run.js gives a test file. Every case has its own copy.
(async () => {
  try {
    const status = new Array(guardCases.length);
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.max(1, Math.min(4, os.cpus().length)) }, async () => {
        while (next < guardCases.length) {
          const k = next++;
          const [, file, from, to, suite] = guardCases[k];
          const dir = tmpdir('mutation-guard');
          cleanup.push(dir);
          fs.cpSync(path.join(ROOT, 'assets', '.claude'), path.join(dir, '.claude'), { recursive: true });
          mutate(path.join(dir, file), from, to);
          status[k] = await runSuite(dir, suite);
        }
      }),
    );
    guardCases.forEach(([label, , , , suite], k) => t.check(status[k] !== 0 && status[k] !== SPAWN_FAILED, `${path.basename(suite)} goes red when ${label}${status[k] === SPAWN_FAILED ? ' (the suite never ran)' : ''}`));
    // orchestrate-run.js: each case breaks a copy of the script, and the toolkit's suite runs on it.
    const orSuite = path.join(ROOT, 'test', 'orchestrate-run.test.js');
    const orStatus = await Promise.all(orCases.map(([, from, to]) => {
      const dir = tmpdir('mutation-or');
      cleanup.push(dir);
      const copy = path.join(dir, 'orchestrate-run.js');
      fs.copyFileSync(OR_SCRIPT, copy);
      mutate(copy, from, to);
      return new Promise((resolve) => {
        const p = spawn(process.execPath, [orSuite], { cwd: dir, stdio: 'ignore', windowsHide: true, env: { ...process.env, ORCHESTRATE_RUN_SCRIPT: copy } });
        const timer = setTimeout(() => {
          p.kill();
          resolve(null);
        }, 300000);
        p.on('error', () => {
          clearTimeout(timer);
          resolve(SPAWN_FAILED);
        });
        p.on('close', (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
    }));
    orCases.forEach(([label], k) => t.check(orStatus[k] !== 0 && orStatus[k] !== SPAWN_FAILED, `orchestrate-run.test.js goes red when ${label}${orStatus[k] === SPAWN_FAILED ? ' (the suite never ran)' : ''}`));
    // lib/config.js: the unmutated copy passes first (so a red run is the mutation's), then each case.
    const cfgSuite = path.join(ROOT, 'test', 'config.test.js');
    const runConfig = (from, to) => {
      const dir = tmpdir('mutation-lib');
      cleanup.push(dir);
      for (const f of ['config.js', 'fsutil.js']) fs.copyFileSync(path.join(ROOT, 'lib', f), path.join(dir, f));
      if (from) mutate(path.join(dir, 'config.js'), from, to);
      return new Promise((resolve) => {
        const p = spawn(process.execPath, [cfgSuite], { cwd: ROOT, stdio: 'ignore', windowsHide: true, env: { ...process.env, TOOLKIT_CONFIG_LIB: path.join(dir, 'config.js') } });
        p.on('error', () => resolve(SPAWN_FAILED));
        p.on('close', (code) => resolve(code));
      });
    };
    if (libCases.length) t.check((await runConfig()) === 0, 'test/config.test.js passes on an unmutated copy of lib/config.js');
    const libStatus = await Promise.all(libCases.map(([, from, to]) => runConfig(from, to)));
    libCases.forEach(([label], k) => t.check(libStatus[k] !== 0 && libStatus[k] !== SPAWN_FAILED, `config.test.js goes red when ${label}${libStatus[k] === SPAWN_FAILED ? ' (the suite never ran)' : ''}`));
    // test/surface-parity.test.js: it runs against a copy of the toolkit with one case broken.
    const parityCopy = (file, from, to) => {
      const dir = tmpdir('mutation-parity');
      cleanup.push(dir);
      for (const d of ['adapters', 'assets', 'blocks', 'catalog', 'docs', 'lib', 'templates']) fs.cpSync(path.join(ROOT, d), path.join(dir, d), { recursive: true });
      for (const f of ['README.md', 'sync.js', 'package.json']) fs.copyFileSync(path.join(ROOT, f), path.join(dir, f));
      fs.mkdirSync(path.join(dir, 'test'));
      fs.cpSync(path.join(ROOT, 'test', 'fixtures'), path.join(dir, 'test', 'fixtures'), { recursive: true });
      for (const f of ['helpers.js', 'surface-parity.test.js']) fs.copyFileSync(path.join(ROOT, 'test', f), path.join(dir, 'test', f));
      if (file) mutate(path.join(dir, file), from, to);
      return runSuite(dir, 'test/surface-parity.test.js');
    };
    if (parityCases.length) t.check((await parityCopy()) === 0, 'test/surface-parity.test.js passes on an unmutated copy of the toolkit');
    const parityStatus = await Promise.all(parityCases.map(([, file, from, to]) => parityCopy(file, from, to)));
    parityCases.forEach(([label], k) => t.check(parityStatus[k] !== 0 && parityStatus[k] !== SPAWN_FAILED, `surface-parity.test.js goes red when ${label}${parityStatus[k] === SPAWN_FAILED ? ' (the suite never ran)' : ''}`));
  } finally {
    removeAll();
  }
  t.done();
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
