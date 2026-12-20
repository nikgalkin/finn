import { useMemo, useRef, useState, type ReactElement } from 'react';
import { AlertTriangle, ChartCandlestick, ChevronDown, RefreshCw, X } from 'lucide-react';
import { CartesianGrid, Legend, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { useFlowEntries } from '../../../hooks/useFlowEntries';
import { useSettings } from '../../../hooks/useSettings';
import { useSnapshots } from '../../../hooks/useSnapshots';
import { fetchLatestCurrencyRates } from '../../../lib/exchangeRates';
import { formatFullFlowAmount, formatFullFlowNumber, formatMonth, formatPercent, formatPurchasePrice as formatPrice, getDeltaColor, getPercentDeltaColor } from '../../../lib/format';
import {
  addPurchasePriceComparison, automaticPriceCurrency, buildPurchasePriceHistory, calculatePurchasePriceGroups,
  comparePurchasePrice, getMonthlyPurchases, togglePurchasePriceBreakdown
} from '../../../lib/purchasePrices';
import type { AssetPurchasePrice, PurchasePriceGrouping, PurchasePriceMovement, PurchasePriceSelection } from '../../../lib/purchasePrices';
import type { ParsedSnapshot } from '../../../types';
import { AmountInput } from '../AmountInput';
import { AppSelect } from '../AppSelect';
import { SimpleGraphTooltip } from '../graphs/GraphTooltip';
import { CompactLoader, Spinner } from '../PageLoader';
import { SegmentedControl } from '../SegmentedControl';
import { PurchasePriceBreakdown } from './PurchasePriceBreakdown';
import { ToolModal } from './ToolModal';

const formatPriceQuote = (rate: number | null, from: string, to: string) => rate === null ? '—' : `1 ${from} = ${formatPrice(rate)} ${to}`;
const gainAmountFormat = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 2, maximumFractionDigits: 2, signDisplay: 'exceptZero'
});
const groupingOptions = [
  { value: 'organization', label: 'Organization' },
  { value: 'currency', label: 'Currency' }
] satisfies { value: PurchasePriceGrouping; label: string }[];
const groupLabels = { organization: 'Organization', currency: 'Asset currency' };
const groupNotes = {
  organization: 'Organizations appear when they still hold units bought there in Cash Flow.',
  currency: 'The selected currency includes all organizations, including wallets that only received transfers.'
};

const purchaseCount = (count: number) => `${count} ${count === 1 ? 'purchase' : 'purchases'}`;

function AutoPriceWarning({ auto }: { auto: ReturnType<typeof automaticPriceCurrency> }) {
  const { skipped, skippedGroups, reason, currency } = auto;
  return (
    <details className="tool-message is-warning purchase-price-rate-gaps">
      <summary>
        <AlertTriangle size={16} aria-hidden="true" />
        <strong aria-live="polite">Auto only · {purchaseCount(skipped)} skipped when choosing the price currency</strong>
        <ChevronDown size={16} aria-hidden="true" />
      </summary>
      <div>
        <span>
          {reason === 'missing' && `Auto uses your base currency (${currency}) because no purchases could be compared. `}
          Remaining units are unchanged. Selecting a currency manually bypasses this comparison.
        </span>
        {skippedGroups.map(({ month, from, to, count, missingRates }) => (
          <span key={`${month}/${from}`}>
            {formatMonth(month)} · {from} → {to} · {missingRates === null
              ? 'No snapshot'
              : `Missing ${missingRates.join(' and ')} ${missingRates.length === 1 ? 'rate' : 'rates'}`}
            {skippedGroups.length > 1 && ` · ${purchaseCount(count)}`}
          </span>
        ))}
      </div>
    </details>
  );
}

function ComparisonRateCell({ price, customRate, onChange }: {
  price: ReturnType<typeof comparePurchasePrice>;
  customRate?: number | string;
  onChange: (rate?: number | string) => void;
}) {
  const { fromCurrency, toCurrency, comparison, source, changePercent, unrealizedGain } = price;
  const invalid = source === 'Custom' && comparison === null;
  const label = `${toCurrency} per 1 ${fromCurrency}`;
  return (
    <td>
      {source === 'Fixed' ? formatPriceQuote(comparison, fromCurrency, toCurrency) : (
        <div className="purchase-price-rate">
          {source === 'Custom' ? (
            <button type="button" className="purchase-price-custom" onClick={() => onChange()}
              aria-label={`Remove custom rate for ${label}`} title="Remove custom rate">
              Custom <X size={12} />
            </button>
          ) : <span>{comparison === null ? 'No rate' : source}</span>}
          <label>
            1 {fromCurrency} =
            <AmountInput
              value={customRate ?? comparison ?? 0}
              maximumFractionDigits={8}
              ariaLabel={label}
              ariaInvalid={invalid}
              placeholder="Set rate"
              onChange={value => {
                // AmountInput commits both an empty draft and an explicit zero as 0.
                if (value === 0) onChange(typeof customRate === 'string' && !customRate.trim() ? undefined : '0');
                else onChange(value);
              }}
            />
            {toCurrency}
          </label>
        </div>
      )}
      {invalid && <small className="purchase-price-invalid" role="alert">Enter a positive rate</small>}
      {changePercent !== null && (
        <small>
          <strong style={{ color: getPercentDeltaColor(changePercent) }}>{formatPercent(changePercent)}</strong> vs average
          {unrealizedGain !== null && (
            <> · <strong style={{ color: getDeltaColor(Number(unrealizedGain.toFixed(2))) }}>
              {gainAmountFormat.format(unrealizedGain)} {price.quoteCurrency}
            </strong> P/L</>
          )}
        </small>
      )}
    </td>
  );
}

function ChartTransition({ chartKey, children }: { chartKey: string; children: ReactElement }) {
  const [layers, setLayers] = useState([{ key: chartKey, chart: children }]);
  const active = layers[layers.length - 1];

  // Only switch layers for a different series. Typing updates the current chart in place.
  if (active.chart !== children) {
    const next = { key: chartKey, chart: children };
    setLayers(active.key === chartKey ? [...layers.slice(0, -1), next] : [active, next]);
  }

  return (
    <div className="purchase-price-chart-stack">
      {layers.map(({ key, chart }) => (
        <div
          key={key}
          inert={key !== chartKey}
          onAnimationEnd={event => {
            if (event.target === event.currentTarget && key !== chartKey) {
              setLayers(current => current.filter(layer => layer.key !== key));
            }
          }}
        >
          {chart}
        </div>
      ))}
    </div>
  );
}

function PurchasePriceChart({ asset, price, groupName, snapshots, movements }: {
  asset: AssetPurchasePrice;
  price: ReturnType<typeof comparePurchasePrice>;
  groupName: string;
  snapshots: readonly ParsedSnapshot[];
  movements: readonly PurchasePriceMovement[];
}) {
  const { quoteCurrency } = price;
  const { points: history, fromCurrency, toCurrency } = useMemo(
    () => buildPurchasePriceHistory(asset, quoteCurrency, snapshots, getMonthlyPurchases(groupName, asset.currency, movements)),
    [asset, groupName, quoteCurrency, snapshots, movements]
  );
  const { points, comparisonPoint, segment } = addPurchasePriceComparison(history, price);
  const hasSnapshotRates = history.some(point => point.snapshotRate !== null);
  const hasPurchases = history.some(point => point.purchases);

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
            if (item.dataKey === 'comparisonRate') return formatFullFlowNumber(Number(value));
            const purchases = item.dataKey === 'purchaseRate' ? item.payload?.purchases : undefined;
            const price = formatPrice(Number(value));
            if (!purchases) return price;
            const label = purchaseCount(purchases.count);
            return [
              <>{price}<br /><small>Cost {formatPrice(purchases.cost)} {quoteCurrency}</small></>,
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
          {segment && <ReferenceLine segment={segment} stroke="var(--brand-accent)" strokeDasharray="4 4" strokeWidth={2} />}
          {comparisonPoint && (
            <Line
              dataKey="comparisonRate" name={`${comparisonPoint.month} rate`} stroke="var(--brand-accent)"
              strokeWidth={0} legendType="circle" dot={{ r: 5, fill: 'var(--brand-accent)' }} isAnimationActive={false}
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
  const { settings, loading: settingsLoading } = useSettings();
  const [groupBy, setGroupBy] = useState<PurchasePriceGrouping>('organization');
  const [groupNames, setGroupNames] = useState({ organization: '', currency: '' });
  const [priceChoice, setPriceChoice] = useState('auto');
  const [customRates, setCustomRates] = useState<Record<string, number | string>>({});
  const [latestRates, setLatestRates] = useState<Record<string, number>>();
  const [rateStatus, setRateStatus] = useState<'idle' | 'loading' | 'failed'>('idle');
  const rateRequest = useRef(0);
  const [selection, setSelection] = useState<PurchasePriceSelection>({});
  const availableCurrencies = useMemo(() => {
    const currencies = [
      'USD', settings.baseCurrency, settings.secondaryCurrency, ...settings.currencies,
      ...snapshots.flatMap(snapshot => Object.keys(snapshot.data.sourceRates ?? snapshot.data.rates)),
      ...entries.filter(entry => entry.entryType === 'transfer').map(entry => entry.currency)
    ];
    const codes = currencies.map(currency => (currency ?? '').trim().toUpperCase()).filter(Boolean);
    return [...new Set(codes)].map(value => ({ value }));
  }, [settings.baseCurrency, settings.secondaryCurrency, settings.currencies, snapshots, entries]);
  const baseCurrency = settings.baseCurrency || 'USD';
  const baseReport = useMemo(
    () => calculatePurchasePriceGroups(snapshots, entries, baseCurrency, groupBy),
    [snapshots, entries, baseCurrency, groupBy]
  );
  const options = baseReport.groups;
  const selected = options.find(item => item.name === groupNames[groupBy]) ?? options[0];
  const auto = useMemo(
    () => automaticPriceCurrency(selected?.payments ?? [], snapshots, baseCurrency),
    [selected, snapshots, baseCurrency]
  );
  const quoteCurrency = priceChoice === 'auto' ? auto.currency : priceChoice;
  const { month, groups, movements } = useMemo(
    () => quoteCurrency === baseCurrency ? baseReport : calculatePurchasePriceGroups(snapshots, entries, quoteCurrency, groupBy),
    [baseReport, baseCurrency, snapshots, entries, quoteCurrency, groupBy]
  );
  const group = groups.find(item => item.name === selected?.name);
  const groupLabel = groupLabels[groupBy];
  const rows = group?.assets.map(asset => ({
    asset,
    price: comparePurchasePrice(asset, quoteCurrency, { latestRates, customRate: customRates[asset.currency] })
  })) ?? [];
  const breakdownAsset = group?.assets.find(asset => asset.currency === selection.breakdownCurrency);
  const chartRow = rows.find(({ asset }) => asset.currency === selection.chartCurrency && asset.averagePrice !== null)
    ?? rows.find(({ asset }) => asset.averagePrice !== null);
  const loading = snapshotsLoading || flowsLoading || settingsLoading;
  const error = flowsError;
  const canCompare = rows.some(({ price }) => price.source !== 'Fixed');
  const fetchingRates = rateStatus === 'loading';
  const missingRates = latestRates ? rows.filter(({ price }) => price.source === 'Snapshot').map(({ asset }) => asset.currency) : [];

  const setCustomRate = (asset: AssetPurchasePrice, rate?: number | string) => {
    const { currency } = asset;
    if (asset.averagePrice !== null && (selection.breakdownCurrency ?? chartRow?.asset.currency) !== currency) {
      setSelection({ chartCurrency: currency });
    }
    setCustomRates(current => {
      const next = { ...current };
      if (rate === undefined) delete next[currency];
      else next[currency] = rate;
      return next;
    });
  };

  const resetRates = () => {
    rateRequest.current++;
    setRateStatus('idle');
    setLatestRates(undefined);
    setCustomRates({});
  };

  const resetView = () => {
    setSelection({});
    resetRates();
  };

  const fetchRates = async () => {
    const request = ++rateRequest.current;
    setRateStatus('loading');
    try {
      const rates = await fetchLatestCurrencyRates(quoteCurrency);
      if (request !== rateRequest.current) return;
      setLatestRates(rates);
      setRateStatus('idle');
    } catch {
      if (request === rateRequest.current) setRateStatus('failed');
    }
  };

  return (
    <ToolModal
      title="Average Purchase Price"
      subtitle="Purchases and remaining units from Cash Flow"
      icon={ChartCandlestick}
      accent="var(--accent)"
      onClose={onClose}
      actions={month && !loading && !error && (
        <div role="group" aria-label="Group purchase prices by">
          <SegmentedControl
            compact
            value={groupBy}
            options={groupingOptions}
            onChange={mode => {
              if (mode === groupBy) return;
              resetView();
              setGroupBy(mode);
            }}
          />
        </div>
      )}
    >
      {loading && <CompactLoader label="Loading Cash Flow and rates" />}
      {!loading && error && (
        <div className="tool-message is-error" role="alert">
          <AlertTriangle size={16} />
          <div><strong>Could not load purchase prices</strong><span>{error.message}</span></div>
        </div>
      )}
      {!loading && !error && !month && (
        <div className="tool-empty">
          <ChartCandlestick size={28} />
          <strong>No Cash Flow entries yet</strong>
          <span>Record an exchange in Cash Flow to see your purchase price.</span>
        </div>
      )}
      {!loading && !error && month && (
        <div className="purchase-price-toolbar">
          {selected && (
            <div className="purchase-price-field purchase-price-group">
              <label htmlFor="purchase-price-group">{groupLabel}</label>
              <AppSelect
                key={groupBy}
                id="purchase-price-group"
                ariaLabel={groupLabel}
                value={selected.name}
                onChange={name => {
                  if (name !== selected.name) resetView();
                  setGroupNames(current => ({ ...current, [groupBy]: name }));
                }}
                options={options.map(item => ({ value: item.name }))}
                placeholder={groupLabel}
                searchable
                searchPlaceholder={`Search by ${groupLabel.toLowerCase()}…`}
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
              value={priceChoice}
              onChange={currency => {
                if ((currency === 'auto' ? auto.currency : currency) !== quoteCurrency) resetRates();
                setPriceChoice(currency);
              }}
              options={[
                { value: 'auto', label: `Auto (${auto.currency})`, description: 'Total spent · All time', primary: true },
                ...availableCurrencies
              ]}
              placeholder="Currency"
              searchable
              searchPlaceholder="Find a currency…"
              dropdownAlign="left"
              dropdownWidth={180}
            />
          </div>
          <span>Cash Flow through {formatMonth(month)}</span>
          {canCompare && (
            <div className="purchase-price-field purchase-price-rate-source" role="group" aria-labelledby="purchase-price-rate-source">
              <strong id="purchase-price-rate-source">
                Rate source{snapshots[0] && !latestRates && !fetchingRates && ` · ${formatMonth(snapshots[0].month)}`}
              </strong>
              <SegmentedControl
                compact
                value={fetchingRates || latestRates ? 'latest' : 'snapshot'}
                onChange={source => {
                  if (source === 'snapshot') resetRates();
                  else void fetchRates();
                }}
                options={[
                  { value: 'snapshot', label: snapshots.length ? 'Snapshot' : 'Manual' },
                  {
                    value: 'latest', label: 'Latest', disabled: fetchingRates,
                    icon: fetchingRates ? <Spinner label="Fetching latest rates" size={14} /> : <RefreshCw size={14} />
                  }
                ]}
              />
            </div>
          )}
        </div>
      )}
      {!loading && !error && snapshotsError && (
        <div className="tool-message is-warning" role="status">
          <AlertTriangle size={16} /> Could not load snapshot rates. Purchases in the selected price currency are still available.
        </div>
      )}
      {!loading && !error && priceChoice === 'auto' && auto.skipped > 0 && (
        <AutoPriceWarning auto={auto} />
      )}
      {!loading && !error && month && !group && (
        <div className="tool-empty">
          <ChartCandlestick size={28} />
          <strong>No remaining purchases in Cash Flow</strong>
          <span>{groupBy === 'organization'
            ? 'Choose Currency to include wallets that only received transfers, or record an exchange in Cash Flow.'
            : 'Record an exchange in Cash Flow. Fully spent or sold purchases are excluded.'}</span>
        </div>
      )}
      {!loading && !error && group && (
        <>
          {rateStatus === 'failed' && (
            <div className="tool-message is-warning" role="alert">
              <AlertTriangle size={16} /> Could not fetch latest rates. Your rates are unchanged. Try again or enter a rate below.
            </div>
          )}
          {rateStatus === 'idle' && missingRates.length > 0 && (
            <div className="tool-message is-warning" role="status">
              <AlertTriangle size={16} /> No latest rate for {missingRates.join(', ')}. You can enter a rate below.
            </div>
          )}
          <div className="purchase-price-table-scroll" role="region" aria-label="Purchase prices by asset" tabIndex={0}>
            <table className="purchase-price-table" aria-label={`Purchase prices for ${group.name}`}>
              <thead>
                <tr>
                  <th scope="col">Asset</th>
                  <th scope="col">Average price</th>
                  <th scope="col">Comparison rate</th>
                  <th scope="col">Remaining units</th>
                  <th scope="col">Remaining cost ({quoteCurrency})</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(({ asset, price }) => {
                  const { currency, balance, pricedQuantity } = asset;
                  const expanded = breakdownAsset?.currency === currency;
                  return (
                    <tr key={currency}>
                      <th scope="row">
                        <button
                          type="button" className="purchase-price-asset" aria-label={`${currency} purchase breakdown`}
                          aria-expanded={expanded} aria-controls={expanded ? 'purchase-price-breakdown' : undefined}
                          onClick={() => setSelection(current => togglePurchasePriceBreakdown(current, asset))}
                        >
                          {currency}<ChevronDown size={13} aria-hidden="true" />
                        </button>
                      </th>
                      <td>{formatPriceQuote(price.average, price.fromCurrency, price.toCurrency)}</td>
                      <ComparisonRateCell
                        price={price}
                        customRate={customRates[currency]}
                        onChange={rate => setCustomRate(asset, rate)}
                      />
                      <td>{formatFullFlowAmount(balance, currency)}</td>
                      <td>
                        <strong>{formatPrice(asset.averagePrice === null ? null : asset.averagePrice * pricedQuantity)}</strong>
                        {pricedQuantity < balance && (
                          <small>{pricedQuantity ? `For ${formatFullFlowAmount(pricedQuantity, currency)} only` : 'Missing conversion rate'}</small>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {breakdownAsset && (
            <PurchasePriceBreakdown
              asset={breakdownAsset} groupName={group.name} quoteCurrency={quoteCurrency}
              chartCurrency={chartRow?.asset.currency} movements={movements} onNavigate={onClose}
            />
          )}
          {chartRow && (
            <ChartTransition chartKey={JSON.stringify([groupBy, group.name, chartRow.asset.currency, quoteCurrency, chartRow.price.source])}>
              <PurchasePriceChart
                asset={chartRow.asset} price={chartRow.price} groupName={group.name}
                snapshots={snapshots} movements={movements}
              />
            </ChartTransition>
          )}
          <details className="purchase-price-note">
            <summary>How prices are calculated</summary>
            <p>
              Cash Flow tracks purchases less expenses, sales and transfer fees. Transfers carry their cost to the receiving
              account. Snapshot balances never change these quantities. {groupNotes[groupBy]}
            </p>
            <p>
              Payments in {quoteCurrency} use the amount spent, with 1 USDT ≈ 1 USD. For other currencies, Finn carries
              over the weighted average cost of the units spent from that account. Only the uncovered part uses
              the purchase month’s snapshot rate.
            </p>
            <p>
              The average is the remaining cost divided by the units with a known cost. Units without a cost
              are excluded from the average and P/L.
            </p>
            <p>
              The percentage and unrealized P/L compare the asset price in {quoteCurrency} with its average.
              Latest keeps custom rates. Select {snapshots.length ? 'Snapshot' : 'Manual'} to clear overrides.
            </p>
          </details>
        </>
      )}
    </ToolModal>
  );
}
