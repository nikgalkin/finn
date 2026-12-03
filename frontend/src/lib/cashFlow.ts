import type { Balance, FlowEntry, ParsedSnapshot, SnapshotTiming } from '../types';
import { convertHistoricalAmount } from './finance.ts';
import { formatFullFlowAmount } from './format.ts';
import { snapshotFlowPeriod } from './snapshotMonth.ts';

export const cashFlowBetweenSnapshots = (
  entries: FlowEntry[], previousMonth: string, currentMonth: string, timing: SnapshotTiming = 'end'
) => {
  const period = snapshotFlowPeriod(previousMonth, currentMonth, timing);
  return { period, entries: entries.filter(entry => entry.month >= period.fromMonth && entry.month <= period.toMonth) };
};

export type FlowPeriodSeed = Omit<FlowEntry, 'id' | 'month'>;

export type FlowJournalUpdate = { entries: FlowEntry[]; month?: string };

export const sortFlowEntries = (entries: FlowEntry[]) => [...entries].sort((left, right) => (
  right.month.localeCompare(left.month) || right.id - left.id
));

export const updateFlowJournal = (previous: FlowEntry[], { entries, month }: FlowJournalUpdate) => month === undefined
  ? entries
  : [...previous.filter(entry => entry.month !== month), ...entries];

export type FlowPeriodDraft = Omit<FlowPeriodSeed, 'amount' | 'taxRate' | 'toAmount'> & {
  clientID: string;
  id?: number;
  reviewRecovered?: true;
  amount: number | string;
  taxRate: number | string;
  toAmount: number | string;
};

export function hasSameCurrencyTransferMismatch({
  entryType, currency, toCurrency, amount, toAmount
}: Pick<FlowPeriodDraft, 'entryType' | 'currency' | 'toCurrency' | 'amount' | 'toAmount'>) {
  if (entryType !== 'transfer' || !currency || currency !== toCurrency) return false;
  const sent = Number(amount);
  const received = Number(toAmount);
  return Number.isFinite(sent) && sent > 0 && Number.isFinite(received) && received > 0
    && formatFullFlowAmount(sent, currency) !== formatFullFlowAmount(received, currency);
}

export const withFlowEntryDefaults = (entry: FlowEntry): FlowEntry => ({
  ...entry,
  entryType: entry.entryType || 'external',
  account: entry.account || '',
  tag: entry.tag || '',
  taxRate: entry.taxRate || 0,
  toAccount: entry.toAccount || '',
  toTag: entry.toTag || '',
  toCurrency: entry.toCurrency || '',
  toAmount: entry.toAmount || 0
});

export const flowEntryToPeriodDraft = (entry: FlowEntry): FlowPeriodDraft => {
  const { month: _month, ...draft } = withFlowEntryDefaults(entry);
  return {
    ...draft,
    clientID: `entry-${draft.id}`,
    amount: String(draft.amount),
    toCurrency: draft.toCurrency || draft.currency,
    toAmount: draft.toAmount ? String(draft.toAmount) : ''
  };
};

export function normalizeFlowMovement(entry: FlowPeriodSeed): FlowPeriodSeed {
  const entryType = (entry.entryType.trim().toLowerCase() || 'external') as FlowEntry['entryType'];
  const transfer = entryType === 'transfer';
  const direction = transfer ? 'out' : entry.direction.trim().toLowerCase() as FlowEntry['direction'];
  return {
    entryType,
    direction,
    counterparty: transfer ? '' : entry.counterparty.trim(),
    account: entry.account.trim(),
    tag: entry.tag.trim(),
    currency: entry.currency.trim().toUpperCase(),
    amount: entry.amount,
    taxRate: direction === 'in' ? entry.taxRate : 0,
    category: transfer ? '' : entry.category.trim(),
    comment: entry.comment.trim(),
    toAccount: transfer ? entry.toAccount.trim() : '',
    toTag: transfer ? entry.toTag.trim() : '',
    toCurrency: transfer ? entry.toCurrency.trim().toUpperCase() : '',
    toAmount: transfer ? entry.toAmount : 0
  };
}

export const serializeFlowPeriodEntry = ({ clientID: _clientID, reviewRecovered: _reviewRecovered, ...draft }: FlowPeriodDraft) => ({
  ...draft,
  amount: Number(draft.amount),
  taxRate: draft.entryType === 'external' && draft.direction === 'in' ? Number(draft.taxRate) : 0,
  toAmount: Number(draft.toAmount || 0)
});

export const serializeFlowPeriodEntries = (drafts: FlowPeriodDraft[]) => drafts.map(serializeFlowPeriodEntry);

type FlowBalanceReference = Pick<Balance, 'currency' | 'tags'>;
export type FlowBalanceOrganization = { name: string; balances: readonly FlowBalanceReference[] };
type FlowEndpoint = Pick<FlowEntry, 'account' | 'currency' | 'tag'>;

const balanceKey = (value: string) => value.trim().toLocaleLowerCase();

export const flowAccountBalances = (organizations: readonly FlowBalanceOrganization[]) => {
  const byAccount = new Map<string, FlowBalanceReference[]>();
  for (const organization of organizations) {
    const key = balanceKey(organization.name);
    if (!key) continue;
    byAccount.set(key, [...(byAccount.get(key) ?? []), ...organization.balances.filter(balance => balance.currency?.trim())]);
  }
  return byAccount;
};

export const flowBalanceChoices = (
  accounts: ReturnType<typeof flowAccountBalances>, account: string, tag: string
) => {
  const balances = accounts.get(balanceKey(account)) ?? [];
  const matching = tag ? balances.filter(balance => balance.tags?.some(value => balanceKey(value) === balanceKey(tag))) : [];
  return {
    hasBalances: balances.length > 0,
    hasTag: matching.length > 0,
    tags: [...new Set(balances.flatMap(balance => balance.tags ?? []).map(value => value.trim()).filter(Boolean))],
    currencies: [...new Set((matching.length ? matching : balances).map(balance => balance.currency.trim().toUpperCase()))]
  };
};

export const selectFlowBalance = (
  accounts: ReturnType<typeof flowAccountBalances>, previous: FlowEndpoint, change: Partial<Pick<FlowEndpoint, 'account' | 'tag'>>
): FlowEndpoint => {
  const account = change.account ?? previous.account;
  let tag = change.tag ?? previous.tag;
  if (account === previous.account && tag === previous.tag) return { account, tag, currency: previous.currency };

  let choices = flowBalanceChoices(accounts, account, tag);
  if (change.account !== undefined && choices.hasBalances && !choices.hasTag) {
    const accountTag = choices.tags.length === 1 ? choices.tags[0] : '';
    if (tag !== accountTag) {
      tag = accountTag;
      choices = flowBalanceChoices(accounts, account, tag);
    }
  }
  if (!choices.hasBalances || (tag && !choices.hasTag)) return { account, tag, currency: previous.currency };

  const currency = choices.currencies.length === 1
    ? choices.currencies[0]
    : choices.currencies.includes(previous.currency) ? previous.currency : '';
  return { account, tag, currency };
};

type FlowCurrencySummary = {
  incoming: number;
  incomingNet: number;
  outgoing: number;
  tax: number;
  net: number;
};

export type FlowSummary = Array<[string, FlowCurrencySummary]>;

export type TransferEndpoint = { account: string; currency: string };

export type TransferRoute = {
  fromAccount: string;
  to: TransferEndpoint;
  value: number;
  sentByCurrency: Map<string, number>;
  received: number;
  entries: FlowEntry[];
  missingRateCount: number;
};

export const transferEndpointKey = ({ account, currency }: TransferEndpoint) => JSON.stringify([account, currency]);

export const transferRouteKey = ({ fromAccount, to }: Pick<TransferRoute, 'fromAccount' | 'to'>) => (
  JSON.stringify([fromAccount, to.account, to.currency])
);

const addCurrencyAmount = (totals: Map<string, number>, currency: string, amount: number) => {
  totals.set(currency, (totals.get(currency) ?? 0) + amount);
};

export function summarizeTransferRoutes(
  entries: FlowEntry[],
  snapshotsByMonth: ReadonlyMap<string, ParsedSnapshot>,
  baseCurrency: string,
  startMonth: string,
  endMonth: string
): TransferRoute[] {
  const routes = new Map<string, TransferRoute>();
  for (const entry of entries) {
    if (entry.entryType !== 'transfer' || (startMonth && entry.month < startMonth) || (endMonth && entry.month > endMonth)) continue;

    const { account, currency, toAccount, toCurrency } = entry;
    const endpoints = { fromAccount: account, to: { account: toAccount, currency: toCurrency } };
    const key = transferRouteKey(endpoints);
    let route = routes.get(key);
    if (!route) {
      route = {
        ...endpoints,
        value: 0, sentByCurrency: new Map(), received: 0, entries: [], missingRateCount: 0
      };
      routes.set(key, route);
    }

    const value = convertHistoricalAmount(entry.amount, currency, baseCurrency, snapshotsByMonth.get(entry.month));
    if (Number.isFinite(value) && value > 0) route.value += value;
    else route.missingRateCount += 1;
    addCurrencyAmount(route.sentByCurrency, currency, entry.amount);
    route.received += entry.toAmount;
    route.entries.push(entry);
  }
  return [...routes.values()].sort((left, right) => right.value - left.value);
}

export function summarizeTransferAmounts(entries: readonly FlowEntry[]) {
  const sent = new Map<string, number>();
  const received = new Map<string, number>();
  for (const { currency, amount, toCurrency, toAmount } of entries) {
    addCurrencyAmount(sent, currency, amount);
    addCurrencyAmount(received, toCurrency, toAmount);
  }
  return { sent, received };
}

const TRANSFER_FILTER_FIELDS = ['account', 'tag', 'currency'] as const;
export type TransferFilters = Record<typeof TRANSFER_FILTER_FIELDS[number], readonly string[]>;

export function filterTransferDetails(entries: FlowEntry[], side: 'from' | 'to', filters: TransferFilters) {
  const counterpartFields = side === 'from'
    ? { account: 'toAccount', tag: 'toTag', currency: 'toCurrency' } as const
    : { account: 'account', tag: 'tag', currency: 'currency' } as const;
  let activeFilters = filters;

  for (const field of TRANSFER_FILTER_FIELDS) {
    const selected = filters[field];
    if (selected.length === 0) continue;
    const available = new Set(entries.map(entry => entry[counterpartFields[field]]));
    const remaining = selected.filter(value => available.has(value));
    if (remaining.length !== selected.length) activeFilters = { ...activeFilters, [field]: remaining };
  }

  const matchesField = (entry: FlowEntry, field: keyof TransferFilters) => (
    activeFilters[field].length === 0 || activeFilters[field].includes(entry[counterpartFields[field]])
  );
  const availableOptions = (field: keyof TransferFilters) => {
    const options = new Set(activeFilters[field]);
    for (const entry of entries) {
      if (TRANSFER_FILTER_FIELDS.every(other => other === field || matchesField(entry, other))) {
        options.add(entry[counterpartFields[field]]);
      }
    }
    return [...options].sort();
  };

  return {
    activeFilters,
    visibleEntries: entries.filter(entry => TRANSFER_FILTER_FIELDS.every(field => matchesField(entry, field))),
    accounts: availableOptions('account'), tags: availableOptions('tag'), currencies: availableOptions('currency')
  };
}

export const calculateFlowTax = (
  entry: Pick<FlowEntry, 'entryType' | 'direction' | 'amount' | 'taxRate'>
) => entry.entryType !== 'transfer' && entry.direction === 'in' ? entry.amount * (entry.taxRate || 0) / 100 : 0;

export const copyFlowPeriodEntries = (entries: FlowEntry[], month: string): FlowPeriodSeed[] => entries
  .filter(entry => entry.month === month && entry.entryType !== 'transfer')
  .map(({ id: _id, month: _month, ...entry }) => ({ ...entry, taxRate: entry.taxRate || 0, comment: '' }));

export const summarizeFlowEntries = (entries: FlowEntry[]): FlowSummary => {
  const byCurrency = new Map<string, FlowCurrencySummary>();

  entries.forEach(entry => {
    if (entry.entryType === 'transfer') return;
    const total = byCurrency.get(entry.currency) || {
      incoming: 0,
      incomingNet: 0,
      outgoing: 0,
      tax: 0,
      net: 0
    };

    if (entry.direction === 'in') {
      total.incoming += entry.amount;
      total.tax += calculateFlowTax(entry);
    } else {
      total.outgoing += entry.amount;
    }

    total.incomingNet = total.incoming - total.tax;
    total.net = total.incomingNet - total.outgoing;
    byCurrency.set(entry.currency, total);
  });

  return Array.from(byCurrency.entries()).sort(([left], [right]) => left.localeCompare(right));
};
