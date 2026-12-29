import assert from 'node:assert/strict';
import test from 'node:test';
import { copySnapshotOrganizations, restoreDraftOrganizations } from '../src/lib/draftOrganizations.ts';
import { mergeAssignedOrganizationIds, normalizeOrganizations } from '../src/lib/organizationSettings.ts';
import { readSnapshotDraft, removeSnapshotDraft, writeSnapshotDraft } from '../src/lib/snapshotDraftStorage.ts';
import { buildTreeDiffData } from '../src/lib/snapshotDiff.ts';
import type { SnapshotDraftData } from '../src/types.ts';
import { MemoryStorage } from './storage.mts';

const organizations = normalizeOrganizations([{ id: 7, name: 'Банк', country: 'RUS' }, { id: 5, name: 'Broker', archivedAt: '2026' }]);
const legacy = (names: string[]): SnapshotDraftData => JSON.parse(JSON.stringify({
  rates: { USD: 1 },
  organizations: names.map((name, i) => ({
    name, id: 'uuid-' + i, country: 'GBR', comment: 'original', balances: [{ amount: '110 + 5', currency: 'USD' }]
  }))
}));

test('old draft keeps its balances and historical country, including archived organizations', () => {
  const before = legacy([' БАНК ', 'Broker', 'Missing']);
  const next = restoreDraftOrganizations(before, organizations);
  assert.deepEqual(next.organizations.map(org => org.id), [7, 5, -3]);
  assert.deepEqual(next.organizations[0], { ...before.organizations[0], id: 7, name: 'Банк' });
  assert.deepEqual(restoreDraftOrganizations(next, [{ name: 'Renamed', id: 7 }]).organizations.map(org => org.name),
    ['Renamed', 'Broker', 'Missing']);
  assert.deepEqual(restoreDraftOrganizations(legacy(['Broker', 'Broker']), organizations).organizations.map(org => org.id), [-1, -2]);
});

test('autosave retains the pre-upgrade draft until the draft is cleared', () => {
  const storage = new MemoryStorage();
  const before = { data: legacy(['Broker']), currentMonth: '2026-01', timestamp: Date.now(), durationSeconds: 12 };
  writeSnapshotDraft('draft', before, storage);
  const after = { ...before, data: restoreDraftOrganizations(before.data, organizations) };
  writeSnapshotDraft('draft', after, storage);
  writeSnapshotDraft('draft', after, storage);
  const result = readSnapshotDraft('draft', storage);
  assert.deepEqual(result?.originalDraft?.data, before.data);
  assert.equal(result?.data.organizations[0].id, 5);
  removeSnapshotDraft('draft', storage);
  assert.equal(readSnapshotDraft('draft', storage), null);
});

test('an organization rename does not create fake balance changes in Diff', () => {
  const snapshot = (name: string) => ({
    month: '2026-01', id: 1, data: { rates: { USD: 1 }, organizations: [
      { name, id: 7, balances: [{ amount: 1, currency: 'USD' }, { amount: 2, currency: 'USD' }] }
    ] }
  });
  assert.deepEqual(buildTreeDiffData(snapshot('New'), snapshot('Old'), true), []);
  const rows = buildTreeDiffData(snapshot('New'), snapshot('Old'), false);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].orgName, 'New');
  assert.equal(rows[0].balances[0].currentAmt, 3);
});

test('both copy paths skip archived names by ID and leave old notes and countries intact', () => {
  const data = restoreDraftOrganizations(legacy(['Банк', 'Broker']), organizations);
  data.organizations[0].balances[0].comment = 'old deposit';
  const copied = copySnapshotOrganizations(data, organizations);
  assert.equal(copied.length, 1);
  assert.equal(copied[0].id, 7);
  assert.equal(copied[0].country, 'RUS');
  assert.equal(copied[0].comment, '');
  assert.equal(copied[0].balances[0].comment, '');
  assert.equal(data.organizations[0].country, 'GBR');
  assert.equal(data.organizations[0].balances[0].comment, 'old deposit');
});

test('pending settings save keeps IDs across edits, reordering and further additions', () => {
  const submitted = [{ id: 8, name: 'A' }, { id: -1, name: 'B' }, { id: -2, name: 'C' }];
  assert.deepEqual(normalizeOrganizations(submitted).map(row => row.id), [8, undefined, undefined]);
  const saved = [submitted[0], { id: 9, name: 'B' }, { id: 10, name: 'C' }];
  const current = [{ ...submitted[2], name: 'Renamed' }, submitted[0], { id: -3, name: 'D' }, { ...submitted[1], country: 'GBR' }];
  const next = mergeAssignedOrganizationIds(current, submitted, saved);
  assert.deepEqual(next, [{ id: 10, name: 'Renamed' }, submitted[0], current[2], { id: 9, name: 'B', country: 'GBR' }]);
  assert.deepEqual(normalizeOrganizations(next).map(row => row.id), [10, 8, undefined, 9]);
});
