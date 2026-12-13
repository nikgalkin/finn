import type { FlowEntry, ParsedSnapshot } from '../types';
import { groupFlowsByMonth, sortFlowEntries, transferEndpointKey } from './cashFlow.ts';
import { getFetchedCurrencyRate } from './exchangeRates.ts';
import { calculateRateChangePercent } from './financialCalculators.ts';
import { convertHistoricalAmount, orientExchangeRate } from './finance.ts';
import { toNumber } from './number.ts';
import { parseNumberExpression } from './numberExpression.ts';

export type PurchasePriceGrouping = 'organization' | 'currency';

type PricedQuantity = { quantity: number; cost: number };
type PricedPosition = PricedQuantity & { group: string; currency: string; boughtHere: boolean };
type PurchaseCredit = PricedQuantity & { kind: 'purchase' | 'transfer'; to: string; group: string };
type Debit = { key: string; removedShare: number };

export type PurchasePriceMovement = {
  entry: FlowEntry;
  debit?: Debit;
  credit?: PurchaseCredit;
};

type PurchasePriceSource = PricedQuantity & { entry: FlowEntry };
type MonthlyPurchases = PricedQuantity & { count: number };

export type AssetPurchasePrice = {
  currency: string;
  balance: number;
  pricedQuantity: number;
  averagePrice: number | null;
  snapshotRate: number | null;
  averageByMonth?: ReadonlyMap<string, number | null>;
  positionShares?: ReadonlyMap<string, number>;
};

type PurchasePriceGroup = { name: string; assets: AssetPurchasePrice[] };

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

// The ledger always keeps accounts separate, even when the report combines them.
function indexBalances(snapshot: ParsedSnapshot, groupBy: PurchasePriceGrouping) {
  const holdings = new Map<string, { group: string; currency: string; balance: number }>();
  const names = new Map<string, string>();
  for (const organization of snapshot.data.organizations) {
    const account = accountKey(organization.name);
    if (!account) continue;
    if (!names.has(account)) names.set(account, organization.name);
    for (const balance of organization.balances) {
      const currency = currencyKey(balance.currency);
      if (!currency) continue;
      const key = assetKey(account, currency);
      const group = groupBy === 'currency' ? currency : account;
      const holding = holdings.get(key) ?? { group, currency, balance: 0 };
      holding.balance += toNumber(balance.amount);
      holdings.set(key, holding);
    }
  }
  return { holdings, names };
}

type BalanceIndex = ReturnType<typeof indexBalances>;

const receivedShare = (entry: FlowEntry) => Math.min(1, entry.toAmount / entry.amount);

function applyMovement(
  entry: FlowEntry, positions: Map<string, PricedPosition>, groupBy: PurchasePriceGrouping,
  pricingQuote: string | null, snapshot?: ParsedSnapshot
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
  let cost = 0;
  if (source) {
    quantity = Math.min(source.quantity, entry.amount);
    const removedShare = quantity / source.quantity;
    debit = { key, removedShare };
    cost = source.cost * removedShare;
    if (removedShare === 1) positions.delete(key);
    else {
      source.quantity -= quantity;
      source.cost *= 1 - removedShare;
    }
  }

  let credit: PurchaseCredit | undefined;
  if (transfer) {
    const purchase = currency !== toCurrency;
    if (purchase) {
      quantity = entry.toAmount;
      // When choosing a quote, track units even if the month's exchange rates are missing.
      cost = pricingQuote === null ? 0 : convertHistoricalAmount(entry.amount, pricingCurrency(currency), pricingQuote, snapshot);
    } else {
      // A same-currency transfer carries only the priced units that arrive after fees.
      quantity *= receivedShare(entry);
      cost *= receivedShare(entry);
    }
    if (isPositive(quantity) && (pricingQuote === null || isPositive(cost))) {
      const to = assetKey(toAccount, toCurrency);
      const group = groupBy === 'currency' ? toCurrency : toAccount;
      credit = { kind: purchase ? 'purchase' : 'transfer', quantity, cost, to, group };
      const existing = positions.get(to);
      positions.set(to, {
        group, currency: toCurrency, boughtHere: purchase || existing?.boughtHere === true,
        quantity: (existing?.quantity ?? 0) + quantity,
        cost: (existing?.cost ?? 0) + cost
      });
    }
  }
  if (debit || credit) return { entry, debit, credit };
}

// Cap each holding separately before combining costs. A surplus at one account
// must never assign a purchase price to an uncovered balance at another.
function sumPositions(positions: Map<string, PricedPosition>, balances?: BalanceIndex) {
  const totals = new Map<string, PricedQuantity & { shares: Map<string, number>; boughtHere: boolean }>();
  for (const [key, position] of positions) {
    const balance = balances ? balances.holdings.get(key)?.balance ?? 0 : position.quantity;
    if (balance <= 0) continue;
    const quantity = Math.min(position.quantity, balance);
    const share = quantity / position.quantity;
    const id = assetKey(position.group, position.currency);
    const total = totals.get(id) ?? { quantity: 0, cost: 0, shares: new Map<string, number>(), boughtHere: false };
    total.quantity += quantity;
    total.cost += quantity === position.quantity ? position.cost : (position.cost / position.quantity) * quantity;
    total.boughtHere ||= position.boughtHere;
    total.shares.set(key, share);
    totals.set(id, total);
  }
  return totals;
}

function purchaseLedger(
  snapshots: readonly ParsedSnapshot[], entries: FlowEntry[], quoteCurrency: string | null,
  groupBy: PurchasePriceGrouping
) {
  const snapshotsByMonth = new Map(snapshots.map(snapshot => [snapshot.month, snapshot]));
  const snapshotMonths = [...snapshotsByMonth.keys()].sort();
  const month = snapshotMonths.at(-1);
  const latest = month ? snapshotsByMonth.get(month) : undefined;
  const groups: PurchasePriceGroup[] = [];
  const movements: PurchasePriceMovement[] = [];
  if (!latest) return { month, groups, movements };

  const pricingQuote = quoteCurrency === null ? null : pricingCurrency(quoteCurrency);
  const latestBalances = indexBalances(latest, groupBy);
  const positions = new Map<string, PricedPosition>();
  const history = new Map<string, Map<string, number | null>>();
  const flows = groupFlowsByMonth(sortFlowEntries(entries).reverse());
  const months = [...new Set([...snapshotMonths, ...flows.keys()])].sort();
  let totals: ReturnType<typeof sumPositions> = new Map();
  for (const date of months) {
    if (date > latest.month) break;
    const snapshot = snapshotsByMonth.get(date);
    for (const entry of flows.get(date) ?? []) {
      const movement = applyMovement(entry, positions, groupBy, pricingQuote, snapshot);
      if (movement) movements.push(movement);
    }

    if (!pricingQuote && date !== latest.month) continue;
    const previousTotals = totals;
    const balances = date === latest.month ? latestBalances
      : groupBy === 'currency' && snapshot ? indexBalances(snapshot, groupBy) : undefined;
    totals = sumPositions(positions, balances);
    if (!pricingQuote) continue;
    for (const id of new Set([...previousTotals.keys(), ...totals.keys()])) {
      const total = totals.get(id);
      const averageByMonth = history.get(id) ?? new Map<string, number | null>();
      averageByMonth.set(date, total ? total.cost / total.quantity : null);
      history.set(id, averageByMonth);
    }
  }

  const groupedBalances = new Map<string, Map<string, number>>();
  for (const { group, currency, balance } of latestBalances.holdings.values()) {
    if (balance <= 0) continue;
    const holdings = groupedBalances.get(group) ?? new Map<string, number>();
    holdings.set(currency, (holdings.get(currency) ?? 0) + balance);
    groupedBalances.set(group, holdings);
  }
  for (const [group, holdings] of groupedBalances) {
    const assets: AssetPurchasePrice[] = [];
    let visible = false;
    for (const [currency, balance] of holdings) {
      const id = assetKey(group, currency);
      const total = totals.get(id);
      if (total && (groupBy !== 'organization' || total.boughtHere)) visible = true;
      assets.push({
        currency, balance,
        pricedQuantity: total?.quantity ?? 0,
        averagePrice: quoteCurrency && total ? total.cost / total.quantity : null,
        snapshotRate: quoteCurrency ? getSnapshotAssetRate(currency, quoteCurrency, latest) : null,
        averageByMonth: history.get(id),
        ...(total ? { positionShares: total.shares } : {})
      });
    }
    if (visible) groups.push({
      name: groupBy === 'organization' ? latestBalances.names.get(group)! : group,
      assets: assets.sort((left, right) => left.currency.localeCompare(right.currency))
    });
  }
  groups.sort((left, right) => left.name.localeCompare(right.name));
  return { month, groups, movements };
}

export function calculatePurchasePriceGroups(
  snapshots: readonly ParsedSnapshot[], entries: FlowEntry[], quoteCurrency: string,
  groupBy: PurchasePriceGrouping
) {
  return purchaseLedger(snapshots, entries, quoteCurrency, groupBy);
}

export function calculatePurchasePrices(snapshots: readonly ParsedSnapshot[], entries: FlowEntry[], quoteCurrency = 'USD') {
  const { month, groups: organizations, movements } = calculatePurchasePriceGroups(snapshots, entries, quoteCurrency, 'organization');
  return { month, organizations, movements };
}

export function buildPurchasePriceBreakdown(group: string, asset: AssetPurchasePrice, movements: readonly PurchasePriceMovement[]) {
  const purchases: PurchasePriceSource[] = [];
  const transfers: PurchasePriceSource[] = [];
  if (asset.pricedQuantity <= 0) return { purchases, transfers };

  // Trace all destinations together so a split purchase appears just once.
  const shares = new Map(asset.positionShares ?? [[assetKey(accountKey(group), asset.currency), 1]]);
  for (let index = movements.length - 1; index >= 0; index--) {
    const { entry, debit, credit } = movements[index];
    const received = credit ? shares.get(credit.to) ?? 0 : 0;
    if (credit && received > 0) {
      const row = { entry, quantity: credit.quantity * received, cost: credit.cost * received };
      if (credit.kind === 'purchase') purchases.push(row);
      else transfers.push(row);
    }
    if (debit) {
      const { key, removedShare } = debit;
      const retained = (shares.get(key) ?? 0) * (1 - removedShare);
      const carried = credit?.kind === 'transfer' ? received * receivedShare(entry) * removedShare : 0;
      if (retained + carried > 0) shares.set(key, retained + carried);
      else shares.delete(key);
    }
  }

  return { purchases, transfers };
}

type PurchasePayment = Pick<FlowEntry, 'month' | 'currency' | 'amount'>;
type AutomaticPriceCurrency = {
  currency: string;
  reason: 'empty' | 'single' | 'volume' | 'missing';
  skipped: number;
};

/** Discover groups and their payments without letting a missing rate in the previous quote hide them. */
export function getPurchasePriceOptions(
  snapshots: readonly ParsedSnapshot[], entries: FlowEntry[], groupBy: PurchasePriceGrouping
) {
  const { groups, movements } = purchaseLedger(snapshots, entries, null, groupBy);
  const byGroup = new Map<string, PurchasePayment[]>();
  for (const { entry, credit } of movements) {
    if (credit?.kind !== 'purchase') continue;
    const payments = byGroup.get(credit.group) ?? [];
    payments.push({ month: entry.month, currency: entry.currency, amount: entry.amount });
    byGroup.set(credit.group, payments);
  }

  return groups.map(({ name }) => {
    const group = groupBy === 'organization' ? accountKey(name) : name;
    return { name, payments: byGroup.get(group) ?? [] };
  });
}

export function automaticPriceCurrency(
  payments: readonly PurchasePayment[], snapshots: readonly ParsedSnapshot[], baseCurrency = 'USD'
): AutomaticPriceCurrency {
  const base = pricingCurrency(currencyKey(baseCurrency) || 'USD');
  const currencies = new Set(payments.map(({ currency }) => pricingCurrency(currencyKey(currency))));
  if (!currencies.size) return { currency: base, reason: 'empty', skipped: 0 };
  // A single payment currency needs no conversion, even when there is no rate for that month.
  if (currencies.size === 1) return { currency: [...currencies][0], reason: 'single', skipped: 0 };

  const byMonth = new Map(snapshots.map(snapshot => [snapshot.month, snapshot]));
  const totals = new Map<string, number>();
  let skipped = 0;
  for (const payment of payments) {
    const currency = pricingCurrency(currencyKey(payment.currency));
    const amount = convertHistoricalAmount(payment.amount, currency, base, byMonth.get(payment.month));
    if (isPositive(amount)) totals.set(currency, (totals.get(currency) ?? 0) + amount);
    else skipped++;
  }
  let currency = base;
  let largest = 0;
  for (const [candidate, total] of totals) {
    if (total > largest || (total === largest && candidate === base)) {
      currency = candidate;
      largest = total;
    }
  }
  return { currency, reason: totals.size ? 'volume' : 'missing', skipped };
}

export function getMonthlyPurchases(group: string, currency: string, movements: readonly PurchasePriceMovement[]) {
  const months = new Map<string, MonthlyPurchases>();
  const organizationKey = assetKey(accountKey(group), currency);
  for (const { entry, credit } of movements) {
    if (credit?.kind !== 'purchase' || currencyKey(entry.toCurrency) !== currency) continue;
    if (credit.group !== group && credit.to !== organizationKey) continue;
    const current = months.get(entry.month) ?? { count: 0, quantity: 0, cost: 0 };
    current.count++;
    current.quantity += credit.quantity;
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
