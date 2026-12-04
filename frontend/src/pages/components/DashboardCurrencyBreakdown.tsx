import { calculateCurrencyTotals, convertAmount } from '../../lib/finance';
import { formatDashboardBalance, formatDashboardCurrencyDelta, formatPercent, getDeltaColor } from '../../lib/format';
import type { ParsedSnapshot } from '../../types';

type DashboardCurrencyBreakdownProps = {
  snapshot: ParsedSnapshot;
  previous?: ParsedSnapshot;
  baseCurrency: string;
  totalBase: number;
};

export function DashboardCurrencyBreakdown({ snapshot, previous, baseCurrency, totalBase }: DashboardCurrencyBreakdownProps) {
  const totals = calculateCurrencyTotals(snapshot);
  const previousTotals = previous ? calculateCurrencyTotals(previous) : {};
  const currencies = new Set([...Object.keys(totals), ...Object.keys(previousTotals)]);
  const rows = Array.from(currencies, currency => {
    const amount = totals[currency] || 0;
    const previousAmount = previousTotals[currency] || 0;
    const delta = previous ? amount - previousAmount : 0;
    return {
      currency,
      amount,
      previousAmount,
      delta,
      deltaLabel: formatDashboardCurrencyDelta(delta, currency)
    };
  }).sort((a, b) => a.currency.localeCompare(b.currency));
  const changedRows = rows.filter(row => row.deltaLabel !== null);
  const unchangedRows = rows.filter(row => row.deltaLabel === null && row.amount !== 0);

  const renderRow = ({ currency, amount, previousAmount, delta, deltaLabel }: (typeof rows)[number]) => {
    const amountInBase = convertAmount(amount, currency, baseCurrency, snapshot.data.rates);
    const percentOfTotal = totalBase > 0 ? (amountInBase / totalBase) * 100 : 0;
    const deltaPercent = previousAmount > 0 ? (delta / previousAmount) * 100 : 0;

    return (
      <div key={currency} className="dashboard-currency-breakdown-row">
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
          <span style={{ fontSize: '0.85em', color: 'var(--text-secondary)', fontWeight: 600, letterSpacing: '0.05em' }}>{currency}</span>
          <span style={{ fontSize: '0.75em', color: 'rgba(255,255,255,0.4)', background: 'rgba(255,255,255,0.03)', padding: '1px 4px', borderRadius: '4px' }}>{percentOfTotal.toFixed(1)}%</span>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end' }}>
          <span style={{ fontSize: '0.95em', fontWeight: 500, color: amount === 0 ? 'var(--text-secondary)' : 'inherit' }}>{formatDashboardBalance(amount)}</span>
          {deltaLabel !== null && (
            <span style={{ fontSize: '0.75em', color: getDeltaColor(delta), fontWeight: 500, marginTop: '1px' }}>
              {deltaLabel}{previousAmount > 0 && ` (${formatPercent(deltaPercent, 1)})`}
            </span>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="dashboard-currency-breakdown">
      {changedRows.map(renderRow)}
      {unchangedRows.length > 0 && (
        <details style={{ cursor: 'pointer', marginTop: changedRows.length > 0 ? '8px' : '0' }}>
          <summary style={{ fontSize: '0.85em', color: '#6366f1', fontWeight: 500, userSelect: 'none', listStyle: 'none' }}>
            {changedRows.length > 0 ? 'View unchanged' : 'View Breakdown'}
          </summary>
          <div className="dashboard-currency-breakdown" style={{ marginTop: '12px' }}>{unchangedRows.map(renderRow)}</div>
        </details>
      )}
    </div>
  );
}
