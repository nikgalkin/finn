import assert from 'node:assert/strict';
import test from 'node:test';
import { cashFlowBetweenSnapshots, copyFlowPeriodEntries, filterTransferDetails, flowAccountBalances, flowBalanceChoices, hasSameCurrencyTransferMismatch, selectFlowBalance, serializeFlowPeriodEntries, summarizeTransferAmounts, summarizeTransferRoutes, updateFlowJournal } from '../src/lib/cashFlow.ts';
import type { FlowEntry } from '../src/types.ts';
import { findFlowCsvDuplicates, parseFlowCsv } from '../src/lib/flowCsv.ts';
import { applySnapshotBalanceAmounts, findFlowSnapshotRows, newFlowSnapshotChanges, previewFlowSnapshotAmounts } from '../src/lib/flowSnapshot.ts';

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

test('previews only new movements and lets the user choose an ambiguous row or skip either transfer leg', () => {
  const transfer: FlowEntry = {
    ...income, id: 2, entryType: 'transfer', direction: 'out', amount: 100,
    toAccount: 'Cash', toCurrency: 'EUR', toAmount: 80
  };
  const changes = newFlowSnapshotChanges([income, transfer], [{ id: income.id }, {}]);
  const organizations = [
    { id: 'bank', name: 'Bank', balances: [
      { currency: 'USD', amount: 500, tags: ['savings'], comment: 'First deposit' },
      { currency: 'USD', amount: 800, tags: ['savings'], comment: 'Second deposit' },
      { currency: 'USD', amount: 300, tags: ['checking'] }
    ] },
    { id: 'cash', name: 'Cash', balances: [{ currency: 'EUR', amount: 0 }] }
  ];
  const rows = findFlowSnapshotRows(changes, organizations);
  assert.deepEqual(rows[0].candidates.map(row => [row.amount, row.comment]), [[500, 'First deposit'], [800, 'Second deposit']]);
  assert.deepEqual(previewFlowSnapshotAmounts(rows, {}).amounts, [{ organizationIndex: 1, balanceIndex: 0, amount: 80 }]);
  const preview = previewFlowSnapshotAmounts(rows, {
    '2-source': { rowKey: '0-1', checked: true },
    '2-destination': { rowKey: '1-0', checked: false }
  });
  assert.deepEqual(preview.rows.map(row => [row.before, row.after]), [[800, 700], [0, 80]]);
  assert.deepEqual(preview.amounts, [{ organizationIndex: 0, balanceIndex: 1, amount: 700 }]);
  const updated = applySnapshotBalanceAmounts(organizations, preview.amounts);
  assert.equal(updated[0].balances[1].comment, 'Second deposit');
  assert.equal(updated[0].balances[1].amount, 700);
  assert.equal(organizations[0].balances[1].amount, 800);
  assert.equal(updated[1], organizations[1]);
});

test('previews new income net of tax and combines checked changes to the same row', () => {
  const incoming = { ...income, amount: 100, taxRate: 10 };
  const spending: FlowEntry = { ...income, id: 2, direction: 'out', amount: 20 };
  const changes = newFlowSnapshotChanges([incoming, spending, { ...income, id: 3, account: '' }], []);
  const rows = findFlowSnapshotRows(changes, [
    { id: 'bank', name: 'Bank', balances: [{ currency: 'USD', amount: '500 + 100', tags: ['savings'] }] }
  ]);
  const preview = previewFlowSnapshotAmounts(rows, {});
  assert.deepEqual(preview.rows.map(row => [row.before, row.after]), [[600, 690], [690, 670]]);
  assert.deepEqual(preview.amounts, [{ organizationIndex: 0, balanceIndex: 0, amount: 670 }]);
  assert.deepEqual(previewFlowSnapshotAmounts(findFlowSnapshotRows(changes, []), {}).amounts, []);
});

test('rebuilds the unapplied preview after going back and saving with the existing movement ID', () => {
  const pending = newFlowSnapshotChanges([income], [{}]);
  const revised = { ...income, amount: 100, taxRate: 0 };
  const existing = { ...income, id: 2 };
  const drafts = [revised, existing];

  const review = newFlowSnapshotChanges(drafts, drafts, pending);
  assert.deepEqual(review.map(change => [change.flowId, change.delta]), [[income.id, 100]]);
  assert.deepEqual(newFlowSnapshotChanges([existing], [existing], pending), []);
  assert.deepEqual(newFlowSnapshotChanges(drafts, drafts), []);
});

test('defaults to the new transfer when another transfer on the same route was already in review', () => {
  const previous: FlowEntry = {
    ...income, month: '2026-12', entryType: 'transfer', direction: 'out',
    account: 'T-Bank', tag: 'deposit', currency: 'RUB', amount: 50_000,
    toAccount: 'Kapitalbank', toTag: 'checking', toCurrency: 'UZS', toAmount: 7_156_000
  };
  const added = { ...previous, id: 2, amount: 25_000, toAmount: 3_578_000 };
  const pending = newFlowSnapshotChanges([previous], [{}]);
  const saved = [previous, added];
  const drafts = [previous, {}];
  const organizations = [
    { id: 't-bank', name: 'T-Bank', balances: [{ currency: 'RUB', amount: 100_000, tags: ['deposit'] }] },
    { id: 'kapitalbank', name: 'Kapitalbank', balances: [{ currency: 'UZS', amount: 0, tags: ['checking'] }] }
  ];
  const preview = (changes: typeof pending) => previewFlowSnapshotAmounts(findFlowSnapshotRows(changes, organizations), {});

  const expectedAmounts = [
    { organizationIndex: 0, balanceIndex: 0, amount: 75_000 },
    { organizationIndex: 1, balanceIndex: 0, amount: 3_578_000 }
  ];
  assert.deepEqual(preview(newFlowSnapshotChanges(saved, drafts)).amounts, expectedAmounts);

  const changes = newFlowSnapshotChanges(saved, drafts, pending);
  assert.deepEqual(preview(changes).rows.map(row => [row.flowId, row.delta, row.checked]), [
    [2, -25_000, true], [2, 3_578_000, true], [1, -50_000, false], [1, 7_156_000, false]
  ]);
  assert.deepEqual(preview(changes).amounts, expectedAmounts);
  assert.deepEqual(preview(newFlowSnapshotChanges(saved, saved, changes)).amounts, expectedAmounts);
});

test('selects external movements and both transfer legs in the snapshot interval without changing the journal', () => {
  const entries: FlowEntry[] = ['2026-09', '2026-10', '2026-11'].flatMap(month => [
    { ...income, month }, { ...income, month, entryType: 'transfer' }
  ]);
  assert.deepEqual(cashFlowBetweenSnapshots(entries, '2026-10', '2026-11', 'start'), {
    period: { fromMonth: '2026-10', toMonth: '2026-10' },
    entries: entries.filter(entry => entry.month === '2026-10')
  });
  assert.deepEqual(cashFlowBetweenSnapshots(entries, '2026-10', '2026-11').entries, entries.filter(entry => entry.month === '2026-11'));
  assert.equal(cashFlowBetweenSnapshots(entries, '2026-09', '2026-11', 'start').entries.length, 4);
  assert.equal(cashFlowBetweenSnapshots(entries, '2026-11', '2026-11', 'start').entries.length, 0);
  assert.equal(entries[0].month, '2026-09');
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
  const transfer: FlowEntry = {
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
  const transfer: FlowEntry = { ...income, entryType: 'transfer', amount: 100, toAccount: 'Broker', toCurrency: 'EUR', toAmount: 85, toTag: 'savings' };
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
  const transfer: FlowEntry = { ...income, entryType: 'transfer', tag: 'checking', toAccount: 'Broker', toCurrency: 'EUR', toTag: 'savings' };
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
  const transfer: FlowEntry = { ...income, entryType: 'transfer', toAccount: 'Broker', toCurrency: 'EUR', toTag: 'savings' };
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

test('copying a period and saving it retains tags without reusing IDs or notes', () => {
  const outgoing = { ...income, id: 2, direction: 'out' as const, tag: 'living', taxRate: 0 };
  const copies = copyFlowPeriodEntries([
    income,
    outgoing,
    { ...income, id: 3, month: '2026-07', tag: 'older' },
    { ...income, id: 4, entryType: 'transfer', tag: 'cash', toTag: 'stocks' }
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
