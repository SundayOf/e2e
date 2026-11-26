import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import { createCatalog } from './test-catalog.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'case-catalog-'));
  mkdirSync(join(root, 'tests', 'helpers'), { recursive: true });
  mkdirSync(join(root, 'docs'));
  writeFileSync(join(root, 'tests', 'one.spec.ts'), 'test');
  writeFileSync(join(root, 'tests', 'helpers', 'shared.ts'), 'helper');
  writeFileSync(join(root, 'playwright.ui.config.ts'), 'config');
  const metadata = { schemaVersion: 1, cases: [{ id: 'one', section: 'tags', purposes: ['functional'],
    description: 'Description', cleanup: 'Cleanup', changesAccess: false,
    conditions: [{ condition: 'Initial state', expected: 'Expected state' }], preparation: 'Prepare',
    access: { user: { requires: ['project.access'], forbids: [], adminStages: [] },
      admin: { requires: ['administrator'], forbids: [], adminStages: [] } } }] };
  const file = join(root, 'docs', 'cases.json');
  writeFileSync(file, JSON.stringify(metadata));
  let calls = 0;
  let fail = false;
  let title = 'Original title';
  const catalog = createCatalog({ projectRoot: root, discover: async role => {
    calls++;
    await setTimeout(20);
    if (fail) throw new Error('Discovery failed');
    return [{ id: 'one', title, file: 'one.spec.ts', location: 'tests/one.spec.ts:4', project: role }];
  } });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, file, metadata, catalog, calls: () => calls, setFailure: value => { fail = value; }, rename: value => { title = value; } };
}

test('Catalog coalesces concurrent discovery and reuses data until inputs change', async t => {
  const f = fixture(t);
  const [first, second] = await Promise.all([f.catalog.get('user'), f.catalog.get('user')]);
  assert.equal(first.version, second.version);
  assert.equal(f.calls(), 1);
  assert.equal((await f.catalog.get('user')).version, first.version);
  assert.equal(f.calls(), 1);
  f.metadata.cases[0].description = 'Edited description';
  writeFileSync(f.file, JSON.stringify(f.metadata));
  const edited = await f.catalog.get('user');
  assert.notEqual(edited.version, first.version);
  assert.equal(edited.cases[0].description, 'Edited description');
  assert.equal(f.calls(), 1, 'Editing documentation must not start Playwright');
  for (const path of ['tests/helpers/shared.ts', 'playwright.ui.config.ts', '.env']) {
    writeFileSync(join(f.root, path), path);
    await f.catalog.get('user');
  }
  assert.equal(f.calls(), 4);
});

test('Stable case identity survives renaming and role requirements stay separate', async t => {
  const f = fixture(t);
  const before = await f.catalog.get('user');
  f.rename('Renamed title');
  writeFileSync(join(f.root, 'tests', 'one.spec.ts'), 'renamed');
  const after = await f.catalog.get('user');
  assert.equal(after.cases[0].id, before.cases[0].id);
  assert.equal(after.cases[0].title, 'Renamed title');
  assert.equal(after.cases[0].description, before.cases[0].description);
  assert.deepEqual(after.cases[0].access.requires, ['project.access']);
  const admin = await f.catalog.get('admin');
  assert.deepEqual(admin.cases[0].access.requires, ['administrator']);
  assert.deepEqual(admin.cases[0].requirements, after.cases[0].requirements);
  assert.deepEqual(admin.cases[0].requirements.permissions, ['project.access']);
});

test('Failed discovery is retried and invalid metadata never becomes a valid catalog', async t => {
  const f = fixture(t);
  f.setFailure(true);
  await assert.rejects(f.catalog.get('user'), /Discovery failed/);
  f.setFailure(false);
  assert.equal((await f.catalog.get('user')).cases.length, 1);
  f.metadata.cases.push({ ...f.metadata.cases[0] });
  writeFileSync(f.file, JSON.stringify(f.metadata));
  await assert.rejects(f.catalog.get('user'), /ID/);
  f.metadata.cases.pop();
  f.metadata.cases[0].access.user.requires = ['imaginary.permission'];
  writeFileSync(f.file, JSON.stringify(f.metadata));
  await assert.rejects(f.catalog.get('user'), /прав/);
  assert.ok(readFileSync(f.file, 'utf8').includes('imaginary.permission'));
  f.metadata.cases[0].access.user.requires = ['project.access'];
  f.metadata.cases[0].conditions = [{ condition: 'Access denied', expected: 'Value unchanged' }];
  delete f.metadata.cases[0].preparation;
  writeFileSync(f.file, JSON.stringify(f.metadata));
  await assert.rejects(f.catalog.get('user'), /условия/);
  f.metadata.cases[0].preparation = 'Create tag';
  writeFileSync(f.file, JSON.stringify(f.metadata));
  assert.deepEqual((await f.catalog.get('user')).cases[0].conditions, f.metadata.cases[0].conditions);
  f.metadata.cases[0].conditions[0].expected = '';
  writeFileSync(f.file, JSON.stringify(f.metadata));
  await assert.rejects(f.catalog.get('user'), /условия/);
});
