import assert from 'node:assert/strict';
import test from 'node:test';
import { buildPurchasePriceBreakdown, buildPurchasePriceHistory, calculatePurchasePrices, comparePurchasePrice, getMonthlyPurchases } from '../src/lib/purchasePrices.ts';
import type { FlowEntry, ParsedSnapshot } from '../src/types.ts';

const snapshot = (month: string, organizations: ParsedSnapshot['data']['organizations'] = []): ParsedSnapshot => ({
  id: 1,
  month,
  data: { rates: { USD: 1 }, sourceRates: { RUB: 1, USD: 80, UZS: 0.0064 }, organizations }
});

const transfer = (entry: Partial<FlowEntry> & Pick<FlowEntry, 'id' | 'month' | 'amount' | 'toAmount'>): FlowEntry => ({
  entryType: 'transfer', direction: 'out', counterparty: '', account: 'Broker',
  tag: '', currency: 'USD', taxRate: 0, category: '', comment: '',
  toAccount: 'Broker', toTag: '', toCurrency: 'BTC', ...entry
});

test('weights priced exchanges through the latest snapshot month and measures the covered balance', () => {
  const report = calculatePurchasePrices([
    snapshot('2026-12', [{ id: 'broker', name: 'Broker', balances: [
      { currency: 'BTC', amount: 0.01 },
      { currency: 'BTC', amount: 0.01 },
      { currency: 'USDT', amount: 50 },
      { currency: 'RUB', amount: -500 }
    ] }]),
    snapshot('2026-02')
  ], [
    transfer({ id: 1, month: '2026-02', amount: 100, toAmount: 0.002 }),
    transfer({ id: 2, month: '2026-06', currency: 'USDT', amount: 540, toAmount: 0.008 }),
    transfer({ id: 3, month: '2026-12', currency: 'UZS', amount: 2_500_000, toAmount: 0.004 }),
    transfer({ id: 4, month: '2026-12', currency: 'EUR', amount: 150, toAmount: 0.003 }),
    transfer({ id: 5, month: '2027-01', amount: 240, toAmount: 0.004 })
  ]);

  assert.equal(report.month, '2026-12');
  const [broker] = report.organizations;
  assert.equal(broker.name, 'Broker');
  const [btc, usdt] = broker.assets;
  assert.equal(btc.balance, 0.02);
  assert.equal(btc.pricedQuantity, 0.014);
  assert.ok(Math.abs(btc.averagePrice! - 840 / 0.014) < 1e-8);
  assert.deepEqual(usdt, { currency: 'USDT', balance: 50, pricedQuantity: 0, averagePrice: null, snapshotRate: null, averageByMonth: undefined });
  assert.equal(broker.assets.length, 2);
});

test('hides transfer-only organizations while carrying prices through transfers and withdrawals', () => {
  const snapshots = [snapshot('2026-06', [
    { id: 'broker', name: 'Broker', balances: [{ currency: 'BTC', amount: 1 }] },
    { id: 'wallet', name: 'Wallet', balances: [{ currency: 'BTC', amount: 2 }] }
  ])];
  const entries = [
    transfer({ id: 4, month: '2026-06', entryType: 'external', account: 'Wallet', currency: 'BTC', amount: 0.25, toAmount: 0 }),
    transfer({ id: 3, month: '2026-06', currency: 'BTC', toAccount: 'Wallet', amount: 1, toAmount: 0.75 }),
    transfer({ id: 2, month: '2026-06', amount: 300, toAmount: 1 }),
    transfer({ id: 1, month: '2026-06', amount: 100, toAmount: 1 })
  ];
  const report = calculatePurchasePrices(snapshots, entries);
  assert.deepEqual(report.organizations.map(({ name }) => name), ['Broker']);
  assert.equal(report.organizations[0].assets[0].averagePrice, 200);

  const withPurchase = calculatePurchasePrices(snapshots, [
    ...entries, transfer({ id: 5, month: '2026-06', toAccount: 'Wallet', amount: 150, toAmount: 0.5 })
  ]);
  const wallet = withPurchase.organizations.find(organization => organization.name === 'Wallet');
  assert(wallet);
  assert.equal(wallet.assets[0].pricedQuantity, 1);
  assert.equal(wallet.assets[0].averagePrice, 250);

  const afterExit = calculatePurchasePrices(snapshots, [
    ...entries,
    transfer({ id: 5, month: '2026-06', toAccount: 'Wallet', amount: 150, toAmount: 0.5 }),
    transfer({ id: 6, month: '2026-06', entryType: 'external', account: 'Wallet', currency: 'BTC', amount: 1, toAmount: 0 }),
    transfer({ id: 7, month: '2026-06', currency: 'BTC', toAccount: 'Wallet', amount: 0.5, toAmount: 0.5 })
  ]);
  assert.deepEqual(afterExit.organizations.map(({ name }) => name), ['Broker']);
});

test('traces purchases through split transfers, fees and withdrawals to the priced snapshot balance', () => {
  const snapshots = [snapshot('2026-04', [
    { id: 'wallet', name: 'Wallet', balances: [{ currency: 'BTC', amount: 1.2 }] }
  ])];
  const entries = [
    transfer({ id: 1, month: '2026-01', amount: 200, toAmount: 2 }),
    transfer({ id: 2, month: '2026-02', currency: 'BTC', toAccount: 'Transit', amount: 1, toAmount: 1 }),
    transfer({ id: 3, month: '2026-03', account: 'Transit', currency: 'BTC', toAccount: 'Wallet', amount: 0.8, toAmount: 0.6 }),
    transfer({ id: 4, month: '2026-04', currency: 'BTC', toAccount: 'Wallet', amount: 0.4, toAmount: 0.4 }),
    transfer({ id: 5, month: '2026-04', toAccount: 'Wallet', amount: 50, toAmount: 0.25 }),
    transfer({ id: 6, month: '2026-04', toAccount: 'Wallet', amount: 250, toAmount: 0.75 }),
    transfer({ id: 7, month: '2026-04', entryType: 'external', account: 'Wallet', currency: 'BTC', amount: 0.5, toAmount: 0 })
  ];
  const { organizations, movements } = calculatePurchasePrices(snapshots, entries);
  const [asset] = organizations[0].assets;
  const { purchases, transfers } = buildPurchasePriceBreakdown('Wallet', asset, movements);
  const amounts = (rows: typeof purchases) => rows.map(({ entry, quantity, cost }) => [
    entry.id, Number(quantity.toFixed(8)), Number(cost.toFixed(2))
  ]);

  assert.deepEqual(amounts(purchases), [[6, 0.45, 150], [5, 0.15, 30], [1, 0.6, 60]]);
  assert.deepEqual(amounts(transfers), [[4, 0.24, 24], [3, 0.36, 36], [2, 0.36, 36]]);
  assert.equal(asset.pricedQuantity, 1.2);
  assert.equal(asset.averagePrice, 200);

  const markers = getMonthlyPurchases('Wallet', asset.currency, movements);
  assert.deepEqual([...markers], [['2026-04', { count: 2, quantity: 1, cost: 300 }]]);
  const { points } = buildPurchasePriceHistory(asset, 'USD', snapshots, markers);
  assert.equal(points.find(point => point.month === '2026-03')?.purchaseRate, null);
  assert.equal(points.at(-1)?.average, 200);
  assert.equal(points.at(-1)?.purchaseRate, 300);
});

test('recomputes costs in the selected currency using each purchase month and omits organizations without priced assets', () => {
  const january = snapshot('2026-01');
  const february = snapshot('2026-02', [
    { id: 'broker', name: 'Broker', balances: [{ currency: 'UZS', amount: 2_500_000 }] },
    { id: 'bank', name: 'Bank', balances: [{ currency: 'USD', amount: 100 }] }
  ]);
  february.data.sourceRates!.USD = 100;
  const snapshots = [february, january];
  const entries = [
    transfer({ id: 1, month: '2026-01', amount: 100, toCurrency: 'UZS', toAmount: 1_250_000 }),
    transfer({ id: 2, month: '2026-02', amount: 100, toCurrency: 'UZS', toAmount: 1_000_000 })
  ];

  const report = calculatePurchasePrices(snapshots, entries, 'RUB');
  assert.deepEqual(report.organizations.map(organization => organization.name), ['Broker']);
  const [asset] = report.organizations[0].assets;
  assert.equal(asset.pricedQuantity, 2_250_000);
  assert.equal(asset.averagePrice, 18_000 / 2_250_000);
  assert.equal(calculatePurchasePrices(snapshots, entries).organizations[0].assets[0].averagePrice, 200 / 2_250_000);
  assert.deepEqual(calculatePurchasePrices(snapshots, entries, 'EUR').organizations, []);
});

test('keeps one quote direction across the chart and gaps where prices are unavailable', () => {
  const february = snapshot('2026-02');
  february.data.sourceRates!.UZS = 0;
  const snapshots = [snapshot('2026-01'), february, snapshot('2026-03'), snapshot('2026-04')];
  const chart = buildPurchasePriceHistory({
    currency: 'UZS', balance: 1_000_000, pricedQuantity: 1_000_000, averagePrice: 0.0001,
    snapshotRate: 0.00008,
    averageByMonth: new Map([['2026-01', 0.00008], ['2026-03', null], ['2026-04', 0.0001]])
  }, 'USD', snapshots);

  assert.equal(chart.fromCurrency, 'USD');
  assert.equal(chart.toCurrency, 'UZS');
  assert.deepEqual(chart.points.map(point => point.average && Math.round(point.average)), [12_500, 12_500, null, 10_000]);
  assert.deepEqual(chart.points.map(point => point.snapshotRate && Math.round(point.snapshotRate)), [12_500, null, 12_500, 12_500]);
});

test('compares the latest snapshot with purchase prices even when quotes display the inverse rate', () => {
  const january = snapshot('2026-01');
  const february = snapshot('2026-02', [{ id: 'broker', name: 'Broker', balances: [
    { currency: 'UZS', amount: 1_000_000 },
    { currency: 'USDT', amount: 50 }
  ] }]);
  february.data.sourceRates!.UZS = 0.0088;
  february.data.sourceRates!.USDT = 80;
  const entries = [transfer({ id: 1, month: january.month, amount: 50, toAmount: 500_000, toCurrency: 'UZS' })];
  const assets = calculatePurchasePrices([january, february], entries).organizations[0].assets;

  const [usdt, uzs] = assets.map(asset => comparePurchasePrice(asset, 'USD'));
  assert.equal(usdt.snapshot, 1);
  assert.equal(usdt.changePercent, null);
  assert.equal(usdt.unrealizedGain, null);
  assert.equal(uzs.fromCurrency, 'USD');
  assert.equal(uzs.toCurrency, 'UZS');
  assert.equal(uzs.average, 10_000);
  assert.equal(Math.round(uzs.snapshot!), 9091);
  assert.equal(Math.round(uzs.changePercent!), 10);
  assert.ok(Math.abs(uzs.unrealizedGain! - 5) < 1e-8);

  // A missing latest rate should not bring back the rate from January.
  delete february.data.sourceRates!.UZS;
  const withoutRate = calculatePurchasePrices([january, february], entries).organizations[0].assets[1];
  assert.equal(comparePurchasePrice(withoutRate, 'USD').snapshot, null);
  assert.equal(comparePurchasePrice(withoutRate, 'USD').changePercent, null);
  assert.equal(comparePurchasePrice(withoutRate, 'USD').unrealizedGain, null);
});
