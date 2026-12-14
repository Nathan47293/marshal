#!/usr/bin/env node
// Surface parity: the toolkit works the same in the terminal and in the Claude desktop app (reference,
// "What each surface loads"). No CI can run the desktop app, so this suite pins what a test can pin:
//   1. every hook event the toolkit registers is one that fired in the app (live check, 2026-10-28);
//   2. every connector matcher catches all three tool-name shapes (the .mcp.json server, the claude.ai
//      connector, and the app's uuid-named connector);
//   3. the guards give byte-identical output under the terminal's and the app's entrypoint, and no
//      hook branches on the entrypoint at all;
//   4. no slash command is written without its desktop-app equivalent beside it.
// test/mutation.test.js breaks a copy of the toolkit (TOOLKIT_ROOT is where this suite looks, the
// repo by default) and requires this suite to go red.

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { counter, fixtureRepo } = require('./helpers.js');

const ROOT = process.env.TOOLKIT_ROOT || path.resolve(__dirname, '..');
const render = require(path.join(ROOT, 'lib', 'render.js'));
const t = counter('surface-parity');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function walk(dir, keep, out = []) {
  for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) walk(rel, keep, out);
    else if (keep(rel)) out.push(rel);
  }
  return out;
}

// ---- 1. Events ----------------------------------------------------------------------------------------
// Every event below fired in the desktop app (2.1.309) on 2026-10-28 and in the terminal. Add an event
// only after a live check in both, and record it in the reference's surface table.
const SURFACE_EVENTS = new Set(['PreToolUse', 'PostToolUse', 'UserPromptSubmit', 'Stop', 'PreCompact', 'PostCompact', 'SessionStart']);
const plan = render.plan(render.toolContext(ROOT), path.join(ROOT, 'test', 'fixtures', 'two-tier'));
const settings = JSON.parse(plan.generated.find((g) => g.path === '.claude/settings.json').content);
for (const event of Object.keys(settings.hooks)) t.check(SURFACE_EVENTS.has(event), `the registered hook event ${event} is one that fired in both surfaces`);
t.check(Object.keys(settings.hooks).length >= 6, 'the events were read from the generated settings');

// ---- 2. Connector matchers ----------------------------------------------------------------------------
// Two distinct connector uuids: the app names a connector by its own id, which differs per install.
const UUIDS = ['8b0cf684-cf74-4d9e-9a66-b8369ea3711a', '5f2a9c1e-7d3b-4e86-9a0c-1b2d3e4f5a6b'];
// The .mcp.json server, the claude.ai connector in the terminal, the same connector in a cloud session
// (named without the claude_ai_ prefix there: the probe of 2026-11-04) and the app's uuids.
const SHAPES = (tool) => [`mcp__atlassian__${tool}`, `mcp__claude_ai_Atlassian_MCP__${tool}`, `mcp__Atlassian_MCP__${tool}`, ...UUIDS.map((u) => `mcp__${u}__${tool}`)];
const matchers = (event, hook) => Object.entries(settings.hooks[event] || {}).map(([, g]) => g).filter((g) => (g.hooks || []).some((h) => (h.command || '').includes(hook))).map((g) => new RegExp(`^(?:${g.matcher})$`));
{
  const create = matchers('PreToolUse', 'check-jira-create.js');
  t.check(create.length === 1, 'the Jira create guard has one matcher');
  for (const name of SHAPES('createJiraIssue')) t.check(create.some((m) => m.test(name)), `the Jira create guard hears ${name}`);
  const sql = matchers('PreToolUse', 'check-destructive-sql.js');
  for (const name of SHAPES('executeDestructive')) t.check(create.some((m) => m.test(name)), `the Jira guard hears ${name}`);
  for (const name of SHAPES('executeWrite')) t.check(create.some((m) => m.test(name)), `the Jira guard hears ${name} (a Jira write through the generic write is handed back from a subagent)`);
  for (const server of ['supabase', 'claude_ai_Supabase', 'Supabase', ...UUIDS]) t.check(sql.some((m) => m.test(`mcp__${server}__execute_sql`)), `the SQL guard hears execute_sql on mcp__${server}__`);
  // The pre-approved reads and SQL calls carry over to the claude.ai connectors' names (the uuid the
  // desktop app gives a connector differs per install, so it cannot be listed).
  const allow = new Set(settings.permissions.allow);
  for (const server of ['atlassian', 'claude_ai_Atlassian_MCP', 'Atlassian_MCP']) t.check(allow.has(`mcp__${server}__getJiraIssue`) && allow.has(`mcp__${server}__searchJiraIssuesUsingJql`), `the Jira reads run unasked on mcp__${server}__`);
  for (const server of ['supabase', 'claude_ai_Supabase', 'Supabase']) t.check(allow.has(`mcp__${server}__execute_sql`) && allow.has(`mcp__${server}__list_tables`), `the SQL tools (behind the guard) and the reads run unasked on mcp__${server}__`);
  for (const server of ['atlassian', 'claude_ai_Atlassian_MCP', 'Atlassian_MCP']) t.check(['createJiraIssue', 'editJiraIssue', 'transitionJiraIssue', 'addCommentToJiraIssue', 'addOrEditJiraIssueComment'].every((tool) => allow.has(`mcp__${server}__${tool}`)), `the Jira writes run unasked on mcp__${server}__ (the create guard still judges each create)`);
  t.check(![...allow].some((a) => /__(executeDestructive|executeWrite|executeRead|deploy_edge_function|\w*[Cc]onfluence\w*|slack_send_message|slack_schedule_message|merge_pull_request|resolve_review_thread|add_reply_to_pull_request_comment|create_pull_request|push_files|delete_file|outlook_\w*delete\w*|outlook_respond_to_event)$/.test(a)), 'nothing that deletes, sends, merges, resolves, posts or edits Confluence is pre-approved under any name (and no generic Atlassian write, which passes the create guard)');
  const milestones = matchers('PostToolUse', 'jira-milestones.js');
  t.check(!milestones.some((m) => m.test('ExitPlanMode')), 'the milestone hook does not hear an approved plan (ExitPlanMode)');
  for (const tool of ['transitionJiraIssue', 'addCommentToJiraIssue', 'addOrEditJiraIssueComment', 'editJiraIssue', 'createJiraIssue', 'searchJiraIssuesUsingJql', 'executeWrite']) {
    for (const name of SHAPES(tool)) t.check(milestones.some((m) => m.test(name)), `the milestone hook hears ${name}`);
  }
}

// ---- 3. The same output in both surfaces --------------------------------------------------------------
// No hook may look at the entrypoint, and a sample of real payloads gives the same bytes under both.
for (const rel of walk('assets/.claude', (f) => f.endsWith('.js') && !f.endsWith('.test.js'))) {
  t.check(!/CLAUDE_CODE_ENTRYPOINT/.test(read(`assets/${rel.slice('assets/'.length)}`)), `${rel} does not branch on the entrypoint`);
}
{
  const sql = 'DROP TABLE clients';
  const payloads = [
    ['check-git-policy.js', { tool_name: 'Bash', tool_input: { command: 'gh pr merge 1 --admin' } }],
    ['check-git-policy.js', { tool_name: 'Bash', tool_input: { command: 'git push --force origin main' } }],
    ['check-git-policy.js', { tool_name: 'Bash', tool_input: { command: 'node .claude/scripts/ssm-run.js prod "uptime"' } }],
    ['check-destructive-sql.js', { tool_name: 'mcp__supabase__execute_sql', tool_input: { query: sql } }],
    ['check-destructive-sql.js', { tool_name: 'mcp__8b0cf684-cf74-4d9e-9a66-b8369ea3711a__execute_sql', tool_input: { query: sql } }],
    ['check-jira-create.js', { tool_name: 'mcp__8b0cf684-cf74-4d9e-9a66-b8369ea3711a__createJiraIssue', tool_input: { cloudId: 'x', projectKey: 'EX', summary: 'A task', issueType: 'Task' } }],
    ['check-pr-sync.js', { tool_name: 'Bash', tool_input: { command: 'gh pr create --base main --title x --body y' } }],
    ['check-open-tasks.js', { hook_event_name: 'Stop' }],
  ];
  let sawAnswer = false;
  for (const [hook, payload] of payloads) {
    // A fresh repo per run: a hook may keep state (the open-tasks check pushes once per stop).
    const run = (entrypoint) => {
      const repo = fixtureRepo('two-tier', 'parity');
      const env = { ...process.env, CLAUDE_PROJECT_DIR: repo, CLAUDE_CODE_ENTRYPOINT: entrypoint };
      const input = JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'parity', transcript_path: path.join(repo, 't.jsonl'), cwd: repo, ...payload });
      const r = spawnSync(process.execPath, [path.join(ROOT, 'assets', '.claude', 'hooks', hook)], { cwd: repo, env, input, encoding: 'utf8', timeout: 60000 });
      fs.rmSync(repo, { recursive: true, force: true });
      return { status: r.status, stdout: r.stdout.split(repo).join('<repo>'), stderr: r.stderr.split(repo).join('<repo>') };
    };
    const cli = run('cli');
    const app = run('claude-desktop');
    t.check(cli.status === app.status && cli.stdout === app.stdout && cli.stderr === app.stderr, `${hook} answers the same in the terminal and the app (${JSON.stringify(payload.tool_input || payload.hook_event_name).slice(0, 60)})`);
    if (cli.stdout.trim()) sawAnswer = true;
  }
  t.check(sawAnswer, 'the sample payloads made at least one guard answer (the comparison compares something)');
}

// ---- 4. Slash commands --------------------------------------------------------------------------------
// A slash command the desktop app lacks must be written with its app equivalent in the same passage:
// /mcp (Settings > Connectors), /add-dir ("+ > Add folder"), /workflows (the Tasks pane), /config
// (Settings > Claude Code), /permissions and /hooks (Settings > Claude Code).
const SLASH = /(^|[\s(`"'*|])\/(mcp|add-dir|workflows|config|permissions|hooks)(?![\w./-])/g;
// Each command's own equivalent, near that command (not any equivalent near any command).
const EQUIVALENT = {
  mcp: /Settings > Connectors/i,
  'add-dir': /"\+ > Add folder"/i,
  workflows: /Tasks pane/i,
  config: /Settings > Claude Code/i,
  permissions: /Settings > Claude Code/i,
  hooks: /Settings > Claude Code/i,
};
const SCAN = [
  'README.md',
  ...walk('docs', (f) => f.endsWith('.md')),
  ...walk('blocks', (f) => f.endsWith('.md')),
  ...walk('templates', (f) => f.endsWith('.md')),
  ...walk('lib', (f) => f.endsWith('.js')),
  ...walk('adapters', (f) => f.endsWith('.js')),
  ...walk('assets/.claude', (f) => /\.(md|js)$/.test(f) && !f.endsWith('.test.js')),
];
let found = 0;
for (const rel of SCAN) {
  const text = read(rel);
  for (const m of text.matchAll(SLASH)) {
    found++;
    const at = m.index + m[1].length;
    const passage = text.slice(Math.max(0, at - 100), at + 260);
    t.check(EQUIVALENT[m[2]].test(passage), `${rel}: /${m[2]} is written with its desktop-app equivalent (${JSON.stringify(text.slice(at, at + 50))})`);
  }
}
t.check(found >= 8, `the scan found the slash commands (${found})`);

t.done();
