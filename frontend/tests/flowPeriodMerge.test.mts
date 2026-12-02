import assert from 'node:assert/strict';
import test from 'node:test';
import { flowEntryToPeriodDraft, serializeFlowPeriodEntries } from '../src/lib/cashFlow.ts';
import { mergeFlowPeriodDrafts, resolveFlowPeriodMerge } from '../src/lib/flowPeriodMerge.ts';
import { findFlowSnapshotRows, newFlowSnapshotChanges, previewFlowSnapshotAmounts } from '../src/lib/flowSnapshot.ts';
import type { FlowEntry } from '../src/types.ts';

const movement = (id: number, overrides: Partial<FlowEntry> = {}): FlowEntry => ({
  id,
  month: '2026-07',
  entryType: 'external',
  direction: 'in',
  counterparty: 'Employer',
  account: 'Bank',
  tag: 'cash',
  currency: 'USD',
  amount: 100,
  taxRate: 0,
  category: 'salary',
  comment: '',
  toAccount: '',
  toTag: '',
  toCurrency: '',
  toAmount: 0,
  ...overrides
});

test('rebases local changes and additions onto the latest month', () => {
  const original = [movement(2), movement(1)];
  const drafts = [
    { ...flowEntryToPeriodDraft(original[0]), amount: '125.00' },
    flowEntryToPeriodDraft(original[1]),
    { ...flowEntryToPeriodDraft(movement(4)), id: undefined, clientID: 'new-row', amount: '9' }
  ];
  const latest = [movement(3), movement(2, { comment: 'Saved elsewhere' })];
  const merged = resolveFlowPeriodMerge(mergeFlowPeriodDrafts(original, drafts, latest), {});

  assert.deepEqual(merged?.map(draft => [draft.id, draft.amount, draft.comment]), [
    [3, '100', ''],
    [2, '125.00', 'Saved elsewhere'],
    [undefined, '9', '']
  ]);
});

test('requires an explicit choice for competing movement details and keeps other edits', () => {
  const original = [movement(1)];
  const drafts = [{ ...flowEntryToPeriodDraft(original[0]), amount: '125', comment: 'My note' }];
  const latest = [movement(1, { amount: 200, currency: 'EUR' })];
  const items = mergeFlowPeriodDrafts(original, drafts, latest);

  assert.equal(resolveFlowPeriodMerge(items, {}), null);
  const mine = resolveFlowPeriodMerge(items, { 1: 'mine' });
  const saved = resolveFlowPeriodMerge(items, { 1: 'saved' });
  assert.deepEqual(mine?.map(draft => [draft.amount, draft.currency, draft.comment]), [['125', 'USD', 'My note']]);
  assert.deepEqual(saved?.map(draft => [draft.amount, draft.currency, draft.comment]), [['200', 'EUR', 'My note']]);
});

test('merges the amount and category of the same movement independently', () => {
  const original = [movement(1)];
  const amountDraft = { ...flowEntryToPeriodDraft(original[0]), amount: '125' };
  const categoryDraft = { ...flowEntryToPeriodDraft(original[0]), category: 'bonus' };
  for (const [draft, latest] of [
    [amountDraft, movement(1, { category: 'bonus' })],
    [categoryDraft, movement(1, { amount: 125 })]
  ] as const) {
    const result = resolveFlowPeriodMerge(mergeFlowPeriodDrafts(original, [draft], [latest]), {});
    assert.deepEqual(result?.map(row => [row.amount, row.category]), [['125', 'bonus']]);
  }
});

test('keeps the category tied to the choice when a movement becomes a transfer', () => {
  const original = [movement(1)];
  const draft = flowEntryToPeriodDraft(movement(1, {
    entryType: 'transfer', direction: 'out', toAccount: 'Savings', toCurrency: 'USD', toAmount: 100, category: ''
  }));
  const items = mergeFlowPeriodDrafts(original, [draft], [movement(1, { category: 'bonus' })]);
  assert.equal(resolveFlowPeriodMerge(items, {}), null);
  assert.equal(resolveFlowPeriodMerge(items, { 1: 'mine' })?.[0].category, '');
  assert.equal(resolveFlowPeriodMerge(items, { 1: 'saved' })?.[0].category, 'bonus');
});

test('distinguishes editing a deleted movement from deleting an edited movement', () => {
  const original = [movement(2), movement(1)];
  const drafts = [{ ...flowEntryToPeriodDraft(original[0]), comment: 'Keep this note' }];
  const items = mergeFlowPeriodDrafts(original, drafts, [movement(1, { amount: 200 })]);

  assert.equal(resolveFlowPeriodMerge(items, { 1: 'saved' }), null);
  assert.deepEqual(resolveFlowPeriodMerge(items, { 1: 'mine', 2: 'saved' }), []);
  const chosen = resolveFlowPeriodMerge(items, { 1: 'saved', 2: 'mine' });
  assert.deepEqual(chosen?.map(draft => [draft.id, draft.amount, draft.comment]), [
    [1, '200', ''],
    [undefined, '100', 'Keep this note']
  ]);
});

test('recognizes already-applied edits and ignores inactive transfer fields', () => {
  const original = [movement(1)];
  const drafts = [{ ...flowEntryToPeriodDraft(original[0]), amount: '125.00', toCurrency: 'EUR', toAmount: '5' }];
  const items = mergeFlowPeriodDrafts(original, drafts, [movement(1, { amount: 125 })]);
  assert.equal(Number(resolveFlowPeriodMerge(items, {})?.[0].amount), 125);
});

test('resolves an identical saved movement and keeps its balance preview through another rebase', () => {
  const recorded = movement(1);
  const draft = { ...flowEntryToPeriodDraft(recorded), id: undefined, clientID: 'unsaved' };
  const items = mergeFlowPeriodDrafts([], [draft], [recorded]);

  assert.equal(resolveFlowPeriodMerge(items, {}), null);
  assert.deepEqual(resolveFlowPeriodMerge(items, { 1: 'mine' })?.map(item => item.id), [1, undefined]);
  const recovered = resolveFlowPeriodMerge(items, { 1: 'saved' });
  assert.ok(recovered);
  assert.deepEqual(recovered.map(item => item.id), [1]);

  const latest = { ...recorded, comment: 'Recorded elsewhere' };
  const rebased = resolveFlowPeriodMerge(mergeFlowPeriodDrafts([recorded], recovered, [latest]), {});
  assert.ok(rebased);
  assert.deepEqual(serializeFlowPeriodEntries(rebased), serializeFlowPeriodEntries([flowEntryToPeriodDraft(latest)]));

  const changes = newFlowSnapshotChanges([latest], rebased);
  assert.deepEqual(changes.map(({ flowId, delta, requiresConfirmation }) => ({ flowId, delta, requiresConfirmation })), [
    { flowId: 1, delta: 100, requiresConfirmation: true }
  ]);
  const rows = findFlowSnapshotRows(changes, [{ id: 'bank', name: 'Bank', balances: [{ currency: 'USD', amount: 50, tags: ['cash'] }] }]);
  assert.deepEqual(previewFlowSnapshotAmounts(rows, {}).amounts, []);
  assert.deepEqual(previewFlowSnapshotAmounts(rows, { '1-source': { rowKey: '0-0', checked: true } }).amounts, [
    { organizationIndex: 0, balanceIndex: 0, amount: 150 }
  ]);
  assert.deepEqual(newFlowSnapshotChanges([latest], [flowEntryToPeriodDraft(latest)], changes), changes);
  assert.deepEqual(newFlowSnapshotChanges([], [], changes), []);
});

test('recovers the submitted movement after a lost response even if the draft amount changed', () => {
  const recorded = movement(1);
  const submitted = { ...flowEntryToPeriodDraft(recorded), id: undefined, clientID: 'unsaved' };
  const edited = { ...submitted, amount: '125' };
  const items = mergeFlowPeriodDrafts([], [edited], [recorded], [submitted]);

  assert.equal(resolveFlowPeriodMerge(items, {}), null);
  assert.deepEqual(resolveFlowPeriodMerge(items, { 1: 'saved' })?.map(row => [row.id, row.amount]), [[1, '100']]);
  const merged = resolveFlowPeriodMerge(items, { 1: 'mine' });
  assert.ok(merged);
  assert.deepEqual(serializeFlowPeriodEntries(merged).map(row => [row.id, row.amount]), [[1, 125]]);
  assert.deepEqual(newFlowSnapshotChanges([{ ...recorded, amount: 125 }], merged)
    .map(change => [change.flowId, change.delta, change.requiresConfirmation]), [[1, 125, true]]);
  assert.deepEqual(resolveFlowPeriodMerge(mergeFlowPeriodDrafts([], [edited], [], [submitted]), {}), [edited]);

  const savedWithNote = { ...recorded, comment: 'Edited elsewhere' };
  const ambiguous = mergeFlowPeriodDrafts([], [edited], [savedWithNote], [submitted]);
  assert.equal(resolveFlowPeriodMerge(ambiguous, {}), null);
  assert.deepEqual(resolveFlowPeriodMerge(ambiguous, { unsaved: 'saved' })?.map(row => row.id), [1]);
  const linked = resolveFlowPeriodMerge(ambiguous, { unsaved: recorded.id });
  assert.ok(linked);
  assert.deepEqual(serializeFlowPeriodEntries(linked).map(row => [row.id, row.amount, row.comment]),
    [[1, 125, 'Edited elsewhere']]);
  const preview = newFlowSnapshotChanges([{ ...savedWithNote, amount: 125 }], linked);
  assert.deepEqual(preview.map(row => [row.flowId, row.delta, row.requiresConfirmation]), [[1, 125, true]]);
});

test('requires a recovery choice when a movement was moved after the save response was lost', () => {
  const moved = movement(2, { month: '2026-08' });
  const submitted = { ...flowEntryToPeriodDraft(moved), id: undefined, clientID: 'unsaved' };
  const edited = { ...submitted, amount: '125' };
  const items = mergeFlowPeriodDrafts([], [edited], [], [submitted], [moved]);

  assert.equal(resolveFlowPeriodMerge(items, {}), null);
  assert.ok('conflict' in items[0]);
  assert.deepEqual(items[0].conflict.unconfirmed?.moved, moved);
  assert.deepEqual(resolveFlowPeriodMerge(items, { unsaved: 'saved' }), []);
  assert.equal(resolveFlowPeriodMerge(items, { unsaved: moved.id }), null);

  const identicalInJuly = movement(3);
  const both = mergeFlowPeriodDrafts([], [edited], [identicalInJuly], [submitted], [moved]);
  assert.equal(resolveFlowPeriodMerge(both, {}), null);
  assert.deepEqual(resolveFlowPeriodMerge(both, { unsaved: 'saved' })?.map(row => [row.id, row.amount]), [[3, '100']]);

  const beforeMove = { ...moved, month: '2026-07' };
  const linked = { ...edited, id: moved.id, reviewRecovered: true as const };
  const rebased = mergeFlowPeriodDrafts([beforeMove], [linked], [], [], [moved]);
  assert.ok('conflict' in rebased[0]);
  assert.deepEqual(rebased[0].conflict.unconfirmed?.moved, moved);
  assert.deepEqual(resolveFlowPeriodMerge(rebased, { [moved.id]: 'saved' }), []);
});
