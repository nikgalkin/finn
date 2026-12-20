import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { orientExchangeRate } from '../../../lib/finance';
import { formatFullFlowAmount, formatFullNumber, formatMonth, formatPurchasePrice } from '../../../lib/format';
import { buildPurchasePriceBreakdown } from '../../../lib/purchasePrices';
import type { AssetPurchasePrice, PurchasePriceMovement } from '../../../lib/purchasePrices';
import { FlowEntryId } from '../FlowEntryId';

type PurchasePriceBreakdownProps = {
  asset: AssetPurchasePrice;
  chartCurrency?: string;
  groupName: string;
  quoteCurrency: string;
  movements: readonly PurchasePriceMovement[];
  onNavigate: () => void;
};

type SourceTableProps = {
  rows: ReturnType<typeof buildPurchasePriceBreakdown>['purchases'];
  title: string;
  movementLabel: string;
  assetCurrency: string;
  quoteCurrency: string;
  onNavigate: () => void;
};

const reductionLabels = {
  expense: 'Expense', exchange: 'Exchange', transfer: 'Other accounts', fee: 'Transfer fee'
};

function formatRemainingShare(share: number) {
  if (share < 0.0001) return '<0.01%';
  if (share > 0.9999) return '>99.99%';
  return `${formatFullNumber(share * 100, 2)}%`;
}

function ConversionRate({ currency, conversion, quote }: {
  currency: string;
  conversion: SourceTableProps['rows'][number]['conversion'];
  quote: string;
}) {
  const payment = currency.trim().toUpperCase();
  if (payment === quote) return null;
  if (!conversion) return <small>1 USDT ≈ 1 USD</small>;
  const split = conversion.length > 1;
  return conversion.map(({ source, amount, cost }) => {
    const paid = formatFullFlowAmount(amount, payment);
    if (cost === null) return <small key={source}>No {quote} rate for {paid}</small>;
    const { fromCurrency, toCurrency, rate } = orientExchangeRate(payment, quote, cost / amount);
    return (
      <small key={source}>
        {source === 'average' ? 'Weighted average' : 'Snapshot'}{split && ` (${paid})`} · 1 {fromCurrency} ≈ {formatFullNumber(rate, 4)} {toCurrency}
      </small>
    );
  });
}

function SourceTable({ rows, title, movementLabel, assetCurrency, quoteCurrency, onNavigate }: SourceTableProps) {
  return (
    <div className="purchase-price-source-group">
      <h4>{title}</h4>
      <div className="purchase-price-table-scroll" role="region" aria-label={title} tabIndex={0}>
        <table className="purchase-price-table purchase-price-source-table" aria-label={title}>
          <thead>
            <tr>
              <th scope="col">Cash Flow month</th>
              <th scope="col">{movementLabel}</th>
              <th scope="col">Remaining units</th>
              <th scope="col">Original cost ({quoteCurrency})</th>
              <th scope="col">Remaining cost ({quoteCurrency})</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({
              entry, quantity, pricedQuantity, originalCost, originalPricedQuantity, cost, remainingShare, reductions, conversion
            }) => (
              <tr key={entry.id}>
                <td>
                  <Link to={`/flow?month=${encodeURIComponent(entry.month)}`} onClick={onNavigate}>
                    {formatMonth(entry.month)}
                  </Link>
                  <FlowEntryId id={entry.id} />
                </td>
                <td>
                  {formatFullFlowAmount(entry.amount, entry.currency)} → {formatFullFlowAmount(entry.toAmount, entry.toCurrency)}
                  <small>{entry.account === entry.toAccount ? entry.account : `${entry.account} → ${entry.toAccount}`}</small>
                  {entry.currency !== entry.toCurrency && (
                    <ConversionRate currency={entry.currency} conversion={conversion} quote={quoteCurrency} />
                  )}
                  {entry.comment && <small>{entry.comment}</small>}
                </td>
                <td>
                  {formatFullFlowAmount(quantity, assetCurrency)}
                  {remainingShare < 1 && <small>{formatRemainingShare(remainingShare)} left</small>}
                </td>
                <td>
                  {formatPurchasePrice(originalCost)}
                  {originalPricedQuantity > 0 && originalPricedQuantity < entry.toAmount && (
                    <small>For {formatFullFlowAmount(originalPricedQuantity, assetCurrency)} only</small>
                  )}
                </td>
                <td>
                  <strong>{formatPurchasePrice(cost)}</strong>
                  {pricedQuantity > 0 && pricedQuantity < quantity && (
                    <small>For {formatFullFlowAmount(pricedQuantity, assetCurrency)} only</small>
                  )}
                  {reductions.length > 0 && <small>{reductions.map(reason => reductionLabels[reason]).join(' · ')}</small>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function PurchasePriceBreakdown({ asset, chartCurrency, groupName, quoteCurrency, movements, onNavigate }: PurchasePriceBreakdownProps) {
  const { purchases, transfers } = useMemo(
    () => buildPurchasePriceBreakdown(groupName, asset, movements),
    [groupName, asset, movements]
  );
  const { currency, balance, pricedQuantity } = asset;
  const reduced = purchases.some(row => row.remainingShare < 1);

  return (
    <section id="purchase-price-breakdown" className="purchase-price-breakdown" aria-labelledby="purchase-price-breakdown-title">
      <h3 id="purchase-price-breakdown-title">{currency} purchase breakdown</h3>
      {pricedQuantity < balance && (
        <p className="purchase-price-note" role="status">
          {formatFullFlowAmount(balance - pricedQuantity, currency)} excluded from the average and P/L.
          Both the payment history and the purchase month’s snapshot lack a cost in {quoteCurrency} for these units.
          Try the currency you paid in.
          {asset.averagePrice === null && chartCurrency && ` The chart still shows ${chartCurrency}.`}
        </p>
      )}
      {reduced && (
        <p className="purchase-price-explanation">
          <strong>Remaining cost = original cost × share of units left.</strong>{' '}
          Each outflow reduces the purchases held in that account at the time by the same percentage.
          {purchases.some(row => row.reductions.includes('transfer')) && ' Choose Currency to include units held in other accounts.'}
        </p>
      )}
      {purchases.length > 0 && (
        <SourceTable
          rows={purchases} title="Original purchases" movementLabel="Exchange"
          assetCurrency={currency} quoteCurrency={quoteCurrency} onNavigate={onNavigate}
        />
      )}
      {transfers.length > 0 && (
        <>
          <SourceTable
            rows={transfers} title="Transfers carrying purchase costs" movementLabel="Transfer"
            assetCurrency={currency} quoteCurrency={quoteCurrency} onNavigate={onNavigate}
          />
          <p className="purchase-price-note">Original cost on a transfer is the cost carried over from the purchases above, after fees.</p>
        </>
      )}
    </section>
  );
}
