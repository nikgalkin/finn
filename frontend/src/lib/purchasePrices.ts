import type { FlowEntry, ParsedSnapshot } from '../types';
import { sortFlowEntries, transferEndpointKey } from './cashFlow.ts';
import { calculateRateChangePercent } from './financialCalculators.ts';
import { convertHistoricalAmount, orientExchangeRate } from './finance.ts';
import { toNumber } from './number.ts';

type PricedQuantity = { quantity: number; cost: number };
type PricedPosition = PricedQuantity & { boughtHere: boolean };
type PurchaseCredit = PricedQuantity & (
  | { to: string; kind: 'purchase' }
  | { to: string; kind: 'transfer'; sourceShare: number }
);

export type PurchasePriceMovement = {
  entry: FlowEntry;
  from: string;
  remainingShare: number;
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
};

type OrganizationPurchasePrices = { name: string; assets: AssetPurchasePrice[] };

const accountKey = (name: string) => name.trim().toLocaleLowerCase();
const currencyKey = (currency: string) => currency.trim().toUpperCase();
const isPositive = (value: number) => Number.isFinite(value) && value > 0;
const pricingCurrency = (currency: string) => currency === 'USDT' ? 'USD' : currency;

function getSnapshotAssetRate(currency: string, quoteCurrency: string, snapshot?: ParsedSnapshot) {
  if (!snapshot) return null;
  const rate = convertHistoricalAmount(1, currency, quoteCurrency, snapshot);
  return isPositive(rate) ? rate : null;
}

export function calculatePurchasePrices(snapshots: readonly ParsedSnapshot[], entries: FlowEntry[], quoteCurrency = 'USD') {
  const snapshotsByMonth = new Map(snapshots.map(snapshot => [snapshot.month, snapshot]));
  const month = [...snapshotsByMonth.keys()].sort().at(-1);
  const latest = month ? snapshotsByMonth.get(month) : undefined;
  const organizations: OrganizationPurchasePrices[] = [];
  const movements: PurchasePriceMovement[] = [];
  if (!latest) return { month, organizations, movements };

  const positions = new Map<string, PricedPosition>();
  const history = new Map<string, Map<string, number | null>>();
  const updatePosition = (key: string, month: string, position: PricedPosition) => {
    const { quantity, cost } = position;
    if (quantity > 0) positions.set(key, position);
    else positions.delete(key);

    const averageByMonth = history.get(key) ?? new Map<string, number | null>();
    averageByMonth.set(month, quantity > 0 ? cost / quantity : null);
    history.set(key, averageByMonth);
  };
  const pricingQuote = pricingCurrency(quoteCurrency);

  for (const entry of sortFlowEntries(entries).reverse()) {
    if (entry.month > latest.month || !isPositive(entry.amount)) continue;
    const transfer = entry.entryType === 'transfer';
    if (!transfer && entry.direction !== 'out') continue;

    const account = accountKey(entry.account);
    const currency = currencyKey(entry.currency);
    const from = transferEndpointKey({ account, currency });
    const toAccount = accountKey(entry.toAccount);
    const toCurrency = currencyKey(entry.toCurrency);
    const to = transferEndpointKey({ account: toAccount, currency: toCurrency });
    if (transfer && (!toAccount || !toCurrency || from === to || !isPositive(entry.toAmount))) continue;

    // Outflows reduce the quantity with a recorded price first.
    const source = positions.get(from);
    const removedQuantity = Math.min(source?.quantity ?? 0, entry.amount);
    const removedShare = source ? removedQuantity / source.quantity : 0;
    const removedCost = (source?.cost ?? 0) * removedShare;
    if (source) updatePosition(from, entry.month, {
      ...source,
      quantity: source.quantity - removedQuantity,
      cost: source.cost - removedCost
    });
    let credit: PurchaseCredit | undefined;
    if (transfer && currency !== toCurrency) {
      const cost = convertHistoricalAmount(entry.amount, pricingCurrency(currency), pricingQuote, snapshotsByMonth.get(entry.month));
      if (isPositive(cost)) credit = { to, kind: 'purchase', quantity: entry.toAmount, cost };
    } else if (transfer && source) {
      // Carry the price of transferred units after any fee deducted from the received amount.
      const receivedShare = Math.min(1, entry.toAmount / entry.amount);
      credit = {
        to, kind: 'transfer', sourceShare: removedShare * receivedShare,
        quantity: removedQuantity * receivedShare, cost: removedCost * receivedShare
      };
    }

    if (source || credit) movements.push({ entry, from, remainingShare: 1 - removedShare, credit });
    if (!credit) continue;

    const previous = positions.get(to);
    updatePosition(to, entry.month, {
      quantity: (previous?.quantity ?? 0) + credit.quantity,
      cost: (previous?.cost ?? 0) + credit.cost,
      boughtHere: credit.kind === 'purchase' || previous?.boughtHere === true
    });
  }

  const balancesByAccount = new Map<string, { name: string; balances: Map<string, number> }>();
  for (const organization of latest.data.organizations) {
    const account = accountKey(organization.name);
    if (!account) continue;
    const holding = balancesByAccount.get(account) ?? { name: organization.name, balances: new Map<string, number>() };
    for (const balance of organization.balances) {
      const currency = currencyKey(balance.currency);
      if (currency) holding.balances.set(currency, (holding.balances.get(currency) ?? 0) + toNumber(balance.amount));
    }
    balancesByAccount.set(account, holding);
  }

  for (const [account, { name, balances }] of balancesByAccount) {
    const holdings = [...balances].filter(([, balance]) => balance > 0).map(([currency, balance]) => {
      const key = transferEndpointKey({ account, currency });
      return { currency, balance, key, position: positions.get(key) };
    });
    if (!holdings.some(({ position }) => position?.boughtHere)) continue;

    const assets = holdings.map(({ currency, balance, key, position }) => ({
      currency,
      balance,
      pricedQuantity: Math.min(position?.quantity ?? 0, balance),
      averagePrice: position ? position.cost / position.quantity : null,
      snapshotRate: getSnapshotAssetRate(currency, quoteCurrency, latest),
      averageByMonth: history.get(key)
    })).sort((left, right) => left.currency.localeCompare(right.currency));
    organizations.push({ name, assets });
  }

  organizations.sort((left, right) => left.name.localeCompare(right.name));
  return { month, organizations, movements };
}

export function buildPurchasePriceBreakdown(organization: string, asset: AssetPurchasePrice, movements: readonly PurchasePriceMovement[]) {
  const purchases: PurchasePriceSource[] = [];
  const transfers: PurchasePriceSource[] = [];
  if (asset.pricedQuantity <= 0) return { purchases, transfers };

  // Replay the weighted shares backwards so transfers keep their original purchases.
  const key = transferEndpointKey({ account: accountKey(organization), currency: asset.currency });
  const shares = new Map([[key, 1]]);
  for (let index = movements.length - 1; index >= 0; index--) {
    const { entry, from, remainingShare, credit } = movements[index];
    let sourceShare = (shares.get(from) ?? 0) * remainingShare;
    const receivedShare = credit ? shares.get(credit.to) ?? 0 : 0;
    if (credit && receivedShare > 0) {
      const row = { entry, quantity: credit.quantity * receivedShare, cost: credit.cost * receivedShare };
      if (credit.kind === 'purchase') {
        purchases.push(row);
      } else {
        transfers.push(row);
        sourceShare += credit.sourceShare * receivedShare;
      }
    }
    if (sourceShare > 0) shares.set(from, sourceShare);
    else shares.delete(from);
  }

  // The latest snapshot can hold less than the journal's priced position.
  const tracedQuantity = purchases.reduce((sum, purchase) => sum + purchase.quantity, 0);
  const balanceShare = tracedQuantity > 0 ? Math.min(1, asset.pricedQuantity / tracedQuantity) : 0;
  for (const row of [...purchases, ...transfers]) {
    row.quantity *= balanceShare;
    row.cost *= balanceShare;
  }
  return { purchases, transfers };
}

export function getMonthlyPurchases(organization: string, currency: string, movements: readonly PurchasePriceMovement[]) {
  const key = transferEndpointKey({ account: accountKey(organization), currency });
  const months = new Map<string, MonthlyPurchases>();
  for (const { entry, credit } of movements) {
    if (credit?.kind !== 'purchase' || credit.to !== key) continue;
    const current = months.get(entry.month) ?? { count: 0, quantity: 0, cost: 0 };
    current.count++;
    current.quantity += credit.quantity;
    current.cost += credit.cost;
    months.set(entry.month, current);
  }
  return months;
}

export function comparePurchasePrice({ currency, averagePrice, snapshotRate, pricedQuantity }: AssetPurchasePrice, quoteCurrency: string) {
  const { fromCurrency, toCurrency, inverted } = orientExchangeRate(currency, quoteCurrency, averagePrice ?? snapshotRate ?? 1);
  const orient = (rate: number | null) => rate === null || !inverted ? rate : 1 / rate;
  const unrealizedGain = averagePrice === null || snapshotRate === null || pricedQuantity <= 0
    ? null
    : (snapshotRate - averagePrice) * pricedQuantity;
  return {
    fromCurrency,
    toCurrency,
    average: orient(averagePrice),
    snapshot: orient(snapshotRate),
    changePercent: averagePrice === null || snapshotRate === null
      ? null
      : calculateRateChangePercent(averagePrice, snapshotRate),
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
  const firstPurchaseMonth = averageByMonth.keys().next().value;
  const snapshotsByMonth = new Map(snapshots.map(snapshot => [snapshot.month, snapshot]));
  const months = [...new Set([...averageByMonth.keys(), ...snapshotsByMonth.keys()])].sort();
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
