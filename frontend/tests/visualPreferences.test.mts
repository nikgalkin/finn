import assert from 'node:assert/strict';
import test from 'node:test';
import { BlockedStorage, MemoryStorage } from './storage.mts';
import { readVisualPreferences } from '../src/lib/visualPreferences.ts';

const defaults = {
  loader: 'bmo',
  logo: 'plain',
  logoGradient: true,
  netWorthCard: 'split',
  netWorthStrip: 'allocation'
};

test('falls back to defaults when the browser blocks storage access', () => {
  assert.deepEqual(readVisualPreferences(null), defaults);
  assert.deepEqual(readVisualPreferences(new BlockedStorage()), defaults);
});

test('reads stored choices and keeps the gradient on unless it was turned off', () => {
  const storage = new MemoryStorage();
  storage.setItem('finn:loader-choice', 'marceline');
  storage.setItem('finn:logo-choice', 'face');

  assert.deepEqual(readVisualPreferences(storage), {
    ...defaults,
    loader: 'marceline',
    logo: 'face',
  });

  storage.setItem('finn:logo-gradient', 'false');
  assert.equal(readVisualPreferences(storage).logoGradient, false);
});

test('reads the net worth card choice and ignores unknown layouts', () => {
  const storage = new MemoryStorage();
  storage.setItem('finn:net-worth-card', 'classic');
  assert.equal(readVisualPreferences(storage).netWorthCard, 'classic');

  storage.setItem('finn:net-worth-card', 'stacked');
  assert.equal(readVisualPreferences(storage).netWorthCard, 'split');
});

test('reads the net worth strip choice and ignores unknown content', () => {
  const storage = new MemoryStorage();
  storage.setItem('finn:net-worth-strip', 'history');
  assert.equal(readVisualPreferences(storage).netWorthStrip, 'history');

  storage.setItem('finn:net-worth-strip', 'sparkline');
  assert.equal(readVisualPreferences(storage).netWorthStrip, 'allocation');
});

test('accepts the standard loader choice', () => {
  const storage = new MemoryStorage();
  storage.setItem('finn:loader-choice', 'standard');

  assert.equal(readVisualPreferences(storage).loader, 'standard');
});

test('ignores choices that no longer exist', () => {
  const storage = new MemoryStorage();
  storage.setItem('finn:logo-choice', 'stacked');
  storage.setItem('finn:loader-choice', 'jake');

  assert.deepEqual(readVisualPreferences(storage), defaults);
});
