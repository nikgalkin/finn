import assert from 'node:assert/strict';
import test from 'node:test';
import { serializeSettingsForComparison } from '../src/lib/settingsComparison.ts';
import type { AppSettings } from '../src/types.ts';

const saved: AppSettings = {
  organizations: [{ name: 'Bank', color: '#8b5cf6' }, { name: 'Broker' }],
  currencies: ['RUB'],
  cashFlow: {
    enabled: true,
    applyToSnapshot: true,
    sources: [],
    taxRates: {},
    categories: []
  }
};

test('saved organization color stays clean when the settings update reorders fields', () => {
  const refreshed = {
    ...saved,
    organizations: [{ color: '#8b5cf6', name: 'Bank' }, { name: 'Broker' }],
    cashFlow: {
      enabled: true,
      sources: [],
      taxRates: {},
      categories: [],
      applyToSnapshot: true
    }
  };
  assert.notEqual(JSON.stringify(refreshed), JSON.stringify(saved));
  assert.equal(serializeSettingsForComparison(refreshed), serializeSettingsForComparison(saved));
});

test('detects unsaved color changes and organization reordering', () => {
  const changedColor = { ...saved, organizations: [{ name: 'Bank', color: '#3b82f6' }, { name: 'Broker' }] };
  const resetColor = { ...saved, organizations: [{ name: 'Bank' }, { name: 'Broker' }] };
  const reordered = { ...saved, organizations: [...saved.organizations].reverse() };
  for (const draft of [changedColor, resetColor, reordered]) {
    assert.notEqual(serializeSettingsForComparison(draft), serializeSettingsForComparison(saved));
  }
});
