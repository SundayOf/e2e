import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { RecoveryJournal } from '../tests/helpers/recovery-journal.ts';
import { creation, resourceMetadata } from '../tests/helpers/recovery-resources.ts';

const scope = { baseURL: 'http://localhost:8080', project: 'autotest', admin: 'operator' };
const id = '1'.repeat(32);

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'e2e-recovery-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('Confirmed ownership survives reopening; pending creation cannot authorize deletion', t => {
  const directory = fixture(t);
  const journal = new RecoveryJournal(directory, scope);
  const token = journal.begin('device', [], { name: 'Pump' });
  assert.equal(new RecoveryJournal(directory, scope).read().pending.length, 1);
  assert.deepEqual(journal.read().resources, []);
  journal.confirm(token, id, '2'.repeat(32));
  const reopened = new RecoveryJournal(directory, scope);
  assert.deepEqual(reopened.read().resources.map(r => [r.kind, r.id, r.nodeId]), [['device', id, '2'.repeat(32)]]);
  assert.deepEqual(reopened.read().pending, []);
  reopened.forget('device', id);
  assert.deepEqual(journal.read().resources, []);
});

test('An existing or malformed response ID cannot become owned; intent remains pending', t => {
  const journal = new RecoveryJournal(fixture(t), scope);
  const token = journal.begin('mnemonic', [id], {});
  assert.throws(() => journal.confirm(token, id), /existing/i);
  assert.throws(() => journal.confirm(token, '../foreign'), /ID/);
  assert.equal(journal.read().pending.length, 1);
  assert.deepEqual(journal.read().resources, []);
});

test('Scope isolates project, administrator, protocol and server; damaged journal fails closed', t => {
  const directory = fixture(t);
  const journal = new RecoveryJournal(directory, scope);
  journal.confirm(journal.begin('map', [], {}), id);
  for (const other of [{ project: 'other' }, { admin: 'other' }, { baseURL: 'https://localhost:8080' }]) {
    assert.deepEqual(new RecoveryJournal(directory, { ...scope, ...other }).read().resources, []);
  }
  const original = readFileSync(journal.file, 'utf8');
  writeFileSync(journal.file, original.replace(id, 'invalid-id'));
  assert.throws(() => journal.read(), /ID/);
  assert.equal(readFileSync(journal.file, 'utf8'), original.replace(id, 'invalid-id'));
});

test('Only permitted resource metadata can be persisted; numeric child IDs stay scoped to parent', t => {
  const journal = new RecoveryJournal(fixture(t), scope);
  assert.throws(() => journal.begin('user', [], { password: 'secret' }), /metadata/i);
  const token = journal.begin('report_tag', [], { parent: id });
  journal.confirm(token, '12');
  assert.equal(journal.read().resources[0].parent, id);
  assert.throws(() => journal.confirm(journal.begin('map', [], {}), '12'), /ID/);
  journal.cancel(journal.read().pending[0].token);
  assert.equal(journal.read().pending.length, 0);
});

test('Exclusive lock rejects a concurrent run and can be released without deleting resources', t => {
  const directory = fixture(t);
  const journal = new RecoveryJournal(directory, scope);
  const release = journal.lock();
  assert.throws(() => new RecoveryJournal(directory, scope).lock(), /running/i);
  journal.confirm(journal.begin('file_item', [], {}), id);
  release();
  const nextRelease = new RecoveryJournal(directory, scope).lock();
  nextRelease();
  assert.equal(journal.read().resources.length, 1);
});

test('Forgetting one exact resource retains roots and children with colliding numeric IDs', t => {
  const journal = new RecoveryJournal(fixture(t), scope);
  journal.confirm(journal.begin('report_tag', [], { parent: id }), '12');
  journal.confirm(journal.begin('section_trend', [], { parent: '2'.repeat(32) }), '12');
  journal.confirm(journal.begin('trend', [], { parent: '12' }), '13');
  journal.confirm(journal.begin('file_item', [], {}), '3'.repeat(32));
  journal.forget('report_tag', '12');
  assert.equal(journal.read().resources.length, 3);
  journal.forget('section_trend', '12');
  assert.deepEqual(journal.read().resources.map(item => item.kind), ['trend', 'file_item']);
});

test('SCADA tree root slash is not persisted as a parent ID; edits are not creations', () => {
  assert.deepEqual(resourceMetadata('device_group', new URL(scope.baseURL), { title: 'Station', parent_id: '/' }), { name: 'Station' });
  assert.equal(creation('/save_device//', {}), 'device');
  assert.equal(creation(`/save_device/${id}/`, {}), undefined);
  assert.equal(creation('/save_table_tag/', { table_tag_id: '12' }), undefined);
  assert.equal(creation('/save_report_tag/0/', { report_id: id }), 'report_tag');
  assert.equal(creation('/save_report_tag/12/', { report_id: id }), undefined);
});

test('Legacy numeric user IDs can be inventoried but never claimed as newly created', t => {
  const journal = new RecoveryJournal(fixture(t), scope);
  const token = journal.begin('user', ['1', '10', id], { name: 'Оператор насосной' });
  assert.deepEqual(journal.read().pending[0].before, ['1', '10', id]);
  assert.throws(() => journal.confirm(token, '11'), /Invalid created resource ID/);
  assert.throws(() => journal.confirm(token, id), /existing/i);
  journal.confirm(token, '2'.repeat(32));
  assert.equal(journal.read().resources[0].id, '2'.repeat(32));
  assert.throws(() => journal.begin('user', ['0'], {}), /Invalid recovery/);
  assert.throws(() => journal.begin('device', ['1'], {}), /Invalid recovery/);
});

test('A new alarm ID cannot claim an existing tree node', t => {
  const journal = new RecoveryJournal(fixture(t), scope);
  const token = journal.begin('alarm', [id], {});
  assert.throws(() => journal.confirm(token, '2'.repeat(32), id), /existing/i);
  assert.deepEqual(journal.read().resources, []);
});

test('Stale lock takeover fails closed while another reclamation claim exists', t => {
  const journal = new RecoveryJournal(fixture(t), scope);
  const dead = Number(spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' }).stdout.trim());
  const lockFile = `${journal.file}.lock`;
  const old = JSON.stringify({ pid: dead, token: '11111111-1111-4111-8111-111111111111' });
  writeFileSync(lockFile, old);
  writeFileSync(`${lockFile}.reclaim`, JSON.stringify({ pid: process.pid }));
  assert.throws(() => journal.lock());
  assert.equal(readFileSync(lockFile, 'utf8'), old);
  rmSync(`${lockFile}.reclaim`);
  const release = journal.lock();
  release();
});
