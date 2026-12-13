import assert from 'node:assert/strict';
import test from 'node:test';
import {
  fetchLatestCurrencyRates,
  getExchangeRateAxes,
  getFetchedCurrencyQuote,
  getFetchedCurrencyRate,
  indexExchangeRates,
} from '../src/lib/exchangeRates.ts';
import { calculateTotals, convertAmount, convertHistoricalAmount, monthsBetween, normalizeRates, normalizeSnapshotRates } from '../src/lib/finance.ts';
import type { ParsedSnapshot } from '../src/types.ts';

const snapshot = (rates: Record<string, number | string>, balances: Array<{ amount: number; currency: string }>): ParsedSnapshot => ({
  id: 1,
  month: '2026-07',
  data: {
    rates,
    organizations: [{
      id: 'broker',
      name: 'Broker',
      balances: balances.map(balance => ({ currency: balance.currency, amount: balance.amount }))
    }]
  }
});

test('adds the base currency when the stored rates leave it implicit', () => {
  assert.deepEqual(normalizeRates({ USD: 90, EUR: 100 }, 'RUB'), { USD: 90, EUR: 100, RUB: 1 });
});

test('keeps already normalized rates untouched', () => {
  assert.deepEqual(normalizeRates({ USD: 1, EUR: 1.087, RUB: 0.011 }, 'USD'), { USD: 1, EUR: 1.087, RUB: 0.011 });
});

test('rescales rates to the base currency while preserving conversion results', () => {
  const rates = { RUB: 1, USD: 90, EUR: 100 };
  const normalized = normalizeRates(rates, 'USD');

  assert.equal(normalized.USD, 1);
  assert.ok(Math.abs(normalized.EUR - 100 / 90) < 1e-12);
  assert.ok(Math.abs(normalized.RUB - 1 / 90) < 1e-12);
  assert.equal(convertAmount(1000, 'EUR', 'USD', normalized), convertAmount(1000, 'EUR', 'USD', rates));
});

test('keeps an implicit RUB quote when switching a historical snapshot to USD', () => {
  const raw = snapshot({ USD: 90, EUR: 100 }, [{ amount: 9000, currency: 'RUB' }]);
  const normalized = normalizeSnapshotRates(raw, 'USD');

  assert.deepEqual(calculateTotals(normalized, 'USD', 'RUB'), {
    totalBase: convertHistoricalAmount(9000, 'RUB', 'USD', raw),
    totalSecondary: 9000
  });
  assert.equal(calculateTotals(normalized, 'USD').totalBase, 100);
  assert.equal(calculateTotals(normalizeSnapshotRates(normalized, 'RUB'), 'RUB').totalBase, 9000);
});

test('values balances in a base currency that the stored rates never quote', () => {
  const withoutBase = snapshot({ RUB: 0.011, EUR: 1.087 }, [
    { amount: 1000, currency: 'EUR' },
    { amount: 100000, currency: 'RUB' }
  ]);

  assert.equal(calculateTotals(withoutBase, 'USD').totalBase, 0);

  const normalized = normalizeSnapshotRates(withoutBase, 'USD');

  assert.equal(calculateTotals(normalized, 'USD').totalBase, 1000 * 1.087 + 100000 * 0.011);
});

test('reads a zero or negative base rate as an implicit one', () => {
  assert.deepEqual(normalizeRates({ USD: 0, EUR: 1.087 }, 'USD'), { USD: 1, EUR: 1.087 });
  assert.deepEqual(normalizeRates({ USD: -3, EUR: 1.087 }, 'USD'), { USD: 1, EUR: 1.087 });
});

test('parses numeric strings so a hand-edited rate still rescales', () => {
  assert.deepEqual(normalizeRates({ RUB: '1', USD: '2', EUR: '3' }, 'USD'), { RUB: 0.5, USD: 1, EUR: 1.5 });
});

test('keeps an unavailable quote at zero while carrying forward the implicit source currency', () => {
  assert.deepEqual(normalizeRates({ USD: 90, EUR: 100, GBP: 0 }, 'USD'), { USD: 1, EUR: 100 / 90, GBP: 0, RUB: 1 / 90 });
});

test('fetches latest rates from the shared primary currency source', async () => {
  const requestedUrls: string[] = [];
  const rates = await fetchLatestCurrencyRates('RUB', async url => {
    requestedUrls.push(url);
    return {
      ok: true,
      status: 200,
      json: async () => ({ rub: { usd: 0.0125, eur: 0.011 } })
    };
  });

  assert.deepEqual(rates, { usd: 0.0125, eur: 0.011 });
  assert.equal(requestedUrls.length, 1);
  assert.match(requestedUrls[0], /currencies\/rub\.json$/);
});

test('falls back to the secondary latest-rate source', async () => {
  let requestCount = 0;
  const rates = await fetchLatestCurrencyRates('USD', async () => {
    requestCount += 1;
    return requestCount === 1
      ? { ok: false, status: 503, json: async () => ({}) }
      : { ok: true, status: 200, json: async () => ({ usd: { rub: 80 } }) };
  });

  assert.equal(requestCount, 2);
  assert.equal(rates.rub, 80);
});

test('uses the USD quote as the latest USDT reference', () => {
  assert.equal(getFetchedCurrencyRate({ usd: 0.0125 }, 'USDT'), 0.0125);
  assert.equal(getFetchedCurrencyRate({ usd: 0 }, 'USDT'), null);
});

test('chooses a readable fetched quote and honors an existing quote direction', () => {
  assert.deepEqual(
    getFetchedCurrencyQuote({ rub: 80 }, 'RUB'),
    { rate: 80, direction: 'buy-per-spend' },
  );
  assert.deepEqual(
    getFetchedCurrencyQuote({ rub: 80 }, 'RUB', 'spend-per-buy'),
    { rate: 0.0125, direction: 'spend-per-buy' },
  );
  assert.equal(getFetchedCurrencyQuote({}, 'RUB'), null);
});

test('plots late-appearing high exchange rates on a separate axis from comparable smaller quotes', () => {
  const points = [
    { USD: 90, EUR: 100, UZS: 140, UZS_isInverted: true },
    { USD: 83, EUR: 98, USDT: 83, UZS: 150, UZS_isInverted: true, BTC: 5_800_000 },
    { USD: 79, EUR: 92, USDT: 79, UZS: 140, UZS_isInverted: true, BTC: 3_900_000 }
  ];
  assert.deepEqual(getExchangeRateAxes(points, ['BTC', 'USD', 'EUR', 'USDT', 'UZS']), {
    BTC: 'right', USD: 'left', EUR: 'left', USDT: 'left', UZS: 'left'
  });
});

test('uses the first available quote to choose the axis when rates have comparable magnitudes', () => {
  const points = [
    { USD: 90 },
    { USD: 83, UZS: 150, UZS_isInverted: true }
  ];
  assert.deepEqual(getExchangeRateAxes(points, ['USD', 'UZS']), { USD: 'left', UZS: 'right' });
});

test('indexes each currency from its own first available quote in the selected period', () => {
  const points = [
    { month: '2026-09', USD: 80, BTC: 0 },
    { month: '2026-10', USD: 100, BTC: 6_000_000 },
    { month: '2026-11', BTC: 4_500_000 }
  ];
  const result = indexExchangeRates(points, ['USD', 'BTC']);
  assert.deepEqual(result.map(({ USD, BTC }) => [USD, BTC]), [[100, undefined], [125, 100], [undefined, 75]]);
  assert.equal(result[2].BTC_actualRate, 4_500_000);
  assert.equal(points[1].USD, 100);
  assert.equal(indexExchangeRates(points.slice(1), ['USD'])[0].USD, 100);
});

test('keeps the index and actual quote in the same direction across parity', () => {
  const points = [
    { month: '2026-10', USD: 2, USD_isInverted: true },
    { month: '2026-11', USD: 1.25, USD_isInverted: false }
  ];
  const result = indexExchangeRates(points, ['USD']);
  assert.deepEqual(result.map(({ USD }) => USD), [100, 40]);
  assert.equal(result[1].USD_actualRate, 0.8);
  assert.equal(result[1].USD_isInverted, true);
});

test('counts the calendar months a snapshot covers, including skipped ones', () => {
  assert.equal(monthsBetween('2026-01', '2026-02'), 1);
  assert.equal(monthsBetween('2026-01', '2026-06'), 5);
  assert.equal(monthsBetween('2025-11', '2026-02'), 3);
  assert.equal(monthsBetween('2026-02', '2026-01'), -1);
  assert.equal(monthsBetween('', '2026-01'), 0);
});

test('leaves a missing reporting currency unquoted when the snapshot has a different reference', () => {
  assert.deepEqual(normalizeRates({ USD: 1, RUB: 0.01 }, 'EUR'), { USD: 1, RUB: 0.01 });
});
