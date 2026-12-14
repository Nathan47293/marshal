#!/usr/bin/env node
// Offline tests for jira.js. Vendored by Marshal's sync.js; run directly (CI runs it through
// run-tests.js):
//   node .claude/scripts/jira.test.js
//
// No case ever reaches a real Jira. The behaviour runs in-process against a stub transport that
// records every request; the credentials are a fake file in a temp home; the site is one that does
// not exist (marshal-no-such-site.atlassian.net, project ZZTEST); and the spawned cases stop
// before any request. Every line jira.js prints is kept, and none may hold the token, plain or as
// the base64 of its Basic auth header.

'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');
const jira = require('./jira.js');

const SCRIPT = path.join(__dirname, 'jira.js');
let pass = 0;
let total = 0;
const check = (cond, msg) => {
  total++;
  assert.ok(cond, msg);
  pass++;
};

const SITE = 'https://marshal-no-such-site.atlassian.net';
const HOST = 'marshal-no-such-site.atlassian.net';
const EMAIL = 'dev@example.invalid';
const FAKE_TOKEN = 'zq7FakeTok-never-a-real-token';
const BASIC = Buffer.from(`${EMAIL}:${FAKE_TOKEN}`).toString('base64');
const ME = 'acc-me';
const SECRET_ENV = ['JIRA_API_TOKEN', 'ATLASSIAN_API_TOKEN', 'JIRA_TOKEN', 'JIRA_EMAIL'];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jira-js-'));
const printed = [];
(async () => {
  try {
    const repoWith = (name, jiraCfg) => {
      const dir = path.join(tmp, name);
      fs.mkdirSync(path.join(dir, '.agent-tooling'), { recursive: true });
      spawnSync('git', ['init', '-q', dir]);
      if (jiraCfg !== undefined) fs.writeFileSync(path.join(dir, '.agent-tooling', 'repo.json'), JSON.stringify({ schemaVersion: 1, branches: { production: 'main' }, jira: jiraCfg }));
      return dir;
    };
    const REPO = repoWith('repo', { projectKey: 'ZZTEST', site: SITE, sprintField: 'customfield_10020' });
    const BARE = repoWith('bare'); // no repo.json at all
    const homeWith = (name, content) => {
      const dir = path.join(tmp, 'homes', name);
      fs.mkdirSync(path.join(dir, '.agent-tooling', 'credentials'), { recursive: true });
      if (content !== undefined) {
        const file = jira.credentialsPath(dir);
        fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
        fs.chmodSync(file, 0o600);
      }
      return dir;
    };
    const HOME = homeWith('ok', { email: EMAIL, token: FAKE_TOKEN });
    const EMPTY = homeWith('empty');

    // A stub Jira: answers by method and path, and records every request.
    const issue = (summary, { reporter = ME, subtasks = [] } = {}) => ({ summary, issuetype: { name: 'Task' }, reporter: reporter ? { accountId: reporter, displayName: reporter === ME ? 'Me' : 'A teammate' } : null, subtasks: subtasks.map((key) => ({ key })) });
    // moved: { <key asked for>: <key Jira answers with> }, as for an issue moved since.
    const stubJira = ({ issues = {}, myself = 200, deleteStatus = {}, moved = {} } = {}) => {
      const requests = [];
      const request = async ({ method, url, headers }) => {
        requests.push({ method, url, headers });
        const u = new URL(url);
        if (u.pathname === '/rest/api/3/myself') return myself === 200 ? { status: 200, json: { accountId: ME, displayName: 'Me' } } : { status: myself, json: { errorMessages: ['Not logged in.'] } };
        const m = /^\/rest\/api\/3\/issue\/([^/]+)$/.exec(u.pathname);
        if (m && method === 'GET') return issues[m[1]] ? { status: 200, json: { key: m[1] in moved ? moved[m[1]] : m[1], fields: issues[m[1]] } } : { status: 404, json: { errorMessages: ['Issue does not exist or you do not have permission to see it.'] } };
        if (m && method === 'DELETE') {
          const s = deleteStatus[m[1]] || 204;
          if (s === 'network') throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
          return { status: s, json: s === 204 ? null : { errorMessages: [`Refused with ${s}.`] } };
        }
        return { status: 404, json: null };
      };
      return { request, requests };
    };
    const go = async (argv, { stub = stubJira(), cwd = REPO, home = HOME, execArgv = [], env = {} } = {}) => {
      const out = [];
      const err = [];
      const code = await jira.run(argv, { cwd, home, request: stub.request, execArgv, env, platform: process.platform, out: (s) => out.push(s), err: (s) => err.push(s) });
      printed.push(...out, ...err);
      return { code, out: out.join('\n'), err: err.join('\n'), requests: stub.requests, deletes: stub.requests.filter((r) => r.method === 'DELETE') };
    };
    const refused = async (argv, says, label, opts) => {
      const r = await go(argv, opts);
      check(r.code === 1 && r.err.includes(says) && r.requests.length === 0, `${label}: refused, saying ${JSON.stringify(says)}, before any request (got ${r.code}, ${JSON.stringify(r.err.slice(0, 200))}, ${r.requests.length} requests)`);
      return r;
    };

    // ---- Arguments ----
    await refused([], 'Usage', 'no arguments');
    let r = await go(['--help']);
    check(r.code === 0 && r.out.includes('Usage') && r.out.includes('jira.js search "<jql>" [--max <n>]') && r.requests.length === 0, '--help prints the usage, the search included, and exits 0');
    await refused(['delete'], 'Name the issues', 'no keys');
    await refused(['delete', '../x'], 'Not Jira issue keys', 'a path for a key');
    await refused(['delete', 'zztest-1'], 'Not Jira issue keys', 'a key in lower case');
    await refused(['delete', 'OTHER-1'], 'ZZTEST', 'a key outside repo.json jira.projectKey');
    await refused(['delete', ...Array.from({ length: 21 }, (_, i) => `ZZTEST-${i + 1}`)], 'At most 20', 'more than 20 keys');
    await refused(['delete', '--force', 'ZZTEST-1'], 'Unknown option', 'an unknown option');
    await refused(['remove', 'ZZTEST-1'], 'Unknown command', 'an unknown command');

    // ---- Credentials: one file, in the named home folder, never an environment variable ----
    r = await refused(['delete', 'ZZTEST-1'], jira.credentialsPath(EMPTY), 'no credentials file', { home: EMPTY });
    check(r.err.includes('"email"') && r.err.includes('"token"') && r.err.includes('"site"'), 'no credentials file: the message gives the format');
    await refused(['delete', 'ZZTEST-1'], 'not valid JSON', 'a malformed file', { home: homeWith('malformed', `${FAKE_TOKEN} {`) });
    await refused(['delete', 'ZZTEST-1'], '"email" must be', 'no email', { home: homeWith('no-email', { token: FAKE_TOKEN }) });
    await refused(['delete', 'ZZTEST-1'], '"token" must be', 'no token', { home: homeWith('no-token', { email: EMAIL }) });
    await refused(['delete', 'ZZTEST-1'], 'keys other than', 'an unknown key, never echoed', { home: homeWith('extra', { email: EMAIL, token: FAKE_TOKEN, [FAKE_TOKEN]: 1 }) });
    await refused(['delete', 'ZZTEST-1'], '"site" must be', 'a credentials site that is not Atlassian', { home: homeWith('bad-site', { email: EMAIL, token: FAKE_TOKEN, site: 'https://evil.example' }), cwd: BARE });
    if (process.platform !== 'win32') {
      const loose = homeWith('loose', { email: EMAIL, token: FAKE_TOKEN });
      fs.chmodSync(jira.credentialsPath(loose), 0o640);
      await refused(['delete', 'ZZTEST-1'], 'other users', 'a file others can read', { home: loose });
    }
    const savedEnv = Object.fromEntries(SECRET_ENV.map((k) => [k, process.env[k]]));
    Object.assign(process.env, { JIRA_API_TOKEN: FAKE_TOKEN, ATLASSIAN_API_TOKEN: FAKE_TOKEN, JIRA_TOKEN: FAKE_TOKEN, JIRA_EMAIL: EMAIL });
    try {
      await refused(['delete', 'ZZTEST-1'], 'does not exist', 'a token in the environment is never read', { home: EMPTY, env: { ...process.env } });
    } finally {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    const ok = jira.checkCredentials(HOME);
    check(ok.ok && ok.path === jira.credentialsPath(HOME) && ok.problems.length === 0 && !JSON.stringify(ok).includes(FAKE_TOKEN), `checkCredentials: a good file is ok, and the token is not in the answer (${JSON.stringify(ok).slice(0, 160)})`);
    const missing = jira.checkCredentials(EMPTY);
    check(!missing.ok && missing.problems.join().includes('does not exist'), 'checkCredentials: a missing file is reported');

    // ---- The site: repo.json's wins, then the credentials file's; only https://<name>.atlassian.net ----
    const own = { issues: { 'ZZTEST-1': issue('Fix the login page') } };
    let stub = stubJira(own);
    r = await go(['delete', 'ZZTEST-1'], { stub, home: homeWith('other-site', { email: EMAIL, token: FAKE_TOKEN, site: 'https://another-site.atlassian.net' }) });
    check(r.code === 0 && r.requests.every((q) => new URL(q.url).host === HOST), "the site: repo.json's jira.site wins over the credentials file's");
    stub = stubJira(own);
    r = await go(['delete', 'ZZTEST-1'], { stub, cwd: BARE, home: homeWith('with-site', { email: EMAIL, token: FAKE_TOKEN, site: `${SITE}/` }) });
    check(r.code === 0 && r.requests.length && r.requests.every((q) => q.url.startsWith(`${SITE}/rest/api/3/`)), `the site: the credentials file's, when repo.json sets none (${r.err})`);
    await refused(['delete', 'ZZTEST-1'], 'No Jira site', 'no site anywhere', { cwd: BARE });
    for (const bad of ['http://marshal-no-such-site.atlassian.net', 'https://example.com', 'https://x.atlassian.net.evil.example', 'https://atlassian.net', 'https://a.b.atlassian.net', 'https://user@x.atlassian.net', 'https://x.atlassian.net:8443', 'https://x.atlassian.net/jira', 'https://x.atlassian.net?x=1']) {
      await refused(['delete', 'ZZTEST-1'], 'must be https://<name>.atlassian.net', `the site ${bad}`, { cwd: repoWith(`site-${Buffer.from(bad).toString('hex').slice(0, 24)}`, { projectKey: 'ZZTEST', site: bad }) });
    }
    const brokenRepo = repoWith('broken');
    fs.writeFileSync(path.join(brokenRepo, '.agent-tooling', 'repo.json'), '{ broken');
    await refused(['delete', 'ZZTEST-1'], 'Cannot read this repo', 'a broken repo.json', { cwd: brokenRepo });

    // ---- As a module: no named home, no credentials (not even the process's own home) ----
    const savedHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    process.env.HOME = HOME;
    process.env.USERPROFILE = HOME;
    try {
      await refused(['delete', 'ZZTEST-1'], 'home folder', 'a module call that names no home', { home: null, stub: stubJira(own) });
    } finally {
      for (const [k, v] of Object.entries(savedHome)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    // ...and nothing loaded into the process, nor a debugger.
    await refused(['delete', 'ZZTEST-1'], '--require', 'a --require', { execArgv: ['--require', 'x.js'], stub: stubJira(own) });
    await refused(['delete', 'ZZTEST-1'], '--inspect', 'a --inspect in NODE_OPTIONS', { env: { NODE_OPTIONS: '--max-old-space-size=100 --inspect' }, stub: stubJira(own) });
    await refused(['delete', 'ZZTEST-1'], '--import=', 'an --import=', { execArgv: ['--import=./x.mjs'], stub: stubJira(own) });
    r = await go(['delete', 'ZZTEST-1'], { env: { NODE_OPTIONS: '--max-old-space-size=100' }, stub: stubJira(own) });
    check(r.code === 0, 'harmless NODE_OPTIONS are fine');

    // ---- Through the stub transport ----
    stub = stubJira(own);
    r = await go(['delete', 'ZZTEST-1'], { stub });
    check(r.code === 0 && r.requests.map((q) => `${q.method} ${new URL(q.url).pathname}${new URL(q.url).search}`).join(' | ') === 'GET /rest/api/3/myself | GET /rest/api/3/issue/ZZTEST-1?fields=summary,issuetype,reporter,subtasks | DELETE /rest/api/3/issue/ZZTEST-1?deleteSubtasks=false', `happy path: who you are, the issue, then the delete (${r.requests.map((q) => q.method + ' ' + q.url).join(' | ')})`);
    check(r.requests.every((q) => q.headers.Authorization === `Basic ${BASIC}`), 'happy path: Basic auth from the email and the token');
    check(r.out.includes('ZZTEST-1') && r.out.includes('Fix the login page') && r.out.includes('reported by Me') && r.out.includes('ZZTEST-1: deleted'), `happy path: it names the key, the title and the reporter (${r.out})`);

    const parent = { issues: { 'ZZTEST-2': issue('Ship the report', { subtasks: ['ZZTEST-3'] }), 'ZZTEST-3': issue('Plan agreed') } };
    r = await go(['delete', 'ZZTEST-2'], { stub: stubJira(parent) });
    check(r.code === 1 && r.err.includes('--subtasks') && r.deletes.length === 0, `subtasks without --subtasks: refused, nothing deleted (${r.err})`);
    r = await go(['delete', '--subtasks', 'ZZTEST-2', 'ZZTEST-3'], { stub: stubJira(parent) });
    check(r.code === 0 && r.deletes.length === 1 && r.deletes[0].url.endsWith('/issue/ZZTEST-2?deleteSubtasks=true') && r.out.includes('ZZTEST-3: already deleted with its parent'), `--subtasks: deleted with its subtasks, and a listed subtask is skipped (${r.deletes.map((q) => q.url).join(' | ')})`);
    // A subtask goes with its parent, so its own reporter counts too (EX-766 GD-1).
    const mixed = { issues: { 'ZZTEST-7': issue('My parent', { subtasks: ['ZZTEST-8'] }), 'ZZTEST-8': issue("A teammate's subtask", { reporter: 'acc-other' }) } };
    r = await go(['delete', '--subtasks', 'ZZTEST-7'], { stub: stubJira(mixed) });
    check(r.code === 1 && r.err.includes('ZZTEST-8 was reported by A teammate') && r.err.includes('--others') && r.out.includes('subtask ZZTEST-8') && r.out.includes("A teammate's subtask") && r.deletes.length === 0, `--subtasks, a subtask someone else reported: refused without --others, the subtask and its reporter printed, nothing deleted (${r.out} | ${r.err})`);
    r = await go(['delete', '--subtasks', '--others', 'ZZTEST-7'], { stub: stubJira(mixed) });
    check(r.code === 0 && r.deletes.length === 1 && r.deletes[0].url.endsWith('/issue/ZZTEST-7?deleteSubtasks=true'), `--subtasks --others: deleted with the teammate's subtask (${r.err})`);
    r = await go(['delete', '--subtasks', 'ZZTEST-10'], { stub: stubJira({ issues: { 'ZZTEST-10': issue('A parent', { subtasks: ['ZZTEST-11'] }) } }) });
    check(r.code === 1 && r.err.includes('subtask ZZTEST-11 cannot be read (HTTP 404') && r.deletes.length === 0, `--subtasks, a subtask that cannot be read: refused, nothing deleted (${r.err})`);

    const theirs = { issues: { 'ZZTEST-5': issue("A teammate's task", { reporter: 'acc-other' }), 'ZZTEST-6': issue('Nobody reported this', { reporter: null }) } };
    for (const key of ['ZZTEST-5', 'ZZTEST-6']) {
      r = await go(['delete', key], { stub: stubJira(theirs) });
      check(r.code === 1 && r.err.includes('--others') && r.deletes.length === 0, `${key}, not reported by you: refused without --others, nothing deleted (${r.err})`);
      r = await go(['delete', '--others', key], { stub: stubJira(theirs) });
      check(r.code === 0 && r.deletes.length === 1, `${key}: deleted with --others`);
    }

    r = await go(['delete', 'ZZTEST-1', 'ZZTEST-9'], { stub: stubJira(own) });
    check(r.code === 1 && r.err.includes('ZZTEST-9 cannot be read (HTTP 404') && r.deletes.length === 0, `one issue that cannot be read: nothing at all is deleted (${r.err})`);
    // A moved issue answers to its old key: judged, printed and deleted by the key Jira returns.
    r = await go(['delete', 'ZZTEST-15'], { stub: stubJira({ issues: { 'ZZTEST-15': issue('Moved here') }, moved: { 'ZZTEST-15': 'OTHER-9' } }) });
    check(r.code === 1 && r.err.includes('ZZTEST-15 is now OTHER-9, outside project ZZTEST') && r.deletes.length === 0, `an issue moved out of the project: refused, nothing deleted (${r.err})`);
    // ...refused just the same when repo.json names no project (2026-10-20 review).
    r = await go(['delete', 'ZZTEST-15'], { cwd: BARE, home: homeWith('with-site', { email: EMAIL, token: FAKE_TOKEN, site: SITE }), stub: stubJira({ issues: { 'ZZTEST-15': issue('Moved here') }, moved: { 'ZZTEST-15': 'OTHER-9' } }) });
    check(r.code === 1 && r.err.includes('ZZTEST-15 is now OTHER-9, outside project ZZTEST') && r.deletes.length === 0, `an issue moved to another project, no projectKey: refused, nothing deleted (${r.err})`);
    // A subtask key Jira answers with is checked before it goes into a URL.
    for (const bad of ['../ZZTEST-1', 'zztest-3', 'ZZTEST-3?x=1']) {
      r = await go(['delete', '--subtasks', 'ZZTEST-2'], { stub: stubJira({ issues: { 'ZZTEST-2': issue('A parent', { subtasks: [bad] }), 'ZZTEST-1': issue('Elsewhere') } }) });
      check(r.code === 1 && r.err.includes('ZZTEST-2 lists a malformed subtask key') && r.requests.length === 2 && r.deletes.length === 0, `a malformed subtask key (${bad}): refused before any request for it, nothing deleted (${r.err} | ${r.requests.map((q) => q.url).join(' ')})`);
    }
    r = await go(['delete', 'ZZTEST-1', 'ZZTEST-12'], { stub: stubJira({ issues: { 'ZZTEST-1': issue('First'), 'ZZTEST-12': issue('First') }, moved: { 'ZZTEST-12': 'ZZTEST-1' } }) });
    check(r.code === 1 && r.err.includes('ZZTEST-12 is now ZZTEST-1, which is already named') && r.deletes.length === 0, `one issue named twice, under an old key: refused, nothing deleted (${r.err})`);
    for (const bad of [undefined, 'zztest-1', '../ZZTEST-1', 7]) {
      r = await go(['delete', 'ZZTEST-16'], { stub: stubJira({ issues: { 'ZZTEST-16': issue('Odd answer') }, moved: { 'ZZTEST-16': bad } }) });
      check(r.code === 1 && r.err.includes('ZZTEST-16 came back with a malformed key') && r.deletes.length === 0, `a malformed key in the answer (${JSON.stringify(bad)}): refused, nothing deleted (${r.err})`);
    }
    r = await go(['delete', 'ZZTEST-13'], { stub: stubJira({ issues: { 'ZZTEST-13': issue('Renumbered') }, moved: { 'ZZTEST-13': 'ZZTEST-14' } }) });
    check(r.code === 0 && r.deletes.length === 1 && r.deletes[0].url.endsWith('/issue/ZZTEST-14?deleteSubtasks=false') && r.out.includes('ZZTEST-14 (named as ZZTEST-13)') && r.out.includes('ZZTEST-14: deleted'), `an issue renumbered inside the project: deleted by its current key (${r.out} | ${r.deletes.map((q) => q.url).join(' | ')})`);
    r = await go(['delete', 'ZZTEST-1'], { stub: stubJira({ ...own, myself: 401 }) });
    check(r.code === 1 && r.err.includes('Could not read your Jira account') && r.err.includes('HTTP 401') && r.deletes.length === 0, `a rejected login: nothing deleted (${r.err})`);

    const two = { issues: { 'ZZTEST-1': issue('First'), 'ZZTEST-4': issue('Second') } };
    for (const status of [401, 403, 429, 500, 'network']) {
      r = await go(['delete', 'ZZTEST-1', 'ZZTEST-4'], { stub: stubJira({ ...two, deleteStatus: { 'ZZTEST-4': status } }) });
      check(r.code === 1 && r.err.includes('Not deleted: ZZTEST-4') && r.err.includes('Deleted: ZZTEST-1') && r.err.includes(status === 'network' ? 'ECONNRESET' : `HTTP ${status}`), `a ${status} on delete: it says which were deleted and which not (${r.err})`);
    }

    // ---- The writes: comment, move, create, edit, each answered by one plain line ----
    // A stub Jira for writes: issues by key ({ status, category }), the transitions each offers, the
    // boards and their active sprints; it records every request with its parsed body.
    const writeJira = ({ issues = { 'ZZTEST-1': { status: 'In Progress', category: 'indeterminate' } }, transitions = {}, boards = [{ id: 3, sprint: 7 }], createStatus = 201, myself = 200 } = {}) => {
      const requests = [];
      const statusOf = (k) => (issues[k] ? { name: issues[k].status, statusCategory: { key: issues[k].category } } : null);
      const request = async ({ method, url, headers, body }) => {
        const q = { method, url, headers, body: body === undefined ? undefined : JSON.parse(body) };
        requests.push(q);
        const u = new URL(url);
        let m;
        if (u.pathname === '/rest/api/3/myself') return myself === 200 ? { status: 200, json: { accountId: ME } } : { status: myself, json: { errorMessages: ['Not logged in.'] } };
        if (u.pathname === '/rest/agile/1.0/board') return { status: 200, json: { values: boards.map((b) => ({ id: b.id })) } };
        if ((m = /^\/rest\/agile\/1\.0\/board\/(\d+)\/sprint$/.exec(u.pathname))) {
          const b = boards.find((x) => String(x.id) === m[1]);
          return b && b.sprint ? { status: 200, json: { values: [{ id: b.sprint, state: 'active' }] } } : b && b.kanban ? { status: 400, json: { errorMessages: ['The board does not support sprints'] } } : { status: 200, json: { values: [] } };
        }
        if (u.pathname === '/rest/api/3/issue' && method === 'POST') {
          if (createStatus === 'network') throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
          if (createStatus === 'unreadable') return { status: 201, json: null, text: '<html>' };
          if (createStatus !== 201) return { status: createStatus, json: { errors: { customfield_10020: 'Sprint is closed.' } } };
          issues['ZZTEST-50'] = { status: 'To Do', category: 'new' };
          return { status: 201, json: { id: '10050', key: 'ZZTEST-50', self: `${SITE}/rest/api/3/issue/10050` } };
        }
        if ((m = /^\/rest\/api\/3\/issue\/([^/]+)\/comment$/.exec(u.pathname)) && method === 'POST') return issues[m[1]] ? { status: 201, json: { id: '100', body: q.body.body } } : { status: 404, json: { errorMessages: ['Issue does not exist or you do not have permission to see it.'] } };
        if ((m = /^\/rest\/api\/3\/issue\/([^/]+)\/transitions$/.exec(u.pathname))) {
          if (method === 'GET') return { status: 200, json: { transitions: transitions[m[1]] || [] } };
          const t = (transitions[m[1]] || []).find((x) => x.id === q.body.transition.id);
          if (!t) return { status: 400, json: { errorMessages: ['Transition id is not valid.'] } };
          Object.assign(issues[m[1]], { status: t.to.name, category: t.to.statusCategory.key });
          return { status: 204, json: null };
        }
        if ((m = /^\/rest\/api\/3\/issue\/([^/]+)$/.exec(u.pathname))) {
          if (method === 'PUT') return issues[m[1]] ? { status: 204, json: null } : { status: 404, json: { errorMessages: ['Issue does not exist or you do not have permission to see it.'] } };
          if (method === 'GET') return issues[m[1]] ? { status: 200, json: { key: m[1], fields: { status: statusOf(m[1]) } } } : { status: 404, json: { errorMessages: ['Issue does not exist or you do not have permission to see it.'] } };
        }
        return { status: 404, json: null };
      };
      return { request, requests };
    };
    const at = (q) => `${q.method} ${new URL(q.url).pathname}`;
    const writes = (r) => r.requests.filter((q) => q.method !== 'GET');
    const plain = (r) => r.out.split('\n').every((l) => !/^[[{]/.test(l.trim()));

    // parse: what each command takes, before anything else runs.
    let p = jira.parse(['create', '--type', 'Task', '--summary', 'Reports: download as PDF', '--assignee', 'me', '--parent', 'ZZTEST-2']);
    check(p.command === 'create' && p.opts.sprint === 'active' && p.keys.join() === 'ZZTEST-2', `parse: a task goes in the active sprint by default, and its parent is a key to check (${JSON.stringify(p)})`);
    p = jira.parse(['create', '--type', 'Subtask', '--summary=A piece', '--assignee', 'me', '--parent', 'ZZTEST-2']);
    check(p.opts.sprint === 'none' && p.opts.summary === 'A piece', `parse: a subtask follows its task (no sprint), and --opt=value reads (${JSON.stringify(p)})`);
    for (const [argv, says] of [
      [['create', '--type', 'Task', '--summary', 'x'], 'create needs --assignee'],
      [['create', '--type', 'Task', '--summary', 'x', '--assignee', 'me', '--sprint', 'next'], '--sprint must be'],
      [['create', '--type', 'Task', '--summary', 'x', '--assignee', 'a/b'], '--assignee must be me or a Jira accountId'],
      [['create', '--type', 'Task', '--summary', 'x', '--assignee', 'me', 'stray'], 'create takes options only'],
      [['create', '--type', 'Task', '--summary', 'x', '--assignee', 'me', '--description', 'a', '--description-file', 'b'], 'not both'],
      [['comment', 'ZZTEST-1'], "Give the comment's text"],
      [['comment', 'ZZTEST-1', 'text', '--file', 'f.md'], 'not both'],
      [['comment', 'ZZTEST-1', '--force'], 'Unknown option --force'],
      [['move', 'ZZTEST-1'], 'Name the status'],
      [['edit', 'ZZTEST-1'], 'Say what to change'],
      [['edit', 'ZZTEST-1', '--summary'], '--summary needs a value'],
      [['edit', 'ZZTEST-1', '--summary', 'a', '--summary', 'b'], 'given twice'],
    ]) {
      await refused(argv, says, `parse: ${argv.join(' ')}`);
    }
    await refused(['comment', 'zztest-1', 'hi'], 'Not Jira issue keys', 'comment: a key in lower case');
    await refused(['move', 'OTHER-1', 'Done'], 'ZZTEST', 'move: a key outside repo.json jira.projectKey');
    await refused(['create', '--type', 'Task', '--summary', 'x', '--assignee', 'me', '--parent', 'OTHER-1'], 'ZZTEST', 'create: a parent outside the project');
    await refused(['create', '--type', 'Task', '--summary', 'x', '--assignee', 'me', '--project', 'OTHER'], 'OTHER is another one', 'create: another project');

    // comment: the text as Jira's document format, the quote line a quote, then one plain line.
    let w = writeJira();
    r = await go(['comment', 'ZZTEST-1', '> This was generated by AI.\n\nThe PDF download is in review.\nNext: the merge.'], { stub: w });
    const body = (writes(r)[0] || {}).body;
    check(r.code === 0 && writes(r).length === 1 && at(writes(r)[0]) === 'POST /rest/api/3/issue/ZZTEST-1/comment', `comment: one POST (${r.requests.map(at).join(' | ')} ${r.err})`);
    check(body && body.body.type === 'doc' && body.body.content[0].type === 'blockquote' && body.body.content[0].content[0].content[0].text === 'This was generated by AI.' && body.body.content[1].type === 'paragraph' && body.body.content[1].content.map((c) => c.type).join() === 'text,hardBreak,text', `comment: paragraphs, line breaks and the AI line as a quote (${JSON.stringify(body)})`);
    check(r.out === `ZZTEST-1  In Progress  ${SITE}/browse/ZZTEST-1?focusedCommentId=100` && plain(r), `comment: one plain line, the key, its status and the comment's link (${r.out})`);
    check(r.requests.every((q) => q.headers.Authorization === `Basic ${BASIC}` && (q.body === undefined || q.headers['Content-Type'] === 'application/json')), 'comment: Basic auth, and a JSON body says so');
    const note = path.join(tmp, 'note.md');
    fs.writeFileSync(note, '> This was generated by AI.\n\nFrom a file.\n');
    r = await go(['comment', 'ZZTEST-1', '--file', note], { stub: writeJira() });
    check(r.code === 0 && writes(r)[0].body.body.content[1].content[0].text === 'From a file.', `comment --file: the file's text is sent (${r.err})`);
    const secret = path.join(HOME, '.agent-tooling', 'credentials', 'note.md');
    fs.writeFileSync(secret, 'anything');
    await refused(['comment', 'ZZTEST-1', '--file', secret], 'inside your ~/.agent-tooling folder', 'comment --file: nothing from the credentials folder is ever sent');
    await refused(['comment', 'ZZTEST-1', '--file', jira.credentialsPath(HOME)], 'inside your ~/.agent-tooling folder', 'comment --file: never the credentials file itself');
    await refused(['comment', 'ZZTEST-1', `the token is ${FAKE_TOKEN}`], 'holds your Jira API token', 'comment: a text that holds the token is never sent');
    r = await go(['comment', 'ZZTEST-9', 'hi'], { stub: writeJira() });
    check(r.code === 1 && r.err.includes('Could not comment on ZZTEST-9 (HTTP 404') && !r.out, `comment: an issue that cannot be read is said plainly (${r.err})`);

    // move: by the status's name (or the transition's), one POST, one line.
    const flow = { 'ZZTEST-1': [{ id: '21', name: 'Start', to: { name: 'In Progress', statusCategory: { key: 'indeterminate' } } }, { id: '31', name: 'Finish', to: { name: 'Done', statusCategory: { key: 'done' } } }] };
    r = await go(['move', 'ZZTEST-1', 'done'], { stub: writeJira({ transitions: flow }) });
    check(r.code === 0 && writes(r).length === 1 && writes(r)[0].body.transition.id === '31' && r.out === `ZZTEST-1  Done  ${SITE}/browse/ZZTEST-1`, `move: to Done by its status name, any case (${r.out} ${r.err})`);
    r = await go(['move', 'ZZTEST-1', 'Finish'], { stub: writeJira({ transitions: flow }) });
    check(r.code === 0 && writes(r)[0].body.transition.id === '31', 'move: ...or by the transition name');
    r = await go(['move', 'ZZTEST-1', 'Hecho'], { stub: writeJira({ transitions: { 'ZZTEST-1': [{ id: '41', name: 'Cerrar', to: { name: 'Hecho', statusCategory: { key: 'done' } } }] } }) });
    check(r.code === 0 && r.out === `ZZTEST-1  Hecho (done)  ${SITE}/browse/ZZTEST-1`, `move: a done status of another name says (done) (${r.out})`);
    r = await go(['move', 'ZZTEST-1', 'Blocked'], { stub: writeJira({ transitions: flow }) });
    check(r.code === 1 && writes(r).length === 0 && r.err.includes('cannot move from In Progress to "Blocked"') && r.err.includes('In Progress, Done'), `move: a status Jira does not offer is refused, naming the ones it does (${r.err})`);
    r = await go(['move', 'ZZTEST-1', 'In Progress'], { stub: writeJira({ transitions: flow }) });
    check(r.code === 0 && writes(r).length === 0 && r.out.startsWith('ZZTEST-1  In Progress'), 'move: already there, nothing is sent');

    // create: judged by the guard first; here, what it sends.
    w = writeJira();
    const descFile = path.join(tmp, 'desc.md');
    fs.writeFileSync(descFile, '> This was generated by AI.\n\nThe report downloads as a PDF.');
    r = await go(['create', '--type', 'Task', '--summary', 'Reports: download as PDF', '--assignee', 'me', '--parent', 'ZZTEST-2', '--description-file', descFile], { stub: w });
    const post = writes(r)[0] || {};
    const f = (post.body || {}).fields || {};
    check(r.code === 0 && r.requests.map(at).join(' | ') === 'GET /rest/api/3/myself | GET /rest/agile/1.0/board | GET /rest/agile/1.0/board/3/sprint | POST /rest/api/3/issue | GET /rest/api/3/issue/ZZTEST-50', `create: who you are, the active sprint, the create, its status (${r.requests.map(at).join(' | ')} ${r.err})`);
    check(f.project.key === 'ZZTEST' && f.issuetype.name === 'Task' && f.summary === 'Reports: download as PDF' && f.assignee.accountId === ME && f.parent.key === 'ZZTEST-2' && f.customfield_10020 === 7 && f.description.content[0].type === 'blockquote', `create: the project, type, title, assignee, parent, sprint and description (${JSON.stringify(f)})`);
    check(r.out === `ZZTEST-50  To Do  ${SITE}/browse/ZZTEST-50` && plain(r), `create: one plain line (${r.out})`);
    r = await go(['create', '--type', 'Subtask', '--summary', 'A piece', '--assignee', 'acc-other', '--parent', 'ZZTEST-2', '--reporter', 'acc-boss'], { stub: writeJira() });
    const sf = writes(r)[0].body.fields;
    check(r.code === 0 && !('customfield_10020' in sf) && sf.assignee.accountId === 'acc-other' && sf.reporter.accountId === 'acc-boss' && !r.requests.some((q) => /agile|myself/.test(q.url)), `create: a subtask gets no sprint lookup, and the assignee and reporter go as given (${JSON.stringify(sf)})`);
    r = await go(['create', '--type', 'Task', '--summary', 'x', '--assignee', 'me', '--sprint', 'none'], { stub: writeJira() });
    check(r.code === 0 && !('customfield_10020' in writes(r)[0].body.fields), 'create: --sprint none sets no sprint');
    r = await go(['create', '--type', 'Task', '--summary', 'x', '--assignee', 'me', '--sprint', '12'], { stub: writeJira() });
    check(r.code === 0 && writes(r)[0].body.fields.customfield_10020 === 12 && !r.requests.some((q) => /agile/.test(q.url)), 'create: --sprint <id> is used as given');
    r = await go(['create', '--type', 'Task', '--summary', 'x', '--assignee', 'me'], { stub: writeJira({ boards: [{ id: 4, kanban: true }, { id: 5 }] }) });
    check(r.code === 1 && writes(r).length === 0 && r.err.includes('No active sprint'), `create: no active sprint on any board, nothing is created (${r.err})`);
    r = await go(['create', '--type', 'Task', '--summary', 'x', '--assignee', 'me'], { stub: writeJira({ boards: [{ id: 4, kanban: true }, { id: 5, sprint: 9 }] }) });
    check(r.code === 0 && writes(r)[0].body.fields.customfield_10020 === 9, 'create: a kanban board is skipped for the next one with a sprint');
    await refused(['create', '--type', 'Task', '--summary', 'x', '--assignee', 'me', '--project', 'ZZTEST'], 'sets no jira.sprintField', 'create: no sprint field in repo.json, and the active sprint asked for', { cwd: repoWith('no-sprint-field', { projectKey: 'ZZTEST', site: SITE }) });
    r = await go(['create', '--type', 'Task', '--summary', 'x', '--assignee', 'me'], { stub: writeJira({ createStatus: 400 }) });
    check(r.code === 1 && r.err.includes('Could not create the issue (HTTP 400: Sprint is closed.)') && r.err.includes('Nothing was created') && !r.out, `create: Jira's refusal is said plainly (${r.err})`);
    // An answer lost on the way back, a server error or a success it cannot read: the issue may exist.
    for (const [createStatus, label] of [['network', 'a lost answer'], [502, 'a server error'], ['unreadable', 'a success with no key']]) {
      r = await go(['create', '--type', 'Task', '--summary', 'x', '--assignee', 'me'], { stub: writeJira({ createStatus }) });
      check(r.code === 1 && r.err.includes('may have been created') && r.err.includes('before creating it again') && !r.err.includes('Nothing was created') && !r.out, `create: ${label} is never called "nothing was created" (${r.err})`);
    }
    await refused(['create', '--type', 'Task', '--summary', `about ${FAKE_TOKEN}`, '--assignee', 'acc-x', '--sprint', 'none'], 'holds your Jira API token', 'create: a title that holds the token is never sent');

    // edit: the fields named, then one line.
    r = await go(['edit', 'ZZTEST-1', '--summary', 'Reports: download as PDF', '--description', 'Two sentences.', '--assignee', 'me'], { stub: writeJira() });
    const ef = (writes(r)[0] || { body: {} }).body.fields || {};
    check(r.code === 0 && at(writes(r)[0]) === 'PUT /rest/api/3/issue/ZZTEST-1' && ef.summary === 'Reports: download as PDF' && ef.description.content[0].content[0].text === 'Two sentences.' && ef.assignee.accountId === ME && r.out === `ZZTEST-1  In Progress  ${SITE}/browse/ZZTEST-1`, `edit: the summary, description and assignee, then one line (${JSON.stringify(ef)} ${r.out} ${r.err})`);
    r = await go(['edit', 'ZZTEST-1', '--assignee', 'me'], { stub: writeJira({ myself: 401 }) });
    check(r.code === 1 && writes(r).length === 0 && r.err.includes('Could not read your Jira account'), `edit: --assignee me with no account read sends nothing (${r.err})`);

    // ---- The search: one plain line per issue, then the count; it only reads ----
    // A stub of Jira's enhanced JQL search: `all` in pages of at most `per` (Jira's own cap), each
    // but the last with a nextPageToken (here, the offset of the next page). `pages(n)`, when given,
    // is the n-th answer instead, for the pages offsets cannot make.
    const searchJira = (all, { per = 100, status = 200, pages = null } = {}) => {
      const requests = [];
      const request = async ({ method, url, headers }) => {
        requests.push({ method, url, headers });
        const u = new URL(url);
        if (u.pathname !== '/rest/api/3/search/jql') return { status: 404, json: null };
        if (status !== 200) return { status, json: { errorMessages: ["Error in the JQL Query: Expecting operator but got 'x'."] } };
        if (pages) return { status: 200, json: pages(requests.length) };
        const from = Number(u.searchParams.get('nextPageToken') || 0);
        const n = Math.min(per, Number(u.searchParams.get('maxResults')));
        const last = from + n >= all.length;
        return { status: 200, json: { issues: all.slice(from, from + n), isLast: last, ...(last ? {} : { nextPageToken: String(from + n) }) } };
      };
      return { request, requests };
    };
    const found = (key, status, category, updated, summary) => ({ id: '100', key, self: `${SITE}/rest/api/3/issue/100`, fields: { summary, status: { name: status, statusCategory: { key: category } }, updated } });
    const many = (n) => Array.from({ length: n }, (_, i) => found(`ZZTEST-${i + 1}`, 'To Do', 'new', '2026-11-24T10:00:00.000+0100', `Task ${i + 1}`));
    const SPRINT_JQL = 'project = ZZTEST AND assignee = currentUser() AND sprint in openSprints() ORDER BY updated DESC';
    const sprint = [
      found('ZZTEST-7', 'In Progress', 'indeterminate', '2026-11-24T09:05:12.345+0100', 'Reports: download as PDF'),
      found('ZZTEST-3', 'Hecho', 'done', '2026-11-20T17:30:00.000+0100', 'Login page\n  fix'),
      found('ZZTEST-2', 'Done', 'done', '2026-11-19T08:00:00.000+0100', 'Old task'),
    ];
    let s = searchJira(sprint);
    r = await go(['search', SPRINT_JQL], { stub: s });
    const asked = new URL(s.requests[0].url);
    check(r.code === 0 && s.requests.length === 1 && s.requests[0].method === 'GET' && asked.host === HOST && asked.pathname === '/rest/api/3/search/jql' && asked.searchParams.get('jql') === SPRINT_JQL && asked.searchParams.get('fields') === 'summary,status,updated' && asked.searchParams.get('maxResults') === '50' && s.requests[0].headers.Authorization === `Basic ${BASIC}`, `search: one GET of the enhanced JQL search, with the JQL, three fields and 50 at most (${s.requests.map((q) => q.url).join(' | ')} ${r.err})`);
    check(r.out === ['ZZTEST-7  In Progress  2026-11-24 09:05 +0100  Reports: download as PDF', 'ZZTEST-3  Hecho (done)  2026-11-20 17:30 +0100  Login page fix', 'ZZTEST-2  Done  2026-11-19 08:00 +0100  Old task', '3 issues'].join('\n') && plain(r) && !r.err, `search: one plain line per issue (key, status, last update with its UTC offset, its title on one line), then the count (${r.out})`);
    r = await go(['search', 'project', '=', 'OTHER'], { stub: (s = searchJira([found('OTHER-1', 'To Do', 'new', 'not a date', '')])) });
    check(r.code === 0 && new URL(s.requests[0].url).searchParams.get('jql') === 'project = OTHER' && r.out === 'OTHER-1  To Do  updated unknown  \n1 issue', `search: JQL in several words is one query, another project is only read, and a date it cannot read says so (${r.out} ${r.err})`);
    r = await go(['search', SPRINT_JQL], { stub: searchJira([]) });
    check(r.code === 0 && r.out === '0 issues', `search: nothing found says so (${r.out})`);
    // Pages: Jira gives at most 100 a page (fewer when it caps a page itself), up to --max in all.
    r = await go(['search', SPRINT_JQL, '--max', '110'], { stub: (s = searchJira(many(120))) });
    check(r.code === 0 && s.requests.map((q) => new URL(q.url).searchParams.get('maxResults')).join() === '100,10' && new URL(s.requests[1].url).searchParams.get('nextPageToken') === '100' && r.out.split('\n').length === 111 && r.out.endsWith('ZZTEST-110  To Do  2026-11-24 10:00 +0100  Task 110\n110 issues shown, and more match: narrow the JQL, or raise --max (up to 500)'), `search: page by page up to --max, and the count says more match (${s.requests.map((q) => q.url).join(' | ')})`);
    r = await go(['search', SPRINT_JQL], { stub: (s = searchJira(many(45), { per: 30 })) });
    check(r.code === 0 && s.requests.length === 2 && r.out.split('\n').length === 46 && r.out.endsWith('\n45 issues'), `search: a page Jira cuts short is followed by the next one (${s.requests.length} requests, ${r.out.split('\n').pop()})`);
    r = await go(['search', SPRINT_JQL], { stub: searchJira(many(60)) });
    check(r.code === 0 && r.out.split('\n').length === 51 && r.out.endsWith('\n50 issues shown, and more match: narrow the JQL, or raise --max (up to 500)'), 'search: 50 by default');
    // Only Jira's last page ends a search: a page may come back empty and still not be the last.
    r = await go(['search', SPRINT_JQL], { stub: (s = searchJira([], { pages: (n) => (n === 1 ? { issues: [], isLast: false, nextPageToken: 'p2' } : { issues: sprint, isLast: true }) })) });
    check(r.code === 0 && s.requests.length === 2 && new URL(s.requests[1].url).searchParams.get('nextPageToken') === 'p2' && r.out.startsWith('ZZTEST-7  In Progress  ') && r.out.endsWith('\n3 issues'), `search: an empty page that is not the last is followed by the next one (${s.requests.length} requests, ${r.out})`);
    // A token Jira hands back twice, or pages past the bound, fail the search: never a partial list.
    // Past 60 requests these stubs answer nothing, so a search that follows them anyway ends too.
    r = await go(['search', SPRINT_JQL], { stub: (s = searchJira([], { pages: (n) => (n > 60 ? null : { issues: n === 1 ? sprint : [], isLast: false, nextPageToken: 'again' }) })) });
    check(r.code === 1 && s.requests.length === 2 && !r.out && r.err === 'The search failed (Jira handed back the same page token twice).', `search: a page token handed back twice fails it, with no partial list (${s.requests.length} requests, ${r.out} ${r.err})`);
    r = await go(['search', SPRINT_JQL], { stub: (s = searchJira([], { pages: (n) => (n > 60 ? null : { issues: [], isLast: false, nextPageToken: `t${n}` }) })) });
    check(r.code === 1 && s.requests.length === 50 && !r.out && r.err === 'The search failed (Jira was still paging after 50 pages).', `search: a search still paging after 50 pages fails, with no partial list (${s.requests.length} requests, ${r.err})`);
    r = await go(['search', 'project = ZZTEST AND x'], { stub: searchJira(sprint, { status: 400 }) });
    check(r.code === 1 && !r.out && r.err === "The search failed (HTTP 400: Error in the JQL Query: Expecting operator but got 'x'.).", `search: Jira's refusal is said plainly (${r.err})`);
    for (const [argv, says] of [
      [['search'], 'Give the JQL'],
      [['search', '  '], 'Give the JQL'],
      [['search', SPRINT_JQL, '--max', '0'], '--max must be a whole number from 1 to 500'],
      [['search', SPRINT_JQL, '--max', '501'], '--max must be'],
      [['search', SPRINT_JQL, '--max=ten'], '--max must be'],
      [['search', SPRINT_JQL, '--max'], '--max needs a value'],
      [['search', SPRINT_JQL, '--fields', 'description'], 'Unknown option --fields'],
    ]) {
      await refused(argv, says, `search: ${argv.join(' ')}`);
    }
    await refused(['search', SPRINT_JQL], 'does not exist', 'search: no credentials file', { home: EMPTY });
    p = jira.parse(['search', SPRINT_JQL, '--max', '10']);
    check(p.command === 'search' && p.keys.length === 0 && p.opts.jql === SPRINT_JQL && p.opts.max === 10, `parse: a search names no issue, only its JQL and --max (${JSON.stringify(p)})`);

    // ---- makeTransport, over a fake https module ----
    const fakeHttps = (responses) => {
      const calls = [];
      return {
        calls,
        request(url, opts, cb) {
          calls.push({ url: String(url), ...opts });
          const req = new EventEmitter();
          req.setTimeout = (ms, fn) => {
            req.onTimeout = [ms, fn];
          };
          req.destroy = (e) => req.emit('error', e);
          req.end = () => {
            const next = responses.shift();
            if (next === 'hang') {
              setTimeout(req.onTimeout[1], req.onTimeout[0]);
              return;
            }
            setImmediate(() => {
              const res = new EventEmitter();
              res.statusCode = next.status;
              res.headers = next.headers || {};
              res.resume = () => {};
              cb(res);
              setImmediate(() => {
                if (next.body !== undefined) res.emit('data', Buffer.from(next.body));
                res.emit('end');
              });
            });
          };
          return req;
        },
      };
    };
    let fake = fakeHttps([{ status: 302, headers: { location: 'https://evil.example/steal' } }, { status: 200, body: '{}' }]);
    let got = await jira.makeTransport(fake)({ method: 'GET', url: `${SITE}/rest/api/3/myself`, headers: { Authorization: 'Basic x' } });
    check(got.status === 302 && fake.calls.length === 1, `transport: a redirect is answered, never followed (${fake.calls.length} requests)`);
    check(fake.calls[0].headers.Authorization === 'Basic x' && fake.calls[0].method === 'GET', 'transport: the method and headers go through as given');
    fake = fakeHttps([{ status: 204 }]);
    const sent = [];
    const endOf = fake.request.bind(fake);
    fake.request = (url, opts, cb) => {
      const req = endOf(url, opts, cb);
      const end = req.end;
      req.end = (b) => {
        sent.push(b);
        end();
      };
      return req;
    };
    got = await jira.makeTransport(fake)({ method: 'POST', url: `${SITE}/rest/api/3/issue/ZZTEST-1/comment`, headers: { 'Content-Type': 'application/json' }, body: '{"body":"é"}' });
    check(got.status === 204 && sent[0] === '{"body":"é"}' && fake.calls[0].headers['Content-Length'] === 13, `transport: a body is sent, with its length in bytes (${JSON.stringify(fake.calls[0].headers)})`);
    fake = fakeHttps([{ status: 200, body: '{"accountId":"a"}' }]);
    got = await jira.makeTransport(fake)({ method: 'GET', url: `${SITE}/x`, headers: {} });
    check(got.status === 200 && got.json.accountId === 'a', 'transport: a JSON answer is parsed');
    fake = fakeHttps(['hang']);
    let error = '';
    await jira.makeTransport(fake, { timeoutMs: 50 })({ method: 'GET', url: `${SITE}/x`, headers: {} }).catch((e) => (error = e.message));
    check(error.includes('no answer within'), `transport: a call that never answers times out (${error})`);
    fake = fakeHttps([{ status: 200, body: 'x'.repeat(2048) }]);
    error = '';
    await jira.makeTransport(fake, { maxBytes: 1024 })({ method: 'GET', url: `${SITE}/x`, headers: {} }).catch((e) => (error = e.message));
    check(error.includes('larger than'), `transport: an oversized answer is cut off (${error})`);

    // ---- The CLI, spawned: each case stops before any request ----
    const env = { ...process.env, HOME: EMPTY, USERPROFILE: EMPTY, NODE_OPTIONS: '' };
    for (const k of SECRET_ENV) delete env[k];
    const cli = (args, nodeArgs = []) => {
      const p = spawnSync(process.execPath, [...nodeArgs, SCRIPT, ...args], { cwd: REPO, env, encoding: 'utf8', timeout: 30000 });
      printed.push(p.stdout || '', p.stderr || '');
      return { status: p.status, out: `${p.stdout || ''}${p.stderr || ''}` };
    };
    let c = cli([]);
    check(c.status === 1 && c.out.includes('Usage'), `cli: no arguments prints the usage, exit 1 (${c.out})`);
    c = cli(['delete', 'ZZTEST-1']);
    check(c.status === 1 && c.out.includes(jira.credentialsPath(EMPTY)) && c.out.includes('does not exist'), `cli: the credentials come from the home folder, and a missing file is named (${c.out})`);
    c = cli(['search', 'project = ZZTEST AND assignee = currentUser()']);
    check(c.status === 1 && c.out.includes(jira.credentialsPath(EMPTY)) && c.out.includes('does not exist'), `cli: a search reads the same credentials file (${c.out})`);
    const noop = path.join(tmp, 'noop.js');
    fs.writeFileSync(noop, '');
    c = cli(['delete', 'ZZTEST-1'], ['--require', noop]);
    check(c.status === 1 && c.out.includes('does not run with --require'), `cli: a --require on the command line is refused (${c.out})`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  // Every line printed, in every case: never the token, plain or base64. A prefix counts too: a JSON
  // error message quotes only the first characters of what it could not parse.
  const all = printed.join('\n');
  check(!all.includes(FAKE_TOKEN.slice(0, 8)) && !all.includes(BASIC), 'the token never appears in anything jira.js printed');
  console.log(`jira: ${pass}/${total} cases passed`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
