#!/usr/bin/env node
// Golden outputs: what each fixture repo.json renders to, file by file. A change to an adapter, the
// catalog or the model shows up here as a reviewable diff of real output. To accept an intended
// change: UPDATE_GOLDEN=1 node test/golden.test.js, then review the diff in test/golden/.

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { ROOT, counter } = require('./helpers.js');
const render = require('../lib/render.js');
const { toLF } = require('../lib/fsutil.js');

const t = counter('golden');
const ctx = render.toolContext(ROOT);
const update = process.env.UPDATE_GOLDEN === '1';

for (const fixture of fs.readdirSync(path.join(ROOT, 'test', 'fixtures'))) {
  const repoRoot = path.join(ROOT, 'test', 'fixtures', fixture);
  const p = render.plan(ctx, repoRoot);
  const goldenDir = path.join(ROOT, 'test', 'golden', fixture);
  const outputs = [...p.generated, ...render.blockFiles(repoRoot, p.blocks), { path: 'ASSETS.txt', content: `${p.assets.join('\n')}\n` }];
  if (update) {
    fs.rmSync(goldenDir, { recursive: true, force: true });
    for (const o of outputs) {
      fs.mkdirSync(path.dirname(path.join(goldenDir, o.path)), { recursive: true });
      fs.writeFileSync(path.join(goldenDir, o.path), o.content);
    }
  }
  for (const o of outputs) {
    const file = path.join(goldenDir, o.path);
    const want = fs.existsSync(file) ? toLF(fs.readFileSync(file, 'utf8')) : null;
    t.check(want !== null, `${fixture}: golden ${o.path} exists (run UPDATE_GOLDEN=1 to create it)`);
    t.check(want === o.content, `${fixture}: ${o.path} matches its golden copy (UPDATE_GOLDEN=1 to accept an intended change)`);
  }
}
t.done();
