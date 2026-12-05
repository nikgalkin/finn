import { useMemo, useState } from 'react';
import { AlertTriangle, ChevronDown, Coins } from 'lucide-react';
import { CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { useFlowEntries } from '../../../hooks/useFlowEntries';
import { useSettings } from '../../../hooks/useSettings';
import { useSnapshots } from '../../../hooks/useSnapshots';
import { formatFullFlowAmount, formatFullFlowNumber, formatFullNumber, formatMonth, formatPercent, getDeltaColor, getPercentDeltaColor } from '../../../lib/format';
import { buildPurchasePriceHistory, calculatePurchasePrices, comparePurchasePrice, getMonthlyPurchases } from '../../../lib/purchasePrices';
import type { AssetPurchasePrice, PurchasePriceMovement } from '../../../lib/purchasePrices';
import type { ParsedSnapshot } from '../../../types';
import { AppSelect } from '../AppSelect';
import { SimpleGraphTooltip } from '../graphs/GraphTooltip';
import { CompactLoader } from '../PageLoader';
import { PurchasePriceBreakdown } from './PurchasePriceBreakdown';
import { ToolModal } from './ToolModal';

const formatPrice = (rate: number) => formatFullNumber(rate, rate < 1 ? 8 : 2);
const formatPriceQuote = (rate: number | null, from: string, to: string) => rate === null ? '—' : `1 ${from} = ${formatPrice(rate)} ${to}`;
const gainAmountFormat = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 2, maximumFractionDigits: 2, signDisplay: 'exceptZero'
});

function PurchasePriceChart({ asset, organization, quoteCurrency, snapshots, movements }: {
  asset: AssetPurchasePrice;
  organization: string;
  quoteCurrency: string;
  snapshots: readonly ParsedSnapshot[];
  movements: readonly PurchasePriceMovement[];
}) {
  const { points, fromCurrency, toCurrency } = useMemo(
    () => buildPurchasePriceHistory(asset, quoteCurrency, snapshots, getMonthlyPurchases(organization, asset.currency, movements)),
    [asset, organization, quoteCurrency, snapshots, movements]
  );
  const hasSnapshotRates = points.some(point => point.snapshotRate !== null);
  const hasPurchases = points.some(point => point.purchases);

  return (
    <section className="purchase-price-chart" aria-label={`${asset.currency} price history`}>
      <div className="purchase-price-chart-heading">
        <strong>{asset.currency} price history</strong>
        <span>{toCurrency} per {fromCurrency}</span>
      </div>
      <ResponsiveContainer width="100%" height={188}>
        <LineChart data={points} margin={{ top: 8, left: 0, right: 14, bottom: 0 }}>
          <CartesianGrid vertical={false} stroke="var(--glass-border)" />
          <XAxis dataKey="month" minTickGap={24} axisLine={false} tickLine={false} tick={{ fill: 'var(--text-secondary)', fontSize: 11 }} />
          <YAxis width={76} domain={['auto', 'auto']} tickCount={4} tickFormatter={formatPrice} axisLine={false} tickLine={false} tick={{ fill: 'var(--text-secondary)', fontSize: 11 }} />
          <Tooltip content={<SimpleGraphTooltip formatter={(value, _name, item) => {
            const purchases = item.dataKey === 'purchaseRate' ? item.payload?.purchases : undefined;
            const price = formatPrice(Number(value));
            if (!purchases) return price;
            const label = purchases.count === 1 ? '1 purchase' : `${purchases.count} purchases`;
            return [
              <>{price}<br /><small>Spent {formatPrice(purchases.cost)} {quoteCurrency}</small></>,
              `${label} · ${formatFullFlowAmount(purchases.quantity, asset.currency)}`
            ];
          }} />} />
          <Legend iconType="plainline" wrapperStyle={{ fontSize: 12 }} />
          <Line
            type="stepAfter" dataKey="average" name="Average purchase price" stroke="var(--accent)"
            strokeWidth={2} dot={{ r: 2 }} isAnimationActive={false}
          />
          {hasSnapshotRates && (
            <Line
              dataKey="snapshotRate" name="Snapshot rate" stroke="var(--text-secondary)"
              strokeWidth={1.5} strokeDasharray="4 4" dot={{ r: 2 }} isAnimationActive={false}
            />
          )}
          {hasPurchases && (
            <Line
              dataKey="purchaseRate" name="Purchases" stroke="var(--warning)" strokeWidth={0} legendType="circle"
              dot={{ r: 4, fill: 'var(--warning)' }} isAnimationActive={false}
            />
          )}
        </LineChart>
      </ResponsiveContainer>
    </section>
  );
}

export function PurchasePricesModal({ onClose }: { onClose: () => void }) {
  const { snapshots, loading: snapshotsLoading, error: snapshotsError } = useSnapshots({ sort: 'desc', baseCurrency: 'USD' });
  const { entries, loading: flowsLoading, error: flowsError } = useFlowEntries(true);
  const { settings } = useSettings();
  const [organizationName, setOrganizationName] = useState('');
  const [quoteCurrency, setQuoteCurrency] = useState('USD');
  const [selection, setSelection] = useState<{ organization: string; currency: string; expanded: boolean } | null>(null);
  const availableCurrencies = useMemo(() => {
    const currencies = [
      'USD', settings.baseCurrency, settings.secondaryCurrency, ...settings.currencies,
      ...snapshots.flatMap(snapshot => Object.keys(snapshot.data.sourceRates ?? snapshot.data.rates)),
      ...entries.filter(entry => entry.entryType === 'transfer').map(entry => entry.currency)
    ];
    const codes = currencies.map(currency => (currency ?? '').trim().toUpperCase()).filter(Boolean);
    return [...new Set(codes)].map(value => ({ value }));
  }, [settings.baseCurrency, settings.secondaryCurrency, settings.currencies, snapshots, entries]);
  const { month, organizations, movements } = useMemo(
    () => calculatePurchasePrices(snapshots, entries, quoteCurrency),
    [snapshots, entries, quoteCurrency]
  );
  const organization = organizations.find(item => item.name === organizationName) ?? organizations[0];
  const selectedAsset = selection?.organization === organization?.name
    ? organization?.assets.find(asset => asset.currency === selection?.currency)
    : undefined;
  const breakdownAsset = selection?.expanded ? selectedAsset : undefined;
  const chartAsset = selectedAsset ?? organization?.assets.find(asset => asset.averagePrice !== null);
  const loading = snapshotsLoading || flowsLoading;
  const error = snapshotsError ?? flowsError;

  return (
    <ToolModal
      title="Average Purchase Price"
      subtitle="Current balances and prices from recorded currency exchanges"
      icon={Coins}
      accent="var(--accent)"
      onClose={onClose}
    >
      {loading && <CompactLoader label="Loading balances and Cash Flow" />}
      {!loading && error && (
        <div className="tool-message is-error" role="alert">
          <AlertTriangle size={16} />
          <div><strong>Could not load purchase prices</strong><span>{error.message}</span></div>
        </div>
      )}
      {!loading && !error && !month && (
        <div className="tool-empty">
          <Coins size={28} />
          <strong>No snapshots yet</strong>
          <span>Save a snapshot with a balance to see its recorded purchase price here.</span>
        </div>
      )}
      {!loading && !error && month && (
        <div className="purchase-price-toolbar">
          {organization && (
            <div className="purchase-price-field purchase-price-organization">
              <label htmlFor="purchase-price-organization">Organization</label>
              <AppSelect
                id="purchase-price-organization"
                ariaLabel="Organization"
                value={organization.name}
                onChange={setOrganizationName}
                options={organizations.map(item => ({ value: item.name }))}
                placeholder="Choose an organization"
                searchable
                searchPlaceholder="Find an organization…"
                dropdownAlign="left"
                dropdownMatchTriggerWidth
              />
            </div>
          )}
          <div className="purchase-price-field purchase-price-currency">
            <label htmlFor="purchase-price-currency">Price currency</label>
            <AppSelect
              id="purchase-price-currency"
              ariaLabel="Price currency"
              value={quoteCurrency}
              onChange={setQuoteCurrency}
              options={availableCurrencies}
              placeholder="Currency"
              searchable
              searchPlaceholder="Find a currency…"
              dropdownAlign="left"
              dropdownWidth={180}
            />
          </div>
          <span>Snapshot · {formatMonth(month)}</span>
        </div>
      )}
      {!loading && !error && month && !organization && (
        <div className="tool-empty">
          <Coins size={28} />
          <strong>No current balances priced in {quoteCurrency}</strong>
          <span>Organizations appear when a current holding has a purchase through a currency exchange with a price in {quoteCurrency}.</span>
        </div>
      )}
      {!loading && !error && organization && (
        <>
          <div className="purchase-price-table-scroll" role="region" aria-label="Purchase prices by asset" tabIndex={0}>
            <table className="purchase-price-table" aria-label={`Purchase prices for ${organization.name}`}>
              <thead>
                <tr>
                  <th scope="col">Asset</th>
                  <th scope="col">Average price</th>
                  <th scope="col">Snapshot rate</th>
                  <th scope="col">Current balance</th>
                  <th scope="col">Balance with a price</th>
                </tr>
              </thead>
              <tbody>
                {organization.assets.map(asset => {
                  const { currency, balance, pricedQuantity } = asset;
                  const { fromCurrency, toCurrency, average, snapshot, changePercent, unrealizedGain } = comparePurchasePrice(asset, quoteCurrency);
                  const expanded = breakdownAsset?.currency === currency;
                  return (
                    <tr key={currency}>
                      <th scope="row">
                        <button
                          type="button" className="purchase-price-asset" aria-label={`${currency} purchase breakdown`}
                          aria-expanded={expanded} aria-controls={expanded ? 'purchase-price-breakdown' : undefined}
                          onClick={() => setSelection({ organization: organization.name, currency, expanded: !expanded })}
                        >
                          {currency}<ChevronDown size={13} aria-hidden="true" />
                        </button>
                      </th>
                      <td>{formatPriceQuote(average, fromCurrency, toCurrency)}</td>
                      <td>
                        {formatPriceQuote(snapshot, fromCurrency, toCurrency)}
                        {changePercent !== null && (
                          <small>
                            <strong style={{ color: getPercentDeltaColor(changePercent) }}>{formatPercent(changePercent)}</strong> vs average
                            {unrealizedGain !== null && (
                              <> · <strong style={{ color: getDeltaColor(Number(unrealizedGain.toFixed(2))) }}>
                                {gainAmountFormat.format(unrealizedGain)} {quoteCurrency}
                              </strong> P/L</>
                            )}
                          </small>
                        )}
                      </td>
                      <td>{formatFullFlowNumber(balance)}</td>
                      <td>
                        <strong>{formatFullNumber(pricedQuantity / balance * 100, 1)}%</strong>
                        <small>{formatFullFlowNumber(pricedQuantity)} {currency}</small>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {breakdownAsset && (
            <PurchasePriceBreakdown
              asset={breakdownAsset} organization={organization.name} quoteCurrency={quoteCurrency}
              movements={movements} onNavigate={onClose}
            />
          )}
          {chartAsset && chartAsset.averagePrice !== null && (
            <PurchasePriceChart
              asset={chartAsset} organization={organization.name} quoteCurrency={quoteCurrency}
              snapshots={snapshots} movements={movements}
            />
          )}
          <p className="purchase-price-note">
            An organization appears when a current holding was bought through a currency exchange into that organization.
            Prices are weighted by quantity and use Cash Flow through the snapshot month.
            Coverage includes purchases with a rate in the selected currency, using snapshots from the purchase months and 1 USDT ≈ 1 USD.
            Outflows use units with a recorded price first. Transfers in the same currency carry over their purchase price.
            The percentage compares the asset price in the selected currency, even when the quote is displayed in reverse.
            Unrealized P/L only covers units with a recorded price.
          </p>
        </>
      )}
    </ToolModal>
  );
}
