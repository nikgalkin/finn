import assert from 'node:assert/strict';
import test from 'node:test';
import { BlockedStorage, MemoryStorage } from './storage.mts';
import {
  SETTINGS_CACHE_KEY,
  readCachedSettings,
  writeCachedSettings,
} from '../src/lib/settingsCache.ts';

test('returns nothing when there is no cache to read', () => {
  assert.equal(readCachedSettings(null), null);
  assert.equal(readCachedSettings(new MemoryStorage()), null);
});

test('survives blocked storage in both directions', () => {
  assert.equal(readCachedSettings(new BlockedStorage()), null);
  assert.doesNotThrow(() => writeCachedSettings({ baseCurrency: 'RUB' }, new BlockedStorage()));
  assert.doesNotThrow(() => writeCachedSettings({ baseCurrency: 'RUB' }, null));
});

test('round-trips a settings object', () => {
  const storage = new MemoryStorage();
  writeCachedSettings({ baseCurrency: 'RUB', cashFlow: { enabled: true } }, storage);

  assert.deepEqual(readCachedSettings(storage), {
    baseCurrency: 'RUB',
    cashFlow: { enabled: true },
  });
});

test('ignores cache entries that are not a settings object', () => {
  const storage = new MemoryStorage();

  storage.setItem(SETTINGS_CACHE_KEY, 'not json');
  assert.equal(readCachedSettings(storage), null);

  storage.setItem(SETTINGS_CACHE_KEY, '[1, 2, 3]');
  assert.equal(readCachedSettings(storage), null);

  storage.setItem(SETTINGS_CACHE_KEY, 'null');
  assert.equal(readCachedSettings(storage), null);
});
