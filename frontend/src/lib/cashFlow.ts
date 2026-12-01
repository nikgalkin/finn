import type { FlowEntry, ParsedSnapshot, SnapshotTiming } from '../types';
import { convertHistoricalAmount } from './finance.ts';
import { snapshotFlowPeriod } from './snapshotMonth.ts';

export const flowsBetweenSnapshots = (
  entries: FlowEntry[], previousMonth: string, currentMonth: string, timing: SnapshotTiming = 'end'
) => {
  const { fromMonth, toMonth } = snapshotFlowPeriod(previousMonth, currentMonth, timing);
  return entries.filter(entry => entry.month >= fromMonth && entry.month <= toMonth);
};

export type FlowPeriodSeed = Omit<FlowEntry, 'id' | 'month'>;

export type FlowPeriodDraft = Omit<FlowPeriodSeed, 'amount' | 'taxRate' | 'toAmount'> & {
  clientID: string;
  id?: number;
  amount: number | string;
  taxRate: number | string;
  toAmount: number | string;
};

export const serializeFlowPeriodEntries = (drafts: FlowPeriodDraft[]) => drafts
  .map(({ clientID: _clientID, ...draft }) => ({
    ...draft,
    amount: Number(draft.amount),
    taxRate: draft.entryType === 'external' && draft.direction === 'in' ? Number(draft.taxRate) : 0,
    toAmount: Number(draft.toAmount || 0)
  }));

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
  count: number;
  missingRateCount: number;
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
    const key = JSON.stringify([account, toAccount, toCurrency]);
    let route = routes.get(key);
    if (!route) {
      route = {
        fromAccount: account, to: { account: toAccount, currency: toCurrency },
        value: 0, sentByCurrency: new Map(), received: 0, count: 0, missingRateCount: 0
      };
      routes.set(key, route);
    }

    const value = convertHistoricalAmount(entry.amount, currency, baseCurrency, snapshotsByMonth.get(entry.month));
    if (Number.isFinite(value) && value > 0) route.value += value;
    else route.missingRateCount += 1;
    route.sentByCurrency.set(currency, (route.sentByCurrency.get(currency) ?? 0) + entry.amount);
    route.received += entry.toAmount;
    route.count += 1;
  }
  return [...routes.values()].sort((left, right) => right.value - left.value);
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
