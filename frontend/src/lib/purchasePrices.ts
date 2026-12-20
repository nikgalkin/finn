import type { FlowEntry, ParsedSnapshot } from '../types';
import { groupFlowsByMonth, sortFlowEntries, transferEndpointKey } from './cashFlow.ts';
import { getFetchedCurrencyRate } from './exchangeRates.ts';
import { calculateRateChangePercent } from './financialCalculators.ts';
import { convertHistoricalAmount, missingHistoricalRates, orientExchangeRate } from './finance.ts';
import { parseNumberExpression } from './numberExpression.ts';

export type PurchasePriceGrouping = 'organization' | 'currency';

type PricedQuantity = { quantity: number; cost: number };
// A missing conversion rate must not change the number of units left in Cash Flow.
type Position = PricedQuantity & { pricedQuantity: number; group: string; currency: string; boughtHere: boolean };
// Amounts in a conversion are in the payment currency, costs in the selected price currency.
type ConversionPart = { source: 'average' | 'snapshot' | 'missing'; amount: number; cost: number | null };
type PurchaseCredit = PricedQuantity & {
  pricedQuantity: number;
  kind: 'purchase' | 'transfer';
  to: string;
  group: string;
  conversion?: ConversionPart[];
};
type Debit = { key: string; removedShare: number };

export type PurchasePriceMovement = {
  entry: FlowEntry;
  debit?: Debit;
  credit?: PurchaseCredit;
};

type Reduction = 'expense' | 'exchange' | 'transfer' | 'fee';
type PurchasePriceSource = {
  entry: FlowEntry;
  quantity: number;
  pricedQuantity: number;
  conversion?: ConversionPart[];
  originalCost: number | null;
  originalPricedQuantity: number;
  cost: number | null;
  remainingShare: number;
  reductions: Reduction[];
};
type MonthlyPurchases = PricedQuantity & { count: number };

export type AssetPurchasePrice = {
  currency: string;
  balance: number;
  pricedQuantity: number;
  averagePrice: number | null;
  snapshotRate: number | null;
  averageByMonth?: ReadonlyMap<string, number | null>;
  groupBy?: PurchasePriceGrouping;
};

type PurchasePayment = Pick<FlowEntry, 'month' | 'currency' | 'amount'> & {
  valuation?: { currency: string; cost: number | null };
};
type PurchasePriceGroup = { name: string; assets: AssetPurchasePrice[]; payments: PurchasePayment[] };

export type PurchasePriceSelection = {
  chartCurrency?: string;
  breakdownCurrency?: string;
};

export function togglePurchasePriceBreakdown(
  selection: PurchasePriceSelection, { currency, averagePrice }: AssetPurchasePrice
): PurchasePriceSelection {
  return {
    breakdownCurrency: selection.breakdownCurrency === currency ? undefined : currency,
    chartCurrency: averagePrice === null ? selection.chartCurrency : currency
  };
}

const accountKey = (name: string) => name.trim().toLocaleLowerCase();
const currencyKey = (currency: string) => currency.trim().toUpperCase();
const isPositive = (value: number) => Number.isFinite(value) && value > 0;
const pricingCurrency = (currency: string) => currency === 'USDT' ? 'USD' : currency;
const assetKey = (group: string, currency: string) => transferEndpointKey({ account: group, currency });

function getSnapshotAssetRate(currency: string, quoteCurrency: string, snapshot?: ParsedSnapshot) {
  if (!snapshot) return null;
  const rate = convertHistoricalAmount(1, currency, quoteCurrency, snapshot);
  return isPositive(rate) ? rate : null;
}

const receivedShare = (entry: FlowEntry) => Math.min(1, entry.toAmount / entry.amount);

// A series of fractional debits can leave a few bits of rounding error on either side
// of zero. Keep the tolerance well below the journal's smallest unit (0.00000001).
const coversQuantity = (available: number, needed: number) =>
  available >= needed || needed - available <= Math.min(1e-10, needed * 1e-8);

function priceExchange(
  entry: FlowEntry, quote: string, debited: PricedQuantity, snapshot?: ParsedSnapshot
) {
  const payment = pricingCurrency(currencyKey(entry.currency));
  const { amount, toAmount } = entry;
  // A payment in the quote itself (including USD / USDT) is already exact.
  if (payment === quote) return { cost: amount, pricedQuantity: toAmount };

  const conversion: ConversionPart[] = [];
  const covered = coversQuantity(debited.quantity, amount) ? amount : debited.quantity;
  if (covered > 0) conversion.push({ source: 'average', amount: covered, cost: debited.cost });
  const remainder = amount - covered;
  let cost = debited.cost;
  let pricedQuantity = toAmount;
  if (remainder > 0) {
    const fallback = convertHistoricalAmount(remainder, payment, quote, snapshot);
    if (isPositive(fallback)) {
      conversion.push({ source: 'snapshot', amount: remainder, cost: fallback });
      cost += fallback;
    } else {
      conversion.push({ source: 'missing', amount: remainder, cost: null });
      pricedQuantity = toAmount * (covered / amount);
    }
  }
  return { cost, pricedQuantity, conversion };
}

function applyMovement(
  entry: FlowEntry, positions: Map<string, Position>, groupBy: PurchasePriceGrouping,
  pricingQuote: string, snapshot?: ParsedSnapshot
): PurchasePriceMovement | undefined {
  const transfer = entry.entryType === 'transfer';
  if (!isPositive(entry.amount) || (!transfer && entry.direction !== 'out')) return;
  const account = accountKey(entry.account);
  const currency = currencyKey(entry.currency);
  const toAccount = accountKey(entry.toAccount);
  const toCurrency = currencyKey(entry.toCurrency);
  if (transfer && (!toAccount || !toCurrency || !isPositive(entry.toAmount))) return;
  if (transfer && account === toAccount && currency === toCurrency) return;

  const key = assetKey(account, currency);
  const source = positions.get(key);
  let debit: Debit | undefined;
  let quantity = 0;
  let pricedQuantity = 0;
  let cost = 0;
  if (source) {
    quantity = coversQuantity(entry.amount, source.quantity) ? source.quantity : entry.amount;
    const removedShare = quantity / source.quantity;
    debit = { key, removedShare };
    pricedQuantity = source.pricedQuantity === source.quantity ? quantity : source.pricedQuantity * removedShare;
    cost = source.cost * removedShare;
    if (removedShare === 1) positions.delete(key);
    else {
      source.quantity -= quantity;
      source.pricedQuantity -= pricedQuantity;
      source.cost *= 1 - removedShare;
    }
  }

  let credit: PurchaseCredit | undefined;
  const purchase = currency !== toCurrency;
  if (transfer && (purchase || source)) {
    const to = assetKey(toAccount, toCurrency);
    const group = groupBy === 'currency' ? toCurrency : toAccount;
    if (purchase) {
      const valuation = priceExchange(entry, pricingQuote, { quantity: pricedQuantity, cost }, snapshot);
      credit = { kind: 'purchase', to, group, quantity: entry.toAmount, ...valuation };
    } else {
      const share = receivedShare(entry);
      credit = {
        kind: 'transfer', to, group,
        quantity: quantity * share, pricedQuantity: pricedQuantity * share, cost: cost * share
      };
    }
    const existing = positions.get(to);
    positions.set(to, {
      group, currency: toCurrency, boughtHere: purchase || existing?.boughtHere === true,
      quantity: (existing?.quantity ?? 0) + credit.quantity,
      pricedQuantity: (existing?.pricedQuantity ?? 0) + credit.pricedQuantity,
      cost: (existing?.cost ?? 0) + credit.cost
    });
  }
  if (debit || credit) return { entry, debit, credit };
}

// Debits always operate on individual accounts. Only the currency view needs aggregation.
function sumByCurrency(positions: Map<string, Position>) {
  const totals = new Map<string, Position>();
  for (const position of positions.values()) {
    const total = totals.get(position.currency);
    if (!total) {
      totals.set(position.currency, { ...position });
      continue;
    }
    total.quantity += position.quantity;
    total.pricedQuantity += position.pricedQuantity;
    total.cost += position.cost;
  }
  return totals;
}

function recordCredit(
  groups: Map<string, PurchasePriceGroup>, entry: FlowEntry, credit: PurchaseCredit,
  groupBy: PurchasePriceGrouping, pricingQuote: string
) {
  const name = groupBy === 'organization' ? entry.toAccount.trim() : credit.group;
  let group = groups.get(credit.group);
  if (!group) {
    group = { name, assets: [], payments: [] };
    groups.set(credit.group, group);
  } else {
    group.name = name;
  }
  if (credit.kind !== 'purchase') return;

  // Auto compares gross payments, including spent purchases, at their full cost only.
  group.payments.push({
    month: entry.month, currency: entry.currency, amount: entry.amount,
    valuation: { currency: pricingQuote, cost: credit.pricedQuantity === credit.quantity ? credit.cost : null }
  });
}

export function calculatePurchasePriceGroups(
  snapshots: readonly ParsedSnapshot[], entries: FlowEntry[], quoteCurrency: string,
  groupBy: PurchasePriceGrouping
) {
  const snapshotsByMonth = new Map(snapshots.map(snapshot => [snapshot.month, snapshot]));
  const latest = snapshots.reduce<ParsedSnapshot | undefined>(
    (last, snapshot) => !last || snapshot.month > last.month ? snapshot : last, undefined
  );
  const movements: PurchasePriceMovement[] = [];
  const pricingQuote = pricingCurrency(currencyKey(quoteCurrency));
  const groupsByKey = new Map<string, PurchasePriceGroup>();
  const positions = new Map<string, Position>();
  const history = new Map<string, Map<string, number | null>>();
  const flows = groupFlowsByMonth(sortFlowEntries(entries).reverse());
  let month: string | undefined;
  let totals = positions;
  for (const [date, rows] of flows) {
    month = date;
    const activeIds = new Set(totals.keys());
    const snapshot = snapshotsByMonth.get(date);
    for (const entry of rows) {
      const movement = applyMovement(entry, positions, groupBy, pricingQuote, snapshot);
      if (!movement) continue;
      movements.push(movement);
      if (movement.credit) recordCredit(groupsByKey, entry, movement.credit, groupBy, pricingQuote);
    }

    totals = groupBy === 'currency' ? sumByCurrency(positions) : positions;
    // Record a gap when a position closes, even if it is bought again later.
    for (const id of totals.keys()) activeIds.add(id);
    for (const id of activeIds) {
      const total = totals.get(id);
      const averageByMonth = history.get(id) ?? new Map<string, number | null>();
      averageByMonth.set(date, total?.pricedQuantity ? total.cost / total.pricedQuantity : null);
      history.set(id, averageByMonth);
    }
  }

  const visible = new Set<PurchasePriceGroup>();
  for (const [id, { group, currency, quantity, pricedQuantity, cost, boughtHere }] of totals) {
    const reportGroup = groupsByKey.get(group)!;
    if (groupBy === 'currency' || boughtHere) visible.add(reportGroup);
    reportGroup.assets.push({
      currency, balance: quantity, pricedQuantity, groupBy,
      averagePrice: pricedQuantity ? cost / pricedQuantity : null,
      snapshotRate: getSnapshotAssetRate(currency, quoteCurrency, latest),
      averageByMonth: history.get(id)
    });
  }
  const groups = [...visible].sort((left, right) => left.name.localeCompare(right.name));
  for (const group of groups) group.assets.sort((left, right) => left.currency.localeCompare(right.currency));
  return { month, groups, movements };
}

export function buildPurchasePriceBreakdown(group: string, asset: AssetPurchasePrice, movements: readonly PurchasePriceMovement[]) {
  const purchases: PurchasePriceSource[] = [];
  const transfers: PurchasePriceSource[] = [];

  // Trace the share of each account that ends up in the selection, merging split transfers.
  type Trace = { share: number; reductions: Reduction[] };
  const traces = new Map<string, Trace>();
  const selected = assetKey(accountKey(group), asset.currency);
  const trace = (key: string): Trace => traces.get(key) ?? (
    asset.groupBy === 'currency' || key === selected
      ? { share: 1, reductions: [] }
      : { share: 0, reductions: ['transfer'] }
  );
  for (let index = movements.length - 1; index >= 0; index--) {
    const { entry, debit, credit } = movements[index];
    const destination = credit && currencyKey(entry.toCurrency) === asset.currency ? trace(credit.to) : undefined;
    if (credit && destination && destination.share > 0) {
      const { share, reductions } = destination;
      const row = {
        entry, quantity: credit.quantity * share, pricedQuantity: credit.pricedQuantity * share,
        remainingShare: share, reductions,
        conversion: credit.conversion, originalPricedQuantity: credit.pricedQuantity,
        originalCost: credit.pricedQuantity ? credit.cost : null,
        cost: credit.pricedQuantity ? credit.cost * share : null
      };
      if (credit.kind === 'purchase') purchases.push(row);
      else transfers.push(row);
    }
    if (!debit || currencyKey(entry.currency) !== asset.currency) continue;
    const { key, removedShare } = debit;
    const source = trace(key);
    const reductions = new Set<Reduction>(removedShare < 1 ? source.reductions : []);
    let share = source.share * (1 - removedShare);
    if (credit?.kind === 'transfer' && destination) {
      const received = receivedShare(entry);
      share += destination.share * received * removedShare;
      for (const reason of destination.reductions) reductions.add(reason);
      if (received < 1 && destination.share > 0) reductions.add('fee');
    } else {
      reductions.add(entry.entryType === 'transfer' ? 'exchange' : 'expense');
    }
    traces.set(key, { share, reductions: [...reductions] });
  }

  return { purchases, transfers };
}

type SkippedPurchases = {
  month: string;
  from: string;
  to: string;
  count: number;
  missingRates: string[] | null; // No snapshot for this month when null.
};
type AutomaticPriceCurrency = {
  currency: string;
  reason: 'empty' | 'single' | 'volume' | 'missing';
  skipped: number;
  skippedGroups: SkippedPurchases[];
};

export function automaticPriceCurrency(
  payments: readonly PurchasePayment[], snapshots: readonly ParsedSnapshot[], baseCurrency = 'USD'
): AutomaticPriceCurrency {
  const base = pricingCurrency(currencyKey(baseCurrency) || 'USD');
  const currencies = new Set(payments.map(({ currency }) => pricingCurrency(currencyKey(currency))));
  if (!currencies.size) return { currency: base, reason: 'empty', skipped: 0, skippedGroups: [] };
  // A single payment currency needs no conversion, even when there is no rate for that month.
  if (currencies.size === 1) return { currency: [...currencies][0], reason: 'single', skipped: 0, skippedGroups: [] };

  const byMonth = new Map(snapshots.map(snapshot => [snapshot.month, snapshot]));
  const totals = new Map<string, number>();
  const gaps = new Map<string, SkippedPurchases>();
  let skipped = 0;
  for (const payment of payments) {
    const currency = pricingCurrency(currencyKey(payment.currency));
    const snapshot = byMonth.get(payment.month);
    const amount = payment.valuation?.currency === base
      ? payment.valuation.cost
      : convertHistoricalAmount(payment.amount, currency, base, snapshot);
    if (amount !== null && isPositive(amount)) {
      totals.set(currency, (totals.get(currency) ?? 0) + amount);
      continue;
    }
    skipped++;
    const key = `${payment.month}/${currency}`;
    const gap = gaps.get(key);
    if (gap) gap.count++;
    else gaps.set(key, {
      month: payment.month, from: currency, to: base, count: 1,
      missingRates: snapshot ? missingHistoricalRates(currency, base, snapshot) : null
    });
  }
  let currency = base;
  let largest = 0;
  for (const [candidate, total] of totals) {
    if (total > largest || (total === largest && candidate === base)) {
      currency = candidate;
      largest = total;
    }
  }
  const skippedGroups = [...gaps.values()].sort((a, b) => b.month.localeCompare(a.month) || a.from.localeCompare(b.from));
  return { currency, reason: totals.size ? 'volume' : 'missing', skipped, skippedGroups };
}

export function getMonthlyPurchases(group: string, currency: string, movements: readonly PurchasePriceMovement[]) {
  const months = new Map<string, MonthlyPurchases>();
  const organizationKey = assetKey(accountKey(group), currency);
  for (const { entry, credit } of movements) {
    if (credit?.kind !== 'purchase' || !credit.pricedQuantity || currencyKey(entry.toCurrency) !== currency) continue;
    if (credit.group !== group && credit.to !== organizationKey) continue;
    const current = months.get(entry.month) ?? { count: 0, quantity: 0, cost: 0 };
    current.count++;
    current.quantity += credit.pricedQuantity;
    current.cost += credit.cost;
    months.set(entry.month, current);
  }
  return months;
}

export function comparePurchasePrice(
  { currency, averagePrice, snapshotRate, pricedQuantity }: AssetPurchasePrice,
  quoteCurrency: string,
  { latestRates, customRate }: { latestRates?: Record<string, number>; customRate?: number | string } = {}
) {
  const { fromCurrency, toCurrency, inverted } = orientExchangeRate(currency, quoteCurrency, averagePrice ?? snapshotRate ?? 1);
  const orient = (rate: number | null) => rate === null || !inverted ? rate : 1 / rate;

  // The feed quotes asset units per price currency. Manual input follows the displayed pair.
  const latest = latestRates && getFetchedCurrencyRate(latestRates, currency);
  let rate = snapshotRate;
  let source = 'Snapshot';
  if (currency === quoteCurrency) {
    rate = 1;
    source = 'Fixed';
  } else if (customRate !== undefined) {
    rate = orient(parseNumberExpression(customRate));
    source = 'Custom';
  } else if (latest) {
    rate = 1 / latest;
    source = 'Latest';
  }
  if (rate !== null && !isPositive(rate)) rate = null;

  const unrealizedGain = averagePrice === null || rate === null || pricedQuantity <= 0
    ? null
    : (rate - averagePrice) * pricedQuantity;
  return {
    fromCurrency,
    toCurrency,
    quoteCurrency,
    average: orient(averagePrice),
    snapshot: orient(snapshotRate),
    comparison: orient(rate),
    source,
    changePercent: averagePrice === null || rate === null
      ? null
      : calculateRateChangePercent(averagePrice, rate),
    unrealizedGain: unrealizedGain !== null && Number.isFinite(unrealizedGain) ? unrealizedGain : null
  };
}

export function buildPurchasePriceHistory(
  asset: AssetPurchasePrice,
  quoteCurrency: string,
  snapshots: readonly ParsedSnapshot[],
  monthlyPurchases: ReadonlyMap<string, MonthlyPurchases> = new Map()
) {
  const orientation = orientExchangeRate(asset.currency, quoteCurrency, asset.averagePrice ?? 1);
  const averageByMonth = asset.averageByMonth ?? new Map<string, number | null>();
  const snapshotsByMonth = new Map(snapshots.map(snapshot => [snapshot.month, snapshot]));
  const months = [...new Set([...averageByMonth.keys(), ...monthlyPurchases.keys(), ...snapshotsByMonth.keys()])].sort();
  const firstPurchaseMonth = months.find(month => averageByMonth.has(month) || monthlyPurchases.has(month));
  const orient = (rate: number) => orientation.inverted ? 1 / rate : rate;
  let average: number | null = null;
  const points = months.filter(month => firstPurchaseMonth && month >= firstPurchaseMonth).map(month => {
    if (averageByMonth.has(month)) average = averageByMonth.get(month) ?? null;
    const snapshotRate = getSnapshotAssetRate(asset.currency, quoteCurrency, snapshotsByMonth.get(month));
    const purchases = monthlyPurchases.get(month);
    return {
      month,
      average: average === null ? null : orient(average),
      snapshotRate: snapshotRate === null ? null : orient(snapshotRate),
      purchaseRate: purchases ? orient(purchases.cost / purchases.quantity) : null,
      purchases
    };
  });
  return { ...orientation, points };
}

export function addPurchasePriceComparison(
  points: ReturnType<typeof buildPurchasePriceHistory>['points'],
  { source, comparison, average }: ReturnType<typeof comparePurchasePrice>
) {
  const last = points.at(-1);
  if (!last || average === null || comparison === null || (source !== 'Latest' && source !== 'Custom')) {
    return { points, comparisonPoint: null, segment: undefined };
  }

  // A separate category keeps the last recorded rate and its purchase markers intact.
  const comparisonPoint = { month: source, average, comparisonRate: comparison };
  const segment = last.snapshotRate === null ? undefined : [
    { x: last.month, y: last.snapshotRate },
    { x: source, y: comparison }
  ] as const;
  return { points: [...points, comparisonPoint], comparisonPoint, segment };
}
