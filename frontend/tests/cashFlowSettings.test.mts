import assert from 'node:assert/strict';
import test from 'node:test';
import { flowSourceRows, serializeFlowSources } from '../src/lib/cashFlowSettings.ts';

test('Cash Flow aliases and tax rates follow their source through edits and removal', () => {
  const rows = flowSourceRows({
    enabled: true, categories: [], sources: ['Employer', 'Shop', 'Other'],
    taxRates: { Employer: 6 }, mcpAliases: { Employer: 'Work', Shop: 'Market' }
  });
  assert.equal(rows[2].mcpAlias, '');
  rows[0].name = 'Shop';
  assert.deepEqual(rows.map(row => row.mcpAlias), ['Work', 'Market', '']);
  rows[0].name = ' New company ';
  rows[0].mcpAlias = ' Main job ';
  rows.splice(1, 1);
  const saved = serializeFlowSources(rows);
  assert.deepEqual(saved, {
    sources: ['New company', 'Other'],
    taxRates: { 'New company': 6, Other: 0 },
    mcpAliases: { 'New company': 'Main job' }
  });
  const reloaded = flowSourceRows({ enabled: true, categories: [], ...saved });
  assert.equal(reloaded[0].mcpAlias, 'Main job');
  reloaded[0].mcpAlias = ' ';
  assert.deepEqual(serializeFlowSources(reloaded).mcpAliases, {});
});
