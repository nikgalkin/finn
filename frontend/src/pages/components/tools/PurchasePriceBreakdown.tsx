import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { formatFullFlowAmount, formatFullNumber, formatMonth } from '../../../lib/format';
import { buildPurchasePriceBreakdown } from '../../../lib/purchasePrices';
import type { AssetPurchasePrice, PurchasePriceMovement } from '../../../lib/purchasePrices';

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
              <th scope="col">Units in this balance</th>
              <th scope="col">Cost in {quoteCurrency}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ entry, quantity, cost }) => (
              <tr key={entry.id}>
                <td>
                  <Link to={`/flow?month=${encodeURIComponent(entry.month)}`} onClick={onNavigate}>
                    {formatMonth(entry.month)}
                  </Link>
                </td>
                <td>
                  {formatFullFlowAmount(entry.amount, entry.currency)} → {formatFullFlowAmount(entry.toAmount, entry.toCurrency)}
                  <small>{entry.account === entry.toAccount ? entry.account : `${entry.account} → ${entry.toAccount}`}</small>
                  {entry.comment && <small>{entry.comment}</small>}
                </td>
                <td>{formatFullFlowAmount(quantity, assetCurrency)}</td>
                <td>{formatFullNumber(cost, 2)}</td>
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

  return (
    <section id="purchase-price-breakdown" className="purchase-price-breakdown" aria-labelledby="purchase-price-breakdown-title">
      <h3 id="purchase-price-breakdown-title">{currency} purchase breakdown</h3>
      <p className="purchase-price-coverage">
        <strong>{formatFullFlowAmount(pricedQuantity, currency)} of {formatFullFlowAmount(balance, currency)} with a recorded price</strong>
        <span>{formatFullFlowAmount(balance - pricedQuantity, currency)} without a recorded price</span>
      </p>
      {asset.averagePrice === null && chartCurrency && (
        <p className="purchase-price-note" role="status">
          No purchase price is available for {currency} in {quoteCurrency}. The chart still shows {chartCurrency}.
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
          <p className="purchase-price-note">These transfers carry costs from the purchases above.</p>
        </>
      )}
    </section>
  );
}
