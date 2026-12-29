import assert from 'node:assert/strict';
import test from 'node:test';
import { restoreDraftOrganizations } from '../src/lib/draftOrganizations.ts';
import { MemoryStorage } from './storage.mts';
import {
  listSnapshotDrafts,
  importSnapshotDraft,
  snapshotDraftKey,
  readSnapshotDraft,
  removeSnapshotDraft,
  writeSnapshotDraft
} from '../src/lib/snapshotDraftStorage.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-07-22T10:00:00Z').getTime();
const data = { rates: { RUB: 1 }, organizations: [] };

test('keeps snapshot drafts for 90 days and removes older drafts', () => {
  const storage = new MemoryStorage();
  const activeKey = 'finn_draft_2026-07';
  const expiredKey = 'finn_draft_2026-06';

  writeSnapshotDraft(activeKey, { data, currentMonth: '2026-07', durationSeconds: 10, timestamp: NOW - 90 * DAY_MS }, storage);
  writeSnapshotDraft(expiredKey, { data, currentMonth: '2026-06', durationSeconds: 20, timestamp: NOW - (90 * DAY_MS + 1) }, storage);

  assert.ok(readSnapshotDraft(activeKey, storage, NOW));
  assert.equal(readSnapshotDraft(expiredKey, storage, NOW), null);
  assert.equal(storage.getItem(expiredKey), null);
});

test('lists valid legacy drafts newest first and builds routes', () => {
  const storage = new MemoryStorage();
  storage.setItem('finn_draft_new', JSON.stringify({ data, currentMonth: '2026-08', durationSeconds: 1, timestamp: NOW - 100 }));
  storage.setItem('finn_draft_copy_2026-06', JSON.stringify({ data, currentMonth: '2026-07', durationSeconds: 2, timestamp: NOW }));

  const drafts = listSnapshotDrafts(null, storage, NOW);

  assert.deepEqual(drafts.map(draft => draft.route), ['/snapshot/copy/2026-06', '/snapshot/new']);
  assert.ok(drafts.every(draft => draft.version === 1));
  assert.ok(drafts.every(draft => draft.snapshotRevision === undefined));
});

test('removes malformed snapshot drafts without affecting unrelated local storage', () => {
  const storage = new MemoryStorage();
  storage.setItem('finn_draft_2026-07', JSON.stringify({ timestamp: NOW }));
  storage.setItem('other-feature', 'keep me');

  assert.deepEqual(listSnapshotDrafts(null, storage, NOW), []);
  assert.equal(storage.getItem('finn_draft_2026-07'), null);
  assert.equal(storage.getItem('other-feature'), 'keep me');
});

test('removes only the selected snapshot draft', () => {
  const storage = new MemoryStorage();
  const removedKey = 'finn_draft_2026-07';
  const keptKey = 'finn_draft_2026-06';
  writeSnapshotDraft(removedKey, { data, currentMonth: '2026-07', durationSeconds: 10, timestamp: NOW }, storage);
  writeSnapshotDraft(keptKey, { data, currentMonth: '2026-06', durationSeconds: 20, timestamp: NOW }, storage);

  removeSnapshotDraft(removedKey, storage);

  assert.equal(storage.getItem(removedKey), null);
  assert.ok(storage.getItem(keptKey));
});

test('preserves the original revision and compact change summary', () => {
  const storage = new MemoryStorage();
  const key = 'finn_draft_2026-07';
  const changeSummary = {
    organizationsAdded: 1,
    organizationsRemoved: 0,
    organizationsUpdated: 0,
    balancesAdded: 0,
    balancesRemoved: 0,
    balancesUpdated: 2,
    ratesChanged: 1,
    notesChanged: 0,
    monthChanged: false
  };

  writeSnapshotDraft(key, {
    data, currentMonth: '2026-07', durationSeconds: 10, timestamp: NOW,
    snapshotRevision: 'original-revision', changeSummary
  }, storage);

  const saved = readSnapshotDraft(key, storage, NOW);
  assert.equal(saved?.snapshotRevision, 'original-revision');
  assert.deepEqual(saved?.changeSummary, changeSummary);
});

test('draft reads, lists and removals are isolated across databases at the same origin', () => {
  const storage = new MemoryStorage();
  const draft = { data, currentMonth: '2026-07', durationSeconds: 42, timestamp: Date.now() };
  for (const suffix of ['new', '2026-07', 'copy_2026-06']) {
    const key = snapshotDraftKey('personal', suffix);
    writeSnapshotDraft(key, draft, storage);
    assert.equal(readSnapshotDraft(snapshotDraftKey('demo-1', suffix), storage), null);
    removeSnapshotDraft(snapshotDraftKey('other', suffix), storage);
    assert.ok(readSnapshotDraft(key, storage));
  }
  assert.deepEqual(listSnapshotDrafts('personal', storage).map(row => row.route),
    ['/snapshot/new', '/snapshot/2026-07', '/snapshot/copy/2026-06']);
  for (const scope of ['demo-1', 'other', '', null]) assert.deepEqual(listSnapshotDrafts(scope, storage), []);
  assert.equal(writeSnapshotDraft(snapshotDraftKey('', 'new'), draft, storage), false);
});

test('older drafts require import, never overwrite a draft or trust IDs from an unknown database', () => {
  const storage = new MemoryStorage();
  const key = 'finn_draft_new';
  const target = snapshotDraftKey('personal', 'new');
  const old = { ...data, organizations: [{ id: 1, name: 'My Bank', comment: 'Private', balances: [] }] };
  const draft = { data: old, currentMonth: '2026-07', durationSeconds: 42, timestamp: Date.now(), snapshotRevision: 'rev' };
  writeSnapshotDraft(key, draft, storage);
  assert.deepEqual(listSnapshotDrafts('personal', storage), []);
  assert.equal(importSnapshotDraft('demo-1', key, storage), false);
  writeSnapshotDraft(target, { ...draft, data }, storage);
  assert.equal(importSnapshotDraft('personal', key, storage), false);
  assert.deepEqual(readSnapshotDraft(target, storage)?.data, data);
  removeSnapshotDraft(target, storage);
  assert.equal(importSnapshotDraft('personal', key, storage), true);
  assert.equal(readSnapshotDraft(key, storage), null);
  const imported = readSnapshotDraft(target, storage)!;
  assert.equal(imported.snapshotRevision, 'rev');
  const other = [{ id: 1, name: 'Honey Pot Bank' }];
  assert.equal(restoreDraftOrganizations(imported.data, other, imported.unscoped).organizations[0].id, -1);
  const restored = restoreDraftOrganizations(imported.data, [...other, { id: 3, name: 'My Bank' }], imported.unscoped);
  assert.equal(restored.organizations[0].id, 3);
  writeSnapshotDraft(target, { ...draft, data: restored }, storage);
  assert.deepEqual(readSnapshotDraft(target, storage)?.originalDraft?.data, old);
});

test('failed import keeps the only copy of an older draft when storage is full', () => {
  const storage = new MemoryStorage();
  const key = 'finn_draft_2026-07';
  const draft = { data, currentMonth: '2026-07', durationSeconds: 5, timestamp: Date.now() };
  writeSnapshotDraft(key, draft, storage);
  const before = storage.getItem(key);
  storage.setItem = () => { throw new Error('QuotaExceededError'); };
  assert.equal(importSnapshotDraft('personal', key, storage), false);
  assert.ok(before);
  assert.equal(storage.getItem(key), before);
  assert.equal(storage.length, 1);
});
