import assert from 'node:assert/strict';
import test from 'node:test';
import {
  addPurchasePriceComparison, automaticPriceCurrency, buildPurchasePriceBreakdown, buildPurchasePriceHistory,
  calculatePurchasePriceGroups, comparePurchasePrice, getMonthlyPurchases,
  getPurchasePriceOptions, togglePurchasePriceBreakdown
} from '../src/lib/purchasePrices.ts';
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
  const report = calculatePurchasePriceGroups([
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
  ], 'USD', 'organization');

  assert.equal(report.month, '2026-12');
  const [broker] = report.groups;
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
  const report = calculatePurchasePriceGroups(snapshots, entries, 'USD', 'organization');
  assert.deepEqual(report.groups.map(({ name }) => name), ['Broker']);
  assert.equal(report.groups[0].assets[0].averagePrice, 200);

  const withPurchase = calculatePurchasePriceGroups(snapshots, [
    ...entries, transfer({ id: 5, month: '2026-06', toAccount: 'Wallet', amount: 150, toAmount: 0.5 })
  ], 'USD', 'organization');
  const wallet = withPurchase.groups.find(organization => organization.name === 'Wallet');
  assert(wallet);
  assert.equal(wallet.assets[0].pricedQuantity, 1);
  assert.equal(wallet.assets[0].averagePrice, 250);

  const afterExit = calculatePurchasePriceGroups(snapshots, [
    ...entries,
    transfer({ id: 5, month: '2026-06', toAccount: 'Wallet', amount: 150, toAmount: 0.5 }),
    transfer({ id: 6, month: '2026-06', entryType: 'external', account: 'Wallet', currency: 'BTC', amount: 1, toAmount: 0 }),
    transfer({ id: 7, month: '2026-06', currency: 'BTC', toAccount: 'Wallet', amount: 0.5, toAmount: 0.5 })
  ], 'USD', 'organization');
  assert.deepEqual(afterExit.groups.map(({ name }) => name), ['Broker']);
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
  const { groups, movements } = calculatePurchasePriceGroups(snapshots, entries, 'USD', 'organization');
  const [asset] = groups[0].assets;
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

  const report = calculatePurchasePriceGroups(snapshots, entries, 'RUB', 'organization');
  assert.deepEqual(report.groups.map(organization => organization.name), ['Broker']);
  const [asset] = report.groups[0].assets;
  assert.equal(asset.pricedQuantity, 2_250_000);
  assert.equal(asset.averagePrice, 18_000 / 2_250_000);
  assert.equal(calculatePurchasePriceGroups(snapshots, entries, 'USD', 'organization').groups[0].assets[0].averagePrice, 200 / 2_250_000);
  assert.deepEqual(calculatePurchasePriceGroups(snapshots, entries, 'EUR', 'organization').groups, []);
});

test('combines currency costs after capping each account and counts split purchases only once', () => {
  const month = '2026-06';
  const snapshots = [snapshot(month, [
    { id: 'broker', name: 'Broker', balances: [{ currency: 'BTC', amount: 0.5 }] },
    { id: 'wallet', name: 'Wallet', balances: [{ currency: 'BTC', amount: 2 }] },
    { id: 'bank', name: 'Bank', balances: [{ currency: 'BTC', amount: 1 }, { currency: 'EUR', amount: 100 }] }
  ])];
  const { groups, movements } = calculatePurchasePriceGroups(snapshots, [
    transfer({ id: 1, month, amount: 200, toAmount: 2 }),
    transfer({ id: 2, month, amount: 300, toAccount: 'wallet', toAmount: 1 }),
    transfer({ id: 3, month, amount: 1, currency: 'BTC', toAccount: 'Wallet', toAmount: 0.75 })
  ], 'USD', 'currency');

  assert.deepEqual(groups.map(group => group.name), ['BTC']);
  const [asset] = groups[0].assets;
  assert.equal(asset.balance, 3.5);
  assert.equal(asset.pricedQuantity, 2.25);
  assert.equal(asset.averagePrice, 425 / 2.25);
  assert.equal(Math.round(comparePurchasePrice(asset, 'USD', { customRate: 200 }).unrealizedGain!), 25);
  const { purchases, transfers } = buildPurchasePriceBreakdown('BTC', asset, movements);
  assert.deepEqual(purchases.map(row => [row.entry.id, row.quantity, row.cost]), [[2, 1, 300], [1, 1.25, 125]]);
  assert.deepEqual(transfers.map(row => [row.entry.id, row.quantity, row.cost]), [[3, 0.75, 75]]);
  const markers = getMonthlyPurchases('BTC', 'BTC', movements);
  assert.deepEqual(markers.get(month), { count: 2, quantity: 3, cost: 500 });
  const { points } = buildPurchasePriceHistory(asset, 'USD', snapshots, markers);
  assert.equal(points.at(-1)?.average, asset.averagePrice);
  assert.equal(points.at(-1)?.purchaseRate, 500 / 3);
});

test('currency view includes transfer-only wallets and follows the original purchase', () => {
  const snapshots = [
    snapshot('2026-01', [{ id: 'broker', name: 'Broker', balances: [{ currency: 'BTC', amount: 2, tags: ['trading'] }] }]),
    snapshot('2026-02', [{ id: 'wallet', name: 'Wallet', balances: [{ currency: 'BTC', amount: 2, tags: ['savings'] }] }])
  ];
  const entries = [
    transfer({ id: 1, month: '2026-01', amount: 200, toAmount: 2 }),
    transfer({ id: 2, month: '2026-02', currency: 'BTC', amount: 2, toAccount: 'Wallet', toAmount: 2 }),
    transfer({ id: 3, month: '2026-03', amount: 900, toAccount: 'Wallet', toAmount: 1 })
  ];
  assert.deepEqual(calculatePurchasePriceGroups(snapshots, entries, 'USD', 'organization').groups, []);
  const { groups, movements } = calculatePurchasePriceGroups(snapshots, entries, 'USD', 'currency');
  assert.deepEqual(groups.map(group => group.name), ['BTC']);
  const { name, assets: [asset] } = groups[0];
  assert.equal(asset.averagePrice, 100);
  assert.equal(asset.pricedQuantity, 2);
  const { purchases, transfers } = buildPurchasePriceBreakdown(name, asset, movements);
  assert.deepEqual(purchases.map(row => [row.entry.id, row.cost]), [[1, 200]]);
  assert.deepEqual(transfers.map(row => row.entry.id), [2]);
  const markers = getMonthlyPurchases(name, 'BTC', movements);
  assert.deepEqual([...markers.keys()], ['2026-01']);
  const { points } = buildPurchasePriceHistory(asset, 'USD', snapshots, markers);
  assert.deepEqual(points.map(point => point.average), [100, 100]);
});

test('organization and currency use whole balances and purchases regardless of tags', () => {
  const month = '2026-02';
  const snapshots = [snapshot(month, [{ id: 'broker', name: 'Broker', balances: [
    { currency: 'BTC', amount: 1, tags: ['a', 'b'] },
    { currency: 'BTC', amount: 2 }
  ] }])];
  const entries = [
    transfer({ id: 1, month, amount: 100, toAmount: 1, toTag: 'a' }),
    transfer({ id: 2, month, amount: 400, toAmount: 2, toTag: 'b' }),
    transfer({ id: 3, month, amount: 1, currency: 'BTC', toAmount: 1, tag: 'a', toTag: 'b' })
  ];
  for (const mode of ['organization', 'currency'] as const) {
    const { groups, movements } = calculatePurchasePriceGroups(snapshots, entries, 'USD', mode);
    const name = mode === 'organization' ? 'Broker' : 'BTC';
    assert.deepEqual(groups.map(group => group.name), [name]);
    const [asset] = groups[0].assets;
    assert.equal(asset.balance, 3);
    assert.equal(asset.pricedQuantity, 3);
    assert.equal(asset.averagePrice, 500 / 3);
    assert.deepEqual(buildPurchasePriceBreakdown(name, asset, movements).transfers, []);
    assert.deepEqual(getMonthlyPurchases(name, 'BTC', movements).get(month), { count: 2, quantity: 3, cost: 500 });
    const [option] = getPurchasePriceOptions(snapshots, entries, mode);
    assert.deepEqual(option.payments.map(payment => payment.amount), [100, 400]);
  }
});

test('currency history preserves purchase markers before the first priced snapshot', () => {
  const snapshots = [
    snapshot('2026-01'),
    snapshot('2026-02', [{ id: 'broker', name: 'Broker', balances: [{ currency: 'BTC', amount: 1 }] }])
  ];
  const { groups, movements } = calculatePurchasePriceGroups(snapshots, [
    transfer({ id: 1, month: '2026-01', amount: 100, toAmount: 1 })
  ], 'USD', 'currency');
  const [asset] = groups[0].assets;
  const { points } = buildPurchasePriceHistory(asset, 'USD', snapshots, getMonthlyPurchases('BTC', 'BTC', movements));
  assert.deepEqual(points.map(point => [point.average, point.purchaseRate]), [[null, 100], [100, null]]);
});

test('Auto compares all payments at their purchase month rates', () => {
  const january = snapshot('2026-01');
  const february = snapshot('2026-02');
  const march = snapshot('2026-03');
  march.data.sourceRates!.USD = 120;
  const snapshots = [march, january, february];
  const payments = [
    { month: january.month, currency: 'USD', amount: 100 },
    { month: february.month, currency: 'USDT', amount: 40 },
    { month: march.month, currency: 'RUB', amount: 6_000 },
    { month: march.month, currency: 'RUB', amount: 4_000 },
    { month: march.month, currency: 'RUB', amount: 2_000 }
  ];
  // Combined USD and USDT spending exceeds the three RUB purchases worth 100 USD in March.
  assert.equal(automaticPriceCurrency(payments, snapshots, 'USD').currency, 'USD');
  // The same payments in RUB total 11,200 and 12,000 respectively.
  assert.equal(automaticPriceCurrency(payments, snapshots, 'RUB').currency, 'RUB');
});

test('Auto includes purchases before the first snapshot and stops at the latest snapshot month', () => {
  const snapshots = [snapshot('2026-03', [
    { id: 'broker', name: 'Broker', balances: [{ currency: 'BTC', amount: 2 }] }
  ])];
  const [btc] = getPurchasePriceOptions(snapshots, [
    transfer({ id: 1, month: '2023-01', amount: 500, toAmount: 1 }),
    transfer({ id: 2, month: '2026-03', currency: 'RUB', amount: 8_000, toAmount: 1 }),
    transfer({ id: 3, month: '2026-04', currency: 'RUB', amount: 80_000, toAmount: 1 })
  ], 'currency');
  assert.deepEqual(btc.payments.map(payment => payment.month), ['2023-01', '2026-03']);
  assert.equal(automaticPriceCurrency(btc.payments, snapshots).currency, 'USD');
});

test('Auto follows gross purchases in the selected group independently of transfers and current coverage', () => {
  const snapshots = [snapshot('2026-01'), snapshot('2026-03', [
    { id: 'broker', name: 'Broker', balances: [{ currency: 'BTC', amount: 1 }] },
    { id: 'wallet', name: 'Wallet', balances: [{ currency: 'BTC', amount: 3 }] }
  ])];
  const entries = [
    transfer({ id: 1, month: '2026-01', amount: 80_000, currency: 'RUB', toAmount: 2 }),
    transfer({ id: 2, month: '2026-02', currency: 'BTC', amount: 2, toAccount: 'Wallet', toAmount: 2 }),
    transfer({ id: 3, month: '2026-03', amount: 200, toAmount: 1 }),
    transfer({ id: 4, month: '2026-03', amount: 900, toAccount: 'Wallet', toAmount: 1 }),
    transfer({ id: 5, month: '2026-04', amount: 100_000, currency: 'RUB', toAmount: 1 })
  ];
  const options = getPurchasePriceOptions(snapshots, entries, 'organization');
  assert.deepEqual(options.map(({ name, payments }) => [name, automaticPriceCurrency(payments, snapshots).currency]),
    [['Broker', 'RUB'], ['Wallet', 'USD']]);
  const [btc] = getPurchasePriceOptions(snapshots, entries, 'currency');
  assert.equal(btc.payments.length, 3);
  const { currency } = automaticPriceCurrency(btc.payments, snapshots);
  assert.equal(currency, 'USD');
  const { groups } = calculatePurchasePriceGroups(snapshots, entries, currency, 'currency');
  assert.equal(groups[0].assets[0].averagePrice, (80_000 / 80 + 1_100) / 4);
});

test('Auto discovers currencies without a base rate and reports missing rates instead of comparing raw amounts', () => {
  const month = '2026-03';
  const snapshots = [snapshot(month, [{ id: 'broker', name: 'Broker', balances: [{ currency: 'BTC', amount: 1 }] }])];
  const entries = [transfer({ id: 1, month, currency: 'EUR', amount: 500, toAmount: 1 })];
  assert.equal(calculatePurchasePriceGroups(snapshots, entries, 'USD', 'currency').groups.length, 0);
  const [{ payments }] = getPurchasePriceOptions(snapshots, entries, 'currency');
  assert.deepEqual(automaticPriceCurrency([], snapshots, 'RUB'), { currency: 'RUB', reason: 'empty', skipped: 0 });
  assert.deepEqual(automaticPriceCurrency(payments, snapshots), { currency: 'EUR', reason: 'single', skipped: 0 });
  assert.deepEqual(automaticPriceCurrency([...payments, { month, currency: 'GBP', amount: 5 }], snapshots),
    { currency: 'USD', reason: 'missing', skipped: 2 });
  assert.deepEqual(automaticPriceCurrency([...payments, { month, currency: 'RUB', amount: 100 }], snapshots),
    { currency: 'RUB', reason: 'volume', skipped: 1 });
  assert.equal(automaticPriceCurrency([{ month, currency: 'RUB', amount: 800 }, { month, currency: 'USD', amount: 10 }], snapshots).currency, 'USD');
});

test('opening and closing an unpriced breakdown preserves the default or previously selected chart', () => {
  const usdt = { currency: 'USDT', balance: 53.93, pricedQuantity: 0, averagePrice: null, snapshotRate: 1 };
  const eth = { currency: 'ETH', balance: 1, pricedQuantity: 1, averagePrice: 2_000, snapshotRate: 2_500 };
  const btc = { currency: 'BTC', balance: 1, pricedQuantity: 1, averagePrice: 60_000, snapshotRate: 65_000 };

  for (const initial of [{}, { chartCurrency: 'ETH', breakdownCurrency: 'ETH' }]) {
    const open = togglePurchasePriceBreakdown(initial, usdt);
    assert.equal(open.breakdownCurrency, 'USDT');
    assert.equal(open.chartCurrency, initial.chartCurrency);
    const closed = togglePurchasePriceBreakdown(open, usdt);
    assert.equal(closed.breakdownCurrency, undefined);
    assert.equal(closed.chartCurrency, initial.chartCurrency);
  }

  const priced = togglePurchasePriceBreakdown({}, eth);
  assert.deepEqual(priced, { chartCurrency: 'ETH', breakdownCurrency: 'ETH' });
  assert.equal(togglePurchasePriceBreakdown(priced, eth).chartCurrency, 'ETH');
  const unpriced = togglePurchasePriceBreakdown(priced, usdt);
  assert.deepEqual(togglePurchasePriceBreakdown(unpriced, btc), { chartCurrency: 'BTC', breakdownCurrency: 'BTC' });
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

test('charts the current comparison after the final purchase without rewriting history', () => {
  const month = '2026-03';
  const snapshots = [snapshot(month, [{ id: 'broker', name: 'Broker', balances: [{ currency: 'BTC', amount: 1 }] }])];
  snapshots[0].data.sourceRates!.BTC = 80 * 45_000;
  const { groups, movements } = calculatePurchasePriceGroups(snapshots, [
    transfer({ id: 1, month, amount: 40_000, toAmount: 1 })
  ], 'USD', 'organization');
  const asset = groups[0].assets[0];
  const { points } = buildPurchasePriceHistory(asset, 'USD', snapshots, getMonthlyPurchases('Broker', 'BTC', movements));
  const latestRates = { btc: 1 / 62_500 };
  const latest = addPurchasePriceComparison(points, comparePurchasePrice(asset, 'USD', { latestRates }));
  assert.equal(latest.points.length, 2);
  assert.equal(latest.comparisonPoint?.month, 'Latest');
  assert.equal(Math.round(latest.comparisonPoint!.comparisonRate), 62_500);

  const custom = addPurchasePriceComparison(points, comparePurchasePrice(asset, 'USD', { latestRates, customRate: '32k' }));
  assert.deepEqual(custom.points.at(-1), { month: 'Custom', average: 40_000, comparisonRate: 32_000 });
  assert.deepEqual(custom.segment, [{ x: month, y: 45_000 }, { x: 'Custom', y: 32_000 }]);
  assert.equal(points.length, 1);
  assert.equal(points[0].snapshotRate, 45_000);
  assert.equal(points[0].purchaseRate, 40_000);
  for (const customRate of [undefined, '0', '3+']) {
    const chart = addPurchasePriceComparison(points, comparePurchasePrice(asset, 'USD', { customRate }));
    assert.equal(chart.points, points);
    assert.equal(chart.comparisonPoint, null);
    assert.equal(chart.segment, undefined);
  }
});

test('uses the displayed inverse quote and leaves a gap when the latest snapshot rate is missing', () => {
  const january = snapshot('2026-01');
  const february = snapshot('2026-02', [{ id: 'broker', name: 'Broker', balances: [{ currency: 'UZS', amount: 500_000 }] }]);
  delete february.data.sourceRates!.UZS;
  const snapshots = [february, january];
  const { groups } = calculatePurchasePriceGroups(snapshots, [
    transfer({ id: 1, month: january.month, amount: 50, toAmount: 500_000, toCurrency: 'UZS' })
  ], 'USD', 'organization');
  const asset = groups[0].assets[0];
  const { points } = buildPurchasePriceHistory(asset, 'USD', snapshots);
  const chart = addPurchasePriceComparison(points, comparePurchasePrice(asset, 'USD', { customRate: 8_000 }));
  assert.deepEqual(chart.comparisonPoint, { month: 'Custom', average: 10_000, comparisonRate: 8_000 });
  assert.equal(chart.segment, undefined);
  assert.equal(points.at(-1)?.snapshotRate, null);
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
  const assets = calculatePurchasePriceGroups([january, february], entries, 'USD', 'organization').groups[0].assets;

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
  const withoutRate = calculatePurchasePriceGroups([january, february], entries, 'USD', 'organization').groups[0].assets[1];
  const missing = comparePurchasePrice(withoutRate, 'USD');
  assert.equal(missing.snapshot, null);
  assert.equal(missing.changePercent, null);
  assert.equal(missing.unrealizedGain, null);
});

test('values just the priced units at the latest or custom rate without changing the snapshot', () => {
  const asset = Object.freeze({
    currency: 'BTC', balance: 1, pricedQuantity: 0.25, averagePrice: 40_000, snapshotRate: 45_000
  });
  const latestRates = { btc: 0.00002 };
  const fetched = comparePurchasePrice(asset, 'USD', { latestRates });
  assert.equal(fetched.source, 'Latest');
  assert.equal(Math.round(fetched.comparison!), 50_000);
  assert.equal(Math.round(fetched.changePercent!), 25);
  assert.equal(Math.round(fetched.unrealizedGain!), 2_500);

  const custom = comparePurchasePrice(asset, 'USD', { latestRates, customRate: '32 000,50' });
  assert.equal(custom.source, 'Custom');
  assert.equal(custom.comparison, 32_000.5);
  assert.equal(custom.unrealizedGain, -1_999.875);
  assert.equal(custom.average, 40_000);
  assert.equal(custom.snapshot, 45_000);
  assert.equal(comparePurchasePrice(asset, 'USD').comparison, 45_000);
});

test('uses the displayed direction for custom quotes and the price currency for gains even without a snapshot rate', () => {
  const asset = { currency: 'UZS', balance: 1_000_000, pricedQuantity: 500_000, averagePrice: 0.0001, snapshotRate: null };
  const fetched = comparePurchasePrice(asset, 'USD', { latestRates: { uzs: 12_500 } });
  assert.equal(fetched.fromCurrency, 'USD');
  assert.equal(fetched.toCurrency, 'UZS');
  assert.equal(fetched.quoteCurrency, 'USD');
  assert.equal(Math.round(fetched.comparison!), 12_500);
  assert.equal(Math.round(fetched.changePercent!), -20);
  assert.equal(Math.round(fetched.unrealizedGain!), -10);
  const custom = comparePurchasePrice(asset, 'USD', { customRate: '8 000' });
  assert.equal(custom.comparison, 8_000);
  assert.equal(custom.changePercent, 25);
  assert.ok(Math.abs(custom.unrealizedGain! - 12.5) < 1e-8);
});

test('keeps the same comparison for an AmountInput expression and its numeric result', () => {
  const asset = { currency: 'EUR', balance: 500, pricedQuantity: 120, averagePrice: 1, snapshotRate: 1.2 };
  const draft = comparePurchasePrice(asset, 'USD', { customRate: '1,0045 * 2' });
  const committed = comparePurchasePrice(asset, 'USD', { customRate: 2.009 });
  assert.deepEqual(committed, draft);
  assert.equal(committed.comparison, 2.009);
  assert.ok(Math.abs(committed.unrealizedGain! - 121.08) < 1e-8);
});

test('falls back for missing feed entries, rejects invalid edits and fixes the price currency at parity', () => {
  const asset = { currency: 'EUR', balance: 100, pricedQuantity: 100, averagePrice: 1.25, snapshotRate: 1.1 };
  const fallback = comparePurchasePrice(asset, 'USD', { latestRates: { btc: 0.00002 } });
  assert.equal(fallback.source, 'Snapshot');
  assert.equal(fallback.comparison, 1.1);
  for (const customRate of ['', '0', 0, '-1', -1, '1/0', 'abc']) {
    const invalid = comparePurchasePrice(asset, 'USD', { customRate });
    assert.equal(invalid.comparison, null);
    assert.equal(invalid.changePercent, null);
    assert.equal(invalid.unrealizedGain, null);
  }
  const fixed = comparePurchasePrice({ ...asset, currency: 'USD', snapshotRate: 1 }, 'USD', { customRate: '2' });
  assert.equal(fixed.source, 'Fixed');
  assert.equal(fixed.comparison, 1);
});
