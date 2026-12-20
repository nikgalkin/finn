import assert from 'node:assert/strict';
import test from 'node:test';
import {
  addPurchasePriceComparison, automaticPriceCurrency, buildPurchasePriceBreakdown, buildPurchasePriceHistory,
  calculatePurchasePriceGroups, comparePurchasePrice, getMonthlyPurchases, togglePurchasePriceBreakdown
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

test('uses all Cash Flow months and ignores snapshot balances, including assets absent from the journal', () => {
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

  assert.equal(report.month, '2027-01');
  const [broker] = report.groups;
  assert.equal(broker.name, 'Broker');
  const [btc] = broker.assets;
  assert.equal(Number(btc.balance.toFixed(8)), 0.021);
  assert.equal(Number(btc.pricedQuantity.toFixed(8)), 0.018);
  assert.ok(Math.abs(btc.averagePrice! - 1_080 / 0.018) < 1e-8);
  assert.equal(broker.assets.length, 1);
  const { purchases } = buildPurchasePriceBreakdown(broker.name, btc, report.movements);
  assert.deepEqual(purchases.map(row => row.originalCost), [240, null, 200, 540, 100]);
  assert.ok(purchases.every(row => row.cost === row.originalCost && row.remainingShare === 1 && !row.reductions.length));
});

test('works without snapshots, including USD / USDT, and reduces only purchases made before a sale', () => {
  const entries = [
    transfer({ id: 1, month: '2026-01', currency: 'USDT', amount: 150, toAmount: 0.003 }),
    transfer({ id: 2, month: '2026-02', currency: 'BTC', amount: 0.001, toCurrency: 'USD', toAmount: 75 }),
    transfer({ id: 3, month: '2026-03', amount: 100, toAmount: 0.001 })
  ];
  for (const mode of ['organization', 'currency'] as const) {
    const { groups, movements } = calculatePurchasePriceGroups([], entries, 'USD', mode);
    const group = groups.find(item => item.name === (mode === 'currency' ? 'BTC' : 'Broker'))!;
    const asset = group.assets.find(item => item.currency === 'BTC')!;
    assert.equal(asset.balance, 0.003);
    assert.equal(asset.averagePrice, 200 / 0.003);
    assert.equal(asset.snapshotRate, null);
    const { purchases } = buildPurchasePriceBreakdown(group.name, asset, movements);
    assert.deepEqual(purchases.map(row => [row.originalCost, Math.round(row.cost!), row.reductions]),
      [[100, 100, []], [150, 100, ['exchange']]]);
    assert.ok(Math.abs(purchases[1].remainingShare - 2 / 3) < 1e-10);
    assert.deepEqual(buildPurchasePriceHistory(asset, 'USD', []).points.map(row => row.month),
      ['2026-01', '2026-02', '2026-03']);
  }
});

test('a chain uses the original UZS payment and the exact USDT spent in dollar quotes, with or without snapshot rates', () => {
  const month = '2026-03';
  const entries = [
    transfer({ id: 2, month, currency: 'USDT', amount: 100, toAmount: 0.002 }),
    transfer({ id: 1, month, account: 'Bank', currency: 'UZS', amount: 1_230_000, toCurrency: 'USDT', toAmount: 100 })
  ];
  for (const mode of ['organization', 'currency'] as const) {
    for (const snapshots of [[], [snapshot(month)]]) {
      for (const quote of ['UZS', 'USD', 'USDT']) {
        const { groups, movements } = calculatePurchasePriceGroups(snapshots, entries, quote, mode);
        const [{ name, assets: [asset] }] = groups;
        const expected = quote === 'UZS' ? 1_230_000 : 100;
        assert.equal(asset.currency, 'BTC');
        assert.equal(asset.averagePrice, expected / 0.002);
        const { purchases } = buildPurchasePriceBreakdown(name, asset, movements);
        assert.equal(purchases.length, 1);
        assert.equal(purchases[0].originalCost, expected);
        assert.equal(purchases[0].cost, expected);
        assert.deepEqual(purchases[0].conversion, quote === 'UZS'
          ? [{ source: 'average', amount: 100, cost: expected }] : undefined);
        assert.deepEqual(getMonthlyPurchases(name, 'BTC', movements).get(month),
          { count: 1, quantity: 0.002, cost: expected });
      }
    }
  }
});

test('weighted costs survive partial spending, a transfer fee and multiple exchanges across accounts and months', () => {
  const entries = [
    transfer({ id: 1, month: '2026-01', currency: 'UZS', amount: 1_200_000, toCurrency: 'USDT', toAmount: 100 }),
    transfer({ id: 2, month: '2026-02', currency: 'UZS', amount: 2_700_000, toCurrency: 'USDT', toAmount: 200 }),
    transfer({ id: 3, month: '2026-02', entryType: 'external', currency: 'USDT', amount: 90, toAmount: 0 }),
    transfer({ id: 4, month: '2026-02', currency: 'USDT', amount: 120, toAccount: 'Wallet', toCurrency: 'USDT', toAmount: 114 }),
    transfer({ id: 5, month: '2026-03', account: 'wallet', currency: 'USDT', amount: 80, toAccount: 'Wallet', toCurrency: 'EUR', toAmount: 70 }),
    transfer({ id: 6, month: '2026-04', account: 'Wallet', currency: 'EUR', amount: 35, toAmount: 0.001 })
  ];
  // The two batches cost 13,000 UZS per USDT on average. Half of 80 USDT ends up in BTC.
  const { groups, movements } = calculatePurchasePriceGroups([snapshot('2026-03')], entries, 'UZS', 'currency');
  const assets = groups.flatMap(group => group.assets);
  const usdt = assets.find(asset => asset.currency === 'USDT')!;
  const btc = assets.find(asset => asset.currency === 'BTC')!;
  const eur = assets.find(asset => asset.currency === 'EUR')!;
  assert.equal(usdt.balance, 124);
  assert.equal(Math.round(usdt.averagePrice!), 13_000);
  assert.ok(Math.abs(eur.averagePrice! * eur.balance - 520_000) < 1e-8);
  assert.equal(Math.round(btc.averagePrice!), 520_000_000);
  const { purchases } = buildPurchasePriceBreakdown('BTC', btc, movements);
  assert.equal(purchases.length, 1);
  assert.equal(Math.round(purchases[0].cost!), 520_000);
  assert.equal(purchases[0].conversion?.[0].source, 'average');
  assert.equal(Math.round(comparePurchasePrice(btc, 'UZS', { customRate: 540_000_000 }).unrealizedGain!), 20_000);
});

test('only the uncovered payment uses the exchange month rate, with proportional coverage if it is missing', () => {
  const month = '2026-02';
  const entries = [
    transfer({ id: 1, month: '2026-01', currency: 'UZS', amount: 720_000, toCurrency: 'USDT', toAmount: 60 }),
    transfer({ id: 2, month: '2026-01', currency: 'EUR', amount: 35, toCurrency: 'USDT', toAmount: 40 }),
    transfer({ id: 3, month, currency: 'USDT', amount: 120, toAmount: 0.012 }),
    transfer({ id: 4, month, entryType: 'external', currency: 'BTC', amount: 0.003, toAmount: 0 })
  ];
  for (const hasRate of [true, false]) {
    const snapshots = hasRate ? [snapshot(month)] : [];
    const { groups, movements } = calculatePurchasePriceGroups(snapshots, entries, 'UZS', 'organization');
    const [asset] = groups[0].assets;
    const [purchase] = buildPurchasePriceBreakdown('Broker', asset, movements).purchases;
    const cost = hasRate ? 1_470_000 : 720_000;
    const quantity = hasRate ? 0.012 : 0.006;
    assert.deepEqual(purchase.conversion, [
      { source: 'average', amount: 60, cost: 720_000 },
      { source: hasRate ? 'snapshot' : 'missing', amount: 60, cost: hasRate ? 750_000 : null }
    ]);
    assert.equal(purchase.originalCost, cost);
    assert.equal(purchase.originalPricedQuantity, quantity);
    assert.equal(purchase.cost, cost * 0.75);
    assert.equal(purchase.pricedQuantity, quantity * 0.75);
    assert.equal(asset.pricedQuantity, purchase.pricedQuantity);
    assert.equal(asset.balance, 0.012 * 0.75);
    const markers = getMonthlyPurchases('Broker', 'BTC', movements);
    assert.deepEqual(markers.get(month), { count: 1, cost, quantity });
    assert.equal(buildPurchasePriceHistory(asset, 'UZS', snapshots, markers).points.at(-1)?.purchaseRate, cost / quantity);
  }
});

test('the payment account cannot use later purchases or another account’s cost, even in currency view', () => {
  const month = '2026-01';
  const entries = [
    transfer({ id: 1, month, currency: 'UZS', amount: 600_000, toCurrency: 'USDT', toAmount: 50, toAccount: 'Wallet' }),
    transfer({ id: 2, month, currency: 'USDT', amount: 50, toAmount: 0.001 }),
    transfer({ id: 3, month, currency: 'UZS', amount: 610_000, toCurrency: 'USDT', toAmount: 50 }),
    transfer({ id: 4, month, currency: 'USDT', amount: 50, toAmount: 0.001 }),
    transfer({ id: 5, month, currency: 'USDT', amount: 50, toAmount: 0.001 })
  ];
  const { groups, movements } = calculatePurchasePriceGroups([snapshot(month)], entries, 'UZS', 'currency');
  const asset = groups.find(group => group.name === 'BTC')!.assets[0];
  const { purchases } = buildPurchasePriceBreakdown('BTC', asset, movements);
  assert.deepEqual(purchases.map(row => [row.entry.id, row.originalCost, row.conversion?.[0].source]),
    [[5, 625_000, 'snapshot'], [4, 610_000, 'average'], [2, 625_000, 'snapshot']]);
});

test('Auto can compare a fully covered chain without a snapshot and flags a partially priced payment', () => {
  const month = '2026-01';
  const entries = [
    transfer({ id: 1, month, currency: 'UZS', amount: 1_200_000, toCurrency: 'USDT', toAmount: 100 }),
    transfer({ id: 2, month, currency: 'USDT', amount: 80, toAmount: 0.002 }),
    transfer({ id: 3, month, currency: 'UZS', amount: 500_000, toAmount: 0.001 }),
    transfer({ id: 4, month, currency: 'USDT', amount: 40, toAmount: 0.001 })
  ];
  const [{ payments }] = calculatePurchasePriceGroups([], entries, 'UZS', 'currency').groups;
  const auto = automaticPriceCurrency(payments, [], 'UZS');
  assert.equal(auto.currency, 'USD');
  assert.equal(auto.skipped, 1);
  assert.equal(auto.skippedGroups[0].count, 1);
});

test('a missing conversion leaves quantities and outflow shares unchanged across price currencies', () => {
  const month = '2026-01';
  const entries = [
    transfer({ id: 1, month, amount: 50, toAmount: 1 }),
    transfer({ id: 2, month, currency: 'EUR', amount: 200, toAmount: 3 }),
    transfer({ id: 3, month, entryType: 'external', currency: 'BTC', amount: 1, toAmount: 0 })
  ];
  for (const quote of ['USD', 'EUR']) {
    const { groups, movements } = calculatePurchasePriceGroups([], entries, quote, 'currency');
    const [asset] = groups[0].assets;
    const { purchases } = buildPurchasePriceBreakdown('BTC', asset, movements);
    assert.equal(asset.balance, 3);
    assert.equal(asset.pricedQuantity, quote === 'USD' ? 0.75 : 2.25);
    assert.deepEqual(purchases.map(row => row.quantity), [2.25, 0.75]);
    assert.deepEqual(purchases.map(row => row.cost), quote === 'USD' ? [null, 37.5] : [150, null]);
    assert.equal(getMonthlyPurchases('BTC', 'BTC', movements).get(month)?.count, 1);
  }
});

test('a fully spent position leaves no rounding residue in either grouping', () => {
  const month = '2026-04';
  const entries = [
    transfer({ id: 1, month, amount: 100, toAmount: 0.1 }),
    transfer({ id: 2, month, amount: 100, toAmount: 0.2 }),
    transfer({ id: 3, month, entryType: 'external', currency: 'BTC', amount: 0.3, toAmount: 0 })
  ];
  assert.deepEqual(calculatePurchasePriceGroups([], entries, 'USD', 'organization').groups, []);
  assert.deepEqual(calculatePurchasePriceGroups([], entries, 'USD', 'currency').groups, []);
});

test('fractional debits close the position without a false missing rate or a lost satoshi', () => {
  const month = '2026-04';
  for (const { amounts, remaining } of [
    { amounts: Array.from({ length: 10 }, () => 0.1), remaining: undefined },
    { amounts: [0.9, 0.1], remaining: undefined },
    { amounts: [0.8, 0.1, 0.09999999], remaining: '0.00000001' }
  ]) {
    const entries = [
      transfer({ id: 1, month, amount: 50_000, toAmount: 1 }),
      ...amounts.map((amount, index) => transfer({
        id: index + 2, month, currency: 'BTC', amount, toCurrency: 'ETH', toAmount: 1
      })),
      transfer({ id: 12, month, amount: 10, toCurrency: 'ETH', toAmount: 0.1 })
    ];
    const { groups, movements } = calculatePurchasePriceGroups([], entries, 'USD', 'currency');
    const btc = groups.find(group => group.name === 'BTC');
    const eth = groups.find(group => group.name === 'ETH')!;
    assert.equal(btc?.assets[0].balance.toFixed(8), remaining);
    assert.equal(automaticPriceCurrency(eth.payments, []).skipped, 0);
    const { purchases } = buildPurchasePriceBreakdown('ETH', eth.assets[0], movements);
    assert.ok(purchases.every(row => row.pricedQuantity === row.quantity));
    assert.ok(purchases.slice(1).every(row => row.conversion?.length === 1));
  }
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

test('explains remaining costs after split transfers, fees and withdrawals, ignoring a lower snapshot balance', () => {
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
  const [asset] = groups.find(group => group.name === 'Wallet')!.assets;
  const { purchases, transfers } = buildPurchasePriceBreakdown('Wallet', asset, movements);
  const amounts = (rows: typeof purchases) => rows.map(({ entry, quantity, cost }) => [
    entry.id, Number(quantity.toFixed(8)), Number(cost!.toFixed(2))
  ]);

  assert.deepEqual(amounts(purchases), [[6, 0.5625, 187.5], [5, 0.1875, 37.5], [1, 0.75, 75]]);
  assert.deepEqual(amounts(transfers), [[4, 0.3, 30], [3, 0.45, 45], [2, 0.45, 45]]);
  assert.deepEqual(purchases.map(row => row.originalCost), [250, 50, 200]);
  assert.deepEqual(purchases[0].reductions, ['expense']);
  assert.deepEqual(purchases[2].reductions.sort(), ['expense', 'fee', 'transfer']);
  assert.equal(asset.pricedQuantity, 1.5);
  assert.equal(asset.averagePrice, 200);

  const markers = getMonthlyPurchases('Wallet', asset.currency, movements);
  assert.deepEqual([...markers], [['2026-04', { count: 2, quantity: 1, cost: 300 }]]);
  const { points } = buildPurchasePriceHistory(asset, 'USD', snapshots, markers);
  assert.equal(points.find(point => point.month === '2026-03')?.purchaseRate, null);
  assert.equal(points.at(-1)?.average, 200);
  assert.equal(points.at(-1)?.purchaseRate, 300);
});

test('recomputes costs using purchase month rates and keeps unconvertible purchases visible', () => {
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
  const unpriced = calculatePurchasePriceGroups(snapshots, entries, 'EUR', 'organization');
  const [missing] = unpriced.groups[0].assets;
  assert.equal(missing.averagePrice, null);
  assert.equal(missing.balance, 2_250_000);
  assert.equal(missing.pricedQuantity, 0);
  assert.deepEqual(buildPurchasePriceBreakdown('Broker', missing, unpriced.movements).purchases.map(row => row.cost), [null, null]);
});

test('combines currency costs across accounts and reduces split purchases only by the transfer fee', () => {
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
  assert.equal(asset.balance, 2.75);
  assert.equal(asset.pricedQuantity, 2.75);
  assert.equal(asset.averagePrice, 475 / 2.75);
  assert.equal(Math.round(comparePurchasePrice(asset, 'USD', { customRate: 200 }).unrealizedGain!), 75);
  const { purchases, transfers } = buildPurchasePriceBreakdown('BTC', asset, movements);
  assert.deepEqual(purchases.map(row => [row.entry.id, row.quantity, row.cost]), [[2, 1, 300], [1, 1.75, 175]]);
  assert.deepEqual(purchases[1].reductions, ['fee']);
  assert.equal(purchases[1].remainingShare, 0.875);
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
    transfer({ id: 2, month: '2026-02', currency: 'BTC', amount: 2, toAccount: 'Wallet', toAmount: 2 })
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
    assert.deepEqual(groups[0].payments.map(payment => payment.amount), [100, 400]);
  }
});

test('currency history starts at the purchase even if the first snapshot has no holdings', () => {
  const snapshots = [
    snapshot('2026-01'),
    snapshot('2026-02', [{ id: 'broker', name: 'Broker', balances: [{ currency: 'BTC', amount: 1 }] }])
  ];
  const { groups, movements } = calculatePurchasePriceGroups(snapshots, [
    transfer({ id: 1, month: '2026-01', amount: 100, toAmount: 1 })
  ], 'USD', 'currency');
  const [asset] = groups[0].assets;
  const { points } = buildPurchasePriceHistory(asset, 'USD', snapshots, getMonthlyPurchases('BTC', 'BTC', movements));
  assert.deepEqual(points.map(point => [point.average, point.purchaseRate]), [[100, 100], [100, null]]);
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

test('Auto includes purchases before and after the available snapshots', () => {
  const snapshots = [snapshot('2026-03', [
    { id: 'broker', name: 'Broker', balances: [{ currency: 'BTC', amount: 2 }] }
  ])];
  const [btc] = calculatePurchasePriceGroups(snapshots, [
    transfer({ id: 1, month: '2023-01', amount: 500, toAmount: 1 }),
    transfer({ id: 2, month: '2026-03', currency: 'RUB', amount: 8_000, toAmount: 1 }),
    transfer({ id: 3, month: '2026-04', currency: 'RUB', amount: 80_000, toAmount: 1 })
  ], 'USD', 'currency').groups;
  assert.deepEqual(btc.payments.map(payment => payment.month), ['2023-01', '2026-03', '2026-04']);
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
  const options = calculatePurchasePriceGroups(snapshots, entries, 'USD', 'organization').groups;
  assert.deepEqual(options.map(({ name, payments }) => [name, automaticPriceCurrency(payments, snapshots).currency]),
    [['Broker', 'RUB'], ['Wallet', 'USD']]);
  const [btc] = calculatePurchasePriceGroups(snapshots, entries, 'USD', 'currency').groups;
  assert.equal(btc.payments.length, 4);
  const { currency } = automaticPriceCurrency(btc.payments, snapshots);
  assert.equal(currency, 'USD');
  const { groups } = calculatePurchasePriceGroups(snapshots, entries, currency, 'currency');
  assert.equal(groups[0].assets[0].averagePrice, (80_000 / 80 + 1_100) / 4);
});

test('Auto discovers currencies without a base rate and reports missing rates instead of comparing raw amounts', () => {
  const month = '2026-03';
  const snapshots = [snapshot(month, [{ id: 'broker', name: 'Broker', balances: [{ currency: 'BTC', amount: 1 }] }])];
  const entries = [transfer({ id: 1, month, currency: 'EUR', amount: 500, toAmount: 1 })];
  const [{ payments, assets }] = calculatePurchasePriceGroups(snapshots, entries, 'USD', 'currency').groups;
  assert.equal(assets[0].averagePrice, null);
  assert.deepEqual(automaticPriceCurrency([], snapshots, 'RUB'), { currency: 'RUB', reason: 'empty', skipped: 0, skippedGroups: [] });
  assert.deepEqual(automaticPriceCurrency(payments, snapshots), { currency: 'EUR', reason: 'single', skipped: 0, skippedGroups: [] });
  const missingEUR = { month, from: 'EUR', to: 'USD', count: 1, missingRates: ['EUR'] };
  assert.deepEqual(automaticPriceCurrency([...payments, { month, currency: 'GBP', amount: 5 }], snapshots),
    { currency: 'USD', reason: 'missing', skipped: 2, skippedGroups: [
      missingEUR, { month, from: 'GBP', to: 'USD', count: 1, missingRates: ['GBP'] }
    ] });
  assert.deepEqual(automaticPriceCurrency([...payments, { month, currency: 'RUB', amount: 100 }], snapshots),
    { currency: 'RUB', reason: 'volume', skipped: 1, skippedGroups: [missingEUR] });
  assert.equal(automaticPriceCurrency([{ month, currency: 'RUB', amount: 800 }, { month, currency: 'USD', amount: 10 }], snapshots).currency, 'USD');
});

test('Auto counts purchases by month and currency pair and distinguishes absent snapshots from missing rates', () => {
  const january = snapshot('2026-01');
  january.data.sourceRates!.USD = 0;
  const auto = automaticPriceCurrency([
    { month: january.month, currency: 'RUB', amount: 120 },
    { month: '2026-02', currency: 'EUR', amount: 400 },
    { month: january.month, currency: 'EUR', amount: 200 },
    { month: '2026-02', currency: 'eur', amount: 300 },
    { month: '2026-02', currency: 'USD', amount: 10 }
  ], [january], 'USD');
  assert.equal(auto.reason, 'volume');
  assert.equal(auto.skipped, 4);
  assert.deepEqual(auto.skippedGroups, [
    { month: '2026-02', from: 'EUR', to: 'USD', count: 2, missingRates: null },
    { month: january.month, from: 'EUR', to: 'USD', count: 1, missingRates: ['EUR', 'USD'] },
    { month: january.month, from: 'RUB', to: 'USD', count: 1, missingRates: ['USD'] }
  ]);
});

test('Auto uses the USD rate for USDT, while choosing USD directly still prices those purchases', () => {
  const month = '2026-03';
  const march = snapshot(month);
  march.data.sourceRates = { UZS: 0.0064 }; // Implicit RUB reference, no stored USD rate.
  const entries = [
    transfer({ id: 1, month, currency: 'USDT', amount: 100, toAmount: 1 }),
    transfer({ id: 2, month, currency: 'USD', amount: 120, toAmount: 1 }),
    transfer({ id: 3, month, currency: 'UZS', amount: 1_000_000, toAmount: 1 })
  ];
  const [{ payments }] = calculatePurchasePriceGroups([march], entries, 'RUB', 'currency').groups;
  const auto = automaticPriceCurrency(payments, [march], 'RUB');
  assert.equal(auto.currency, 'UZS');
  assert.deepEqual(auto.skippedGroups, [{ month, from: 'USD', to: 'RUB', count: 2, missingRates: ['USD'] }]);
  const manual = calculatePurchasePriceGroups([march], entries, 'USD', 'currency').groups[0].assets[0];
  assert.equal(manual.balance, 3);
  assert.equal(manual.pricedQuantity, 2);
  assert.equal(manual.averagePrice, 110);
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
  const entries = [
    transfer({ id: 1, month: january.month, amount: 50, toAmount: 500_000, toCurrency: 'UZS' }),
    transfer({ id: 2, month: january.month, amount: 60, currency: 'EUR', toAmount: 50, toCurrency: 'USDT' })
  ];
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
