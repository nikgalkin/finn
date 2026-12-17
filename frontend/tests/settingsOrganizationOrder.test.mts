import assert from 'node:assert/strict';
import test from 'node:test';
import { moveActiveOrganization } from '../src/lib/settingsOrganizationOrder.ts';
import { createOrganizationColorLookup, normalizeOrganizations, mcpAliasErrors } from '../src/lib/organizationSettings.ts';

const organizations = [
  { name: 'Alpha' },
  { name: 'Archived', archivedAt: '2026-01-01T00:00:00.000Z' },
  { name: 'Beta' },
  { name: 'Gamma' },
];

test('moves active organizations while leaving archived slots untouched', () => {
  assert.deepEqual(
    moveActiveOrganization(organizations, 0, 3).map(organization => organization.name),
    ['Beta', 'Archived', 'Gamma', 'Alpha'],
  );
  assert.deepEqual(
    moveActiveOrganization(organizations, 3, 0).map(organization => organization.name),
    ['Gamma', 'Archived', 'Alpha', 'Beta'],
  );
});

test('ignores invalid moves involving archived organizations', () => {
  assert.deepEqual(moveActiveOrganization(organizations, 0, 0), organizations);
  assert.deepEqual(moveActiveOrganization(organizations, 0, 1), organizations);
  assert.deepEqual(moveActiveOrganization(organizations, 1, 2), organizations);
});

test('organization colors survive a settings round trip and follow the organization when reordered', () => {
  const fromStorage = normalizeOrganizations([
    'Legacy Bank',
    { name: 'Archived', color: '#ee5500', archivedAt: '2026-01-01T00:00:00.000Z' },
    { name: 'Broker', country: ' usa ', color: ' #00AEFF ' },
    { name: 'Automatic', color: 'not a color' }
  ]);
  const reordered = moveActiveOrganization(fromStorage, 2, 0);
  const reloaded = normalizeOrganizations(JSON.parse(JSON.stringify(reordered)));
  assert.equal(reloaded[0].name, 'Broker');
  assert.equal(reloaded[0].country, 'USA');
  assert.equal(reloaded[1].archivedAt, '2026-01-01T00:00:00.000Z');

  const getColor = createOrganizationColorLookup(reloaded);
  assert.equal(getColor(' broker '), '#00aeff');
  assert.equal(getColor('ARCHIVED'), '#ee5500');
  assert.equal(getColor('Legacy Bank'), undefined);
  assert.equal(getColor('Automatic'), undefined);
  assert.equal(getColor('Other'), undefined);
});

test('resetting an organization color removes the override from the saved settings', () => {
  const [organization] = normalizeOrganizations([{ name: 'Bank', country: 'GBR', color: '#abc123' }]);
  const reset = normalizeOrganizations([{ ...organization, color: undefined }]);
  assert.deepEqual(JSON.parse(JSON.stringify(reset)), [{ name: 'Bank', country: 'GBR' }]);
  assert.equal(createOrganizationColorLookup(reset)('Bank'), undefined);
});

test('MCP aliases survive reordering, archiving and the settings round trip', () => {
  const loaded = normalizeOrganizations([
    'Legacy',
    { name: 'Old', archivedAt: '2026-01-01', mcpAlias: '  Pension  ' },
    { name: 'Private', mcpAlias: ' Main Bank ', country: 'usa', color: '#AABBCC' }
  ]);
  const saved = moveActiveOrganization(loaded, 2, 0);
  const reloaded = normalizeOrganizations(JSON.parse(JSON.stringify(saved)));
  assert.deepEqual(reloaded.map(org => [org.name, org.mcpAlias]), [
    ['Private', 'Main Bank'], ['Old', 'Pension'], ['Legacy', undefined]
  ]);
  const [cleared] = normalizeOrganizations([{ ...reloaded[0], mcpAlias: ' ' }]);
  assert.deepEqual(JSON.parse(JSON.stringify(cleared)), { name: 'Private', country: 'USA', color: '#aabbcc' });
});

test('MCP aliases must be distinct from each other and from all names, including archived ones', () => {
  const rows = [
    { name: 'First', mcpAlias: ' Savings ' },
    { name: 'Second', archivedAt: '2026-01-01', mcpAlias: 'sAvInGs' },
    { name: 'Third', mcpAlias: '  SECOND' },
    { name: '', mcpAlias: 'No account' },
    { name: 'Last' }
  ];
  for (const kind of ['organization', 'counterparty', 'category'] as const) {
    const errors = mcpAliasErrors(rows, kind);
    assert.deepEqual([...errors.keys()], [0, 1, 2, 3], kind);
    assert.match(errors.get(2)!, new RegExp(kind));
  }
});
