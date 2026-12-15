import assert from 'node:assert/strict';
import test from 'node:test';
import { buildCashFlowCharts, cashFlowBetweenSnapshots, copyFlowPeriodEntries, groupFlowsByMonth, filterTransferDetails, flowAccountBalances, flowBalanceChoices, flowEntryToPeriodDraft, flowPeriodEditorRows, formatTransferRate, hasSameCurrencyTransferMismatch, selectFlowBalance, serializeFlowPeriodEntries, summarizeTransferAmounts, summarizeTransferRoutes, updateFlowJournal } from '../src/lib/cashFlow.ts';
import type { FlowEntry } from '../src/types.ts';
import { findFlowCsvDuplicates, parseFlowCsv } from '../src/lib/flowCsv.ts';

const income: FlowEntry = {
  id: 1,
  month: '2026-08',
  entryType: 'external',
  direction: 'in',
  counterparty: 'Employer',
  account: 'Bank',
  tag: 'savings',
  currency: 'USD',
  amount: 1200.5,
  taxRate: 6,
  category: 'Salary',
  comment: 'August salary',
  toAccount: '',
  toTag: '',
  toCurrency: '',
  toAmount: 0
};

test('refreshing after a conflict reflects moves in both months, while saving only replaces the edited month', () => {
  const older = { ...income, id: 2, month: '2026-07' };
  const latest = [{ ...older, month: income.month }, { ...income, month: older.month }];
  const refreshed = updateFlowJournal([income, older], { entries: latest });
  assert.deepEqual(refreshed.map(entry => [entry.id, entry.month]), [[2, '2026-08'], [1, '2026-07']]);
  assert.deepEqual(updateFlowJournal(refreshed, { entries: [], month: income.month }), [latest[1]]);
});

test('CSV preview distinguishes accounts and tags on both sides of a movement', () => {
  const preview = parseFlowCsv([
    'month;entry_type;direction;counterparty;account;tag;amount;currency;to_account;to_tag;to_amount;to_currency',
    '2026-08;external;in;Employer;Bank;savings;100;USD',
    '2026-08;external;in;Employer;Broker;savings;100;USD',
    '2026-08;external;in;Employer;Broker;stocks;100;USD',
    '2026-08;external;in;Employer; Broker ;stocks;100;usd',
    '2026-08;transfer;;;Bank;savings;100;USD;Broker;cash;100;USD',
    '2026-08;transfer;;;Bank;checking;100;USD;Broker;cash;100;USD',
    '2026-08;transfer;;;Bank;checking;100;USD;Broker;stocks;100;USD',
    '2026-08;transfer;;;Bank;checking;100;USD;Broker;stocks;100;USD'
  ].join('\n'), 'movements.csv', ['USD']);
  assert.deepEqual(preview.errors, []);
  assert.equal(preview.entries.length, 8);
  assert.deepEqual(findFlowCsvDuplicates(preview.entries, [{ ...preview.entries[0], id: 42 }]), [
    { entryIndex: 0, reason: 'existing' },
    { entryIndex: 3, reason: 'file' },
    { entryIndex: 7, reason: 'file' }
  ]);
});

test('offers currencies for the selected account and matching tag, deduplicating balance rows', () => {
  const accounts = flowAccountBalances([
    { name: 'Bank', balances: [
      { currency: 'USD', tags: ['deposit'] },
      { currency: 'USD', tags: ['deposit', 'savings'] },
      { currency: 'EUR', tags: ['savings'] },
      { currency: 'RUB' }
    ] },
    { name: 'Broker', balances: [{ currency: 'GBP', tags: ['deposit', 'stocks'] }] },
    { name: 'Savings', balances: [{ currency: 'USD', tags: ['savings'] }, { currency: 'EUR', tags: ['savings'] }] },
    { name: 'Wallet', balances: [{ currency: 'EUR', tags: ['cash'] }, { currency: 'RUB' }] }
  ]);
  assert.deepEqual(flowBalanceChoices(accounts, 'bank', 'deposit'), {
    hasBalances: true, hasTag: true, tags: ['deposit', 'savings'], currencies: ['USD']
  });
  assert.deepEqual(flowBalanceChoices(accounts, 'Bank', '').currencies, ['USD', 'EUR', 'RUB']);
  assert.deepEqual(flowBalanceChoices(accounts, 'Bank', 'savings').currencies, ['USD', 'EUR']);

  const previous = { account: 'Bank', tag: '', currency: 'RUB' };
  assert.equal(selectFlowBalance(accounts, previous, { tag: 'deposit' }).currency, 'USD');
  assert.equal(selectFlowBalance(accounts, previous, { tag: 'savings' }).currency, '');
  assert.equal(selectFlowBalance(accounts, { ...previous, currency: 'EUR' }, { tag: 'savings' }).currency, 'EUR');
  assert.equal(selectFlowBalance(accounts, previous, { tag: 'stocks' }).currency, 'RUB');
  assert.deepEqual(selectFlowBalance(accounts, { ...previous, tag: 'savings' }, { account: 'Broker' }), {
    account: 'Broker', tag: '', currency: 'GBP'
  });
  const wallet = selectFlowBalance(accounts, { ...previous, tag: 'deposit' }, { account: 'Wallet' });
  assert.deepEqual(wallet, { account: 'Wallet', tag: 'cash', currency: 'EUR' });
  assert.deepEqual(selectFlowBalance(accounts, wallet, { tag: '' }), {
    account: 'Wallet', tag: '', currency: 'EUR'
  });
  assert.deepEqual(selectFlowBalance(accounts, previous, { account: 'Savings' }), {
    account: 'Savings', tag: 'savings', currency: ''
  });
  assert.deepEqual(selectFlowBalance(accounts, previous, { account: 'New account' }), {
    account: 'New account', tag: '', currency: 'RUB'
  });
});

test('selects external movements and both transfer legs in the snapshot interval without changing the journal', () => {
  const entries: FlowEntry[] = ['2026-09', '2026-10', '2026-11'].flatMap(month => [
    { ...income, month }, { ...income, month, entryType: 'transfer' }
  ]);
  const byMonth = groupFlowsByMonth(entries);
  assert.deepEqual(cashFlowBetweenSnapshots(byMonth, '2026-10', '2026-11', 'start'), {
    period: { fromMonth: '2026-10', toMonth: '2026-10' },
    entries: entries.filter(entry => entry.month === '2026-10')
  });
  assert.deepEqual(cashFlowBetweenSnapshots(byMonth, '2026-10', '2026-11').entries, entries.filter(entry => entry.month === '2026-11'));
  assert.equal(cashFlowBetweenSnapshots(byMonth, '2026-09', '2026-11', 'start').entries.length, 4);
  assert.equal(cashFlowBetweenSnapshots(byMonth, '2026-11', '2026-11', 'start').entries.length, 0);
  assert.equal(entries[0].month, '2026-09');
});

test('shows the same larger exchange rate for either direction in the editor and journal', () => {
  const transfer = { entryType: 'transfer' as const, currency: 'USD', amount: 100, toCurrency: 'RUB', toAmount: 9120 };
  assert.equal(formatTransferRate(transfer), '1 USD = 91.2 RUB');
  assert.equal(formatTransferRate({ ...transfer, currency: 'RUB', amount: '9 120', toCurrency: 'USD', toAmount: '50+50' }), '1 USD = 91.2 RUB');
  assert.equal(formatTransferRate({ ...transfer, amount: '1k', toCurrency: 'BTC', toAmount: '0,01' }), '1 BTC = 100,000 USD');
  assert.equal(formatTransferRate({ ...transfer, amount: '0.001', toCurrency: 'BTC', toAmount: '1e-8' }), '1 BTC = 100,000 USD');
  assert.equal(formatTransferRate({ ...transfer, toCurrency: 'USDT', toAmount: 100 }), '1 USD = 1 USDT');
});

test('hides transfer rates for external movements, same currencies and unfinished inputs', () => {
  const transfer = { entryType: 'transfer' as const, currency: 'USD', amount: '10', toCurrency: 'EUR', toAmount: '9' };
  assert.equal(formatTransferRate({ ...transfer, entryType: 'external' }), '');
  assert.equal(formatTransferRate({ ...transfer, toCurrency: 'USD' }), '');
  assert.equal(formatTransferRate({ ...transfer, currency: '' }), '');
  assert.equal(formatTransferRate({ ...transfer, toCurrency: '' }), '');
  for (const value of ['', '5+', 0, -1, Infinity, NaN]) {
    assert.equal(formatTransferRate({ ...transfer, amount: value }), '');
    assert.equal(formatTransferRate({ ...transfer, toAmount: value }), '');
  }
});

test('flags different positive amounts in a same-currency transfer at the displayed precision', () => {
  const transfer = { entryType: 'transfer' as const, currency: 'USD', toCurrency: 'USD', amount: '100.00', toAmount: '99.99' };
  assert.equal(hasSameCurrencyTransferMismatch(transfer), true);
  assert.equal(hasSameCurrencyTransferMismatch({ ...transfer, toAmount: 100 }), false);
  assert.equal(hasSameCurrencyTransferMismatch({ ...transfer, toCurrency: 'EUR' }), false);
  assert.equal(hasSameCurrencyTransferMismatch({ ...transfer, entryType: 'external' }), false);
  assert.equal(hasSameCurrencyTransferMismatch({ ...transfer, toAmount: '' }), false);
  assert.equal(hasSameCurrencyTransferMismatch({ ...transfer, toAmount: Infinity }), false);
  assert.equal(hasSameCurrencyTransferMismatch({ ...transfer, amount: 0.1 + 0.2, toAmount: 0.3 }), false);
});

test('combines sending currencies per account and destination, using each month’s rate for ribbon values', () => {
  const transfer = {
    ...income, entryType: 'transfer', amount: 100, toAccount: 'Broker', toCurrency: 'EUR', toAmount: 85
  };
  const snapshots = new Map([
    ['2026-08', { id: 1, month: '2026-08', data: { rates: { RUB: 1, USD: 80 }, organizations: [] } }],
    ['2026-10', { id: 2, month: '2026-10', data: { rates: { RUB: 1, USD: 90, EUR: 105 }, organizations: [] } }]
  ]);
  const entries = [
    income,
    transfer,
    { ...transfer, month: '2026-09', amount: 50, toAmount: 42 },
    { ...transfer, month: '2026-10' },
    { ...transfer, month: '2026-10', account: 'Broker', currency: 'EUR', toAccount: 'Bank', toCurrency: 'USD' },
    { ...transfer, toAccount: 'Bank', toCurrency: 'RUB' },
    { ...transfer, currency: 'RUB', amount: 500, month: '2026-09' },
    { ...transfer, currency: 'GBP' },
    { ...transfer, account: 'Wallet', currency: 'GBP' },
    { ...transfer, toCurrency: 'USD', amount: 20, toAmount: 20 },
    { ...transfer, month: '2026-11' }
  ].map((entry, index) => ({ ...entry, id: index + 1 }));
  const routes = summarizeTransferRoutes(entries, snapshots, 'RUB', '2026-08', '2026-10');

  assert.deepEqual(routes[0], {
    fromAccount: 'Bank',
    to: { account: 'Broker', currency: 'EUR' },
    value: 17_500, sentByCurrency: new Map([['USD', 250], ['RUB', 500], ['GBP', 100]]), received: 382,
    entries: [entries[1], entries[2], entries[3], entries[6], entries[7]], missingRateCount: 2
  });
  assert.deepEqual(routes.slice(1).map(({ fromAccount, to, value, entries, missingRateCount }) => (
    [fromAccount, to.account, to.currency, value, entries.map(entry => entry.id), missingRateCount]
  )), [
    ['Broker', 'Bank', 'USD', 10_500, [5], 0],
    ['Bank', 'Bank', 'RUB', 8_000, [6], 0],
    ['Bank', 'Broker', 'USD', 1_600, [10], 0],
    ['Wallet', 'Broker', 'EUR', 0, [9], 1]
  ]);

  assert.deepEqual(summarizeTransferAmounts(routes[0].entries), {
    sent: new Map([['USD', 250], ['RUB', 500], ['GBP', 100]]),
    received: new Map([['EUR', 382]])
  });
  assert.deepEqual(summarizeTransferAmounts(routes.filter(route => route.fromAccount === 'Bank').flatMap(route => route.entries)), {
    sent: new Map([['USD', 370], ['RUB', 500], ['GBP', 100]]),
    received: new Map([['EUR', 382], ['RUB', 85], ['USD', 20]])
  });
  assert.deepEqual(summarizeTransferAmounts(routes.filter(route => route.to.account === 'Broker' && route.to.currency === 'EUR').flatMap(route => route.entries)), {
    sent: new Map([['USD', 250], ['RUB', 500], ['GBP', 200]]),
    received: new Map([['EUR', 467]])
  });
});

test('totals use only the visible transfers even when a hidden transfer shares the route', () => {
  const transfer = { ...income, entryType: 'transfer', amount: 100, toAccount: 'Broker', toCurrency: 'EUR', toAmount: 85, toTag: 'savings' };
  const entries = [transfer, { ...transfer, id: transfer.id + 1, toTag: 'checking' }];
  const [route] = summarizeTransferRoutes(entries, new Map(), 'RUB', '', '');

  assert.deepEqual(summarizeTransferAmounts(route.entries.filter(entry => entry.toTag === 'savings')), {
    sent: new Map([[transfer.currency, 100]]),
    received: new Map([['EUR', 85]])
  });
  assert.deepEqual(summarizeTransferAmounts([]), { sent: new Map(), received: new Map() });
});

test('transfer filters offer only counterparties, tags and currencies compatible with the other filters', () => {
  const all = { account: [], tag: [], currency: [] };
  const transfer = { ...income, entryType: 'transfer', tag: 'checking', toAccount: 'Broker', toCurrency: 'EUR', toTag: 'savings' };
  const entries = [transfer, { ...transfer, toTag: '', toCurrency: 'USD' }, { ...transfer, toAccount: 'Wallet', toTag: 'cash', toCurrency: 'USD' }];

  assert.deepEqual(filterTransferDetails(entries, 'from', { ...all, account: ['Broker'] }).tags, ['', 'savings']);
  assert.deepEqual(filterTransferDetails(entries, 'from', { ...all, tag: ['savings'] }).currencies, ['EUR']);
  const outgoing = filterTransferDetails(entries, 'from', { ...all, tag: [''], currency: ['USD'] });
  assert.deepEqual(outgoing.accounts, ['Broker']);
  assert.deepEqual(outgoing.tags, ['', 'cash']);
  assert.deepEqual(outgoing.visibleEntries, [entries[1]]);

  const incoming = filterTransferDetails([
    transfer, { ...transfer, account: 'Wallet', tag: 'cash' }, { ...transfer, account: 'Union', tag: 'checking', currency: 'GBP' }
  ], 'to', { ...all, account: ['Union'], tag: ['checking'] });
  assert.deepEqual(incoming.accounts, [transfer.account, 'Union']);
  assert.deepEqual(incoming.tags, ['checking']);
  assert.deepEqual(incoming.currencies, ['GBP']);
  assert.equal(incoming.visibleEntries[0].account, 'Union');

  const edited = filterTransferDetails(entries, 'from', { account: ['Wallet', 'Closed Bank'], tag: ['Old tag'], currency: ['GBP'] });
  assert.deepEqual(edited.activeFilters, { ...all, account: ['Wallet'] });
  assert.deepEqual(edited.visibleEntries, [entries[2]]);
});

test('matches any selected value within a transfer filter and keeps selected options available for removal', () => {
  const transfer = { ...income, entryType: 'transfer', toAccount: 'Broker', toCurrency: 'EUR', toTag: 'savings' };
  const entries = [
    transfer,
    { ...transfer, toCurrency: 'USD', toTag: 'checking' },
    { ...transfer, toAccount: 'Wallet', toCurrency: 'USD', toTag: 'cash' },
    { ...transfer, toAccount: 'Union', toCurrency: 'USD', toTag: 'checking' }
  ];
  const filters = { account: ['Broker', 'Wallet'], tag: ['checking', 'cash'], currency: ['USD'] };
  const selected = filterTransferDetails(entries, 'from', filters);
  assert.deepEqual(selected.visibleEntries, [entries[1], entries[2]]);
  assert.deepEqual(selected.tags, ['cash', 'checking']);

  const noMatch = filterTransferDetails(entries, 'from', { ...filters, account: ['Wallet'], tag: ['checking'] });
  assert.deepEqual(noMatch.visibleEntries, []);
  assert.deepEqual(noMatch.accounts, ['Broker', 'Union', 'Wallet']);
  assert.deepEqual(noMatch.tags, ['cash', 'checking']);
});

test('saving an edited period preserves income and both transfer tags in the request', () => {
  const { month: _month, ...entry } = income;
  const drafts = [
    { ...entry, clientID: 'entry-1', amount: '1300.75', taxRate: '6', toAmount: '' },
    {
      ...entry,
      clientID: 'entry-2',
      id: 2,
      entryType: 'transfer' as const,
      direction: 'out' as const,
      tag: 'cash',
      toAccount: 'Broker',
      toTag: 'stocks',
      toCurrency: 'EUR',
      amount: '200',
      toAmount: '180.25'
    }
  ];
  const payload = JSON.parse(JSON.stringify({ entries: serializeFlowPeriodEntries(drafts) }));

  assert.equal(payload.entries[0].id, 1);
  assert.equal(payload.entries[0].tag, 'savings');
  assert.equal(payload.entries[0].amount, 1300.75);
  assert.equal(payload.entries[0].taxRate, 6);
  assert.equal(payload.entries[0].toAmount, 0);
  assert.equal(payload.entries[0].comment, income.comment);
  assert.equal(payload.entries[1].tag, 'cash');
  assert.equal(payload.entries[1].toTag, 'stocks');
  assert.equal(payload.entries[1].toAmount, 180.25);
  assert.equal(payload.entries[1].taxRate, 0);
  assert.ok(payload.entries.every((entry: object) => !('clientID' in entry)));
  assert.equal(drafts[0].amount, '1300.75');
});

test('copying a period and saving it retains creation order and tags without reusing IDs or notes', () => {
  const outgoing = { ...income, id: 2, direction: 'out' as const, tag: 'living', taxRate: 0 };
  const copies = copyFlowPeriodEntries([
    { ...income, id: 4, entryType: 'transfer', tag: 'cash', toTag: 'stocks' },
    outgoing,
    income,
    { ...income, id: 3, month: '2026-07', tag: 'older' }
  ], '2026-08');
  const saved = serializeFlowPeriodEntries(copies.map((entry, index) => ({
    ...entry,
    clientID: `copy-${index}`,
    amount: String(entry.amount)
  })));

  assert.deepEqual(saved.map(entry => entry.tag), ['savings', 'living']);
  assert.ok(saved.every(entry => !('id' in entry) && !('month' in entry)));
  assert.ok(saved.every(entry => entry.comment === ''));
  assert.equal(saved[0].amount, income.amount);
  assert.equal(saved[0].taxRate, 6);
  assert.equal(saved[1].taxRate, 0);
  assert.equal(income.comment, 'August salary');
  assert.equal(income.tag, 'savings');
});

test('saving Auto tags sends empty values so explicit tags can be cleared', () => {
  const { month: _month, ...entry } = income;
  const [saved] = serializeFlowPeriodEntries([{
    ...entry,
    clientID: 'entry-1',
    tag: '',
    toTag: ''
  }]);

  assert.equal(saved.tag, '');
  assert.equal(saved.toTag, '');
});

test('period editor keeps new and saved movements newest first across a save', () => {
  const journal = [{ ...income, id: 2, amount: 200 }, { ...income, amount: 100 }];
  const saved = journal.map(flowEntryToPeriodDraft);
  const first = { ...saved[0], id: undefined, clientID: 'first', amount: '300' };
  const second = { ...first, clientID: 'second', amount: '400' };
  const drafts = [...saved, first, second];
  assert.deepEqual(flowPeriodEditorRows(drafts), [second, first, ...saved]);

  const entries = serializeFlowPeriodEntries(drafts).map((row, i) => ({ ...row, month: income.month, id: row.id ?? i + 1 }));
  const refreshed = updateFlowJournal(journal, { month: income.month, entries });
  assert.deepEqual(refreshed.map(row => row.amount), [400, 300, 200, 100]);
  const reopened = refreshed.map(flowEntryToPeriodDraft);
  assert.deepEqual(flowPeriodEditorRows(reopened), reopened);
});

test('copies appear immediately after their source without changing submission order', () => {
  const saved = flowEntryToPeriodDraft(income);
  const next = flowEntryToPeriodDraft({ ...income, id: 2 });
  const first = { ...saved, id: undefined, clientID: 'first', copiedFrom: saved.clientID };
  const nested = { ...first, clientID: 'nested', copiedFrom: first.clientID };
  const second = { ...first, clientID: 'second' };
  const added = { ...saved, id: undefined, clientID: 'added' };
  const drafts = [next, saved, first, nested, second, added];

  assert.deepEqual(flowPeriodEditorRows(drafts), [added, next, saved, second, first, nested]);
  assert.deepEqual(drafts, [next, saved, first, nested, second, added]);
  assert.ok(serializeFlowPeriodEntries(drafts).every(row => !('copiedFrom' in row) && !('clientID' in row)));
  assert.deepEqual(flowPeriodEditorRows(drafts.filter(row => row !== saved)), [added, second, first, nested, next]);
});

test('indexes rows in journal order across a year boundary and keeps edits sorted', () => {
  const jan = { ...income, month: '2027-01', id: 3 };
  const nov = { ...income, month: '2026-11', id: 2 };
  const earlier = { ...nov, id: 1 };
  const rows = updateFlowJournal([jan, earlier], { month: nov.month, entries: [earlier, nov] });
  assert.deepEqual(rows, [jan, nov, earlier]);
  const byMonth = groupFlowsByMonth(rows);
  assert.deepEqual([...byMonth.keys()], ['2027-01', '2026-11']);
  assert.deepEqual(cashFlowBetweenSnapshots(byMonth, '2026-10', '2027-01').entries, rows);
  assert.deepEqual(cashFlowBetweenSnapshots(byMonth, '2026-11', '2027-01', 'start').entries, [nov, earlier]);
  assert.deepEqual(cashFlowBetweenSnapshots(byMonth, '2026-11', '2026-12').entries, []);
});

test('monthly charts share rates, skip transfers and preserve chronological event order', () => {
  const months = ['2026-08', '2026-09', '2026-10', '2026-11'];
  const snapshots = months.map((month, id) => ({ id, month, data: { rates: { RUB: 1, USD: 90 }, organizations: [] } }));
  const journal: FlowEntry[] = [
    { ...income, id: 6, month: months[3], amount: 100, taxRate: 0 },
    { ...income, id: 5, month: months[2], amount: 20, taxRate: 100 },
    { ...income, id: 4, entryType: 'transfer' },
    { ...income, id: 3, amount: 45, direction: 'out', taxRate: 0 },
    { ...income, id: 2, amount: 100, taxRate: 10 },
    { ...income, id: 1, month: '2026-07' }
  ];
  const { cashFlowMonthlyData: points, cashFlowEventsData: events } = buildCashFlowCharts(snapshots, groupFlowsByMonth(journal), 'RUB');
  assert.deepEqual(points[0], {
    month: months[0], 'Gross incoming': 9000, 'After-tax income': 8100, Spending: -4050,
    Taxes: -900, 'Net saved': 4050, 'Savings rate': 50, '3M average': 50
  });
  assert.deepEqual(points.map(point => point['3M average']), [50, 50, 50, 100]);
  assert.equal(points[2].Taxes, -1800);
  assert.deepEqual(events.map(event => [event.id, event.amount]), [[2, 8100], [3, -4050], [6, 9000]]);
  assert.equal(events[0].taxAmount, 900);
  assert.equal(journal[0].id, 6);
});
