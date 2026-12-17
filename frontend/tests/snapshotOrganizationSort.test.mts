import assert from 'node:assert/strict';
import test from 'node:test';
import { BlockedStorage, MemoryStorage } from './storage.mts';
import {
  readSnapshotOrganizationSort,
  reconcileSnapshotOrganizationOrder,
  saveSnapshotOrganizationSort,
  snapshotOrganizationOrderNeedsApply,
  sortSnapshotOrganizations,
} from '../src/lib/snapshotOrganizationSort.ts';

const balances = (count: number) => Array.from({ length: count }, () => ({ currency: 'USD', amount: 1 }));
const organizations = [
  { id: 'gamma', name: 'Gamma', balances: balances(2) },
  { id: 'alpha', name: 'alpha', balances: balances(1) },
  { id: 'beta', name: 'Beta', balances: balances(2) },
  { id: 'delta', name: 'Delta', balances: [] },
];

test('groups organizations with the same balance count while preserving ties', () => {
  assert.deepEqual(
    sortSnapshotOrganizations(organizations, 'balance-count-desc').map(organization => organization.name),
    ['Gamma', 'Beta', 'alpha', 'Delta'],
  );
  assert.deepEqual(
    sortSnapshotOrganizations(organizations, 'balance-count-asc').map(organization => organization.name),
    ['Delta', 'alpha', 'Gamma', 'Beta'],
  );
});

test('supports alphabetical and saved organization order', () => {
  assert.deepEqual(
    sortSnapshotOrganizations(organizations, 'name').map(organization => organization.name),
    ['alpha', 'Beta', 'Delta', 'Gamma'],
  );
  assert.deepEqual(
    sortSnapshotOrganizations(organizations, 'original').map(organization => organization.name),
    organizations.map(organization => organization.name),
  );
});

test('uses the preferred organization order from settings', () => {
  assert.deepEqual(
    sortSnapshotOrganizations(
      organizations,
      'settings-order',
      ['Delta', 'Beta', 'alpha'],
    ).map(organization => organization.name),
    ['Delta', 'Beta', 'alpha', 'Gamma'],
  );
});

test('keeps existing cards fixed when balances change and only places new organizations', () => {
  const currentOrder = ['gamma', 'beta', 'alpha', 'delta'];
  const editedOrganizations = [
    { ...organizations[0], balances: [] },
    organizations[1],
    organizations[2],
    organizations[3],
  ];

  assert.deepEqual(
    reconcileSnapshotOrganizationOrder(editedOrganizations, currentOrder, 'balance-count-desc'),
    currentOrder,
  );

  assert.deepEqual(
    reconcileSnapshotOrganizationOrder(
      [...editedOrganizations, { id: 'epsilon', name: 'Epsilon', balances: balances(3) }],
      currentOrder,
      'balance-count-desc',
    ),
    [...currentOrder, 'epsilon'],
  );
  assert.equal(
    snapshotOrganizationOrderNeedsApply(editedOrganizations, currentOrder, 'balance-count-desc'),
    true,
  );
  assert.equal(
    snapshotOrganizationOrderNeedsApply(organizations, currentOrder, 'balance-count-desc'),
    false,
  );
});

test('reconciles stale and duplicate card ids without duplicating organizations', () => {
  assert.deepEqual(
    reconcileSnapshotOrganizationOrder(
      organizations,
      ['missing', 'beta', 'beta', 'gamma'],
      'name',
    ),
    ['beta', 'gamma', 'alpha', 'delta'],
  );
});

test('remembers a valid sort and safely falls back when storage is unavailable', () => {
  const storage = new MemoryStorage();
  assert.equal(readSnapshotOrganizationSort(storage), 'settings-order');

  saveSnapshotOrganizationSort('name', storage);
  assert.equal(readSnapshotOrganizationSort(storage), 'name');

  storage.setItem('finn:snapshot-organization-sort', 'unknown');
  assert.equal(readSnapshotOrganizationSort(storage), 'settings-order');
  assert.equal(readSnapshotOrganizationSort(new BlockedStorage()), 'settings-order');
  assert.doesNotThrow(() => saveSnapshotOrganizationSort('original', new BlockedStorage()));
});
