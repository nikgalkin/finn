import { useId, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { ChevronDown } from 'lucide-react';
import { calculateCurrencyTotals, convertAmount } from '../../lib/finance';
import { formatDashboardBalance, formatDashboardCurrencyDelta, formatPercent, getDeltaColor } from '../../lib/format';
import type { ParsedSnapshot } from '../../types';

const VISIBLE_CURRENCIES = 2;

type DashboardCurrencyBreakdownProps = {
  snapshot: ParsedSnapshot;
  previous?: ParsedSnapshot;
  baseCurrency: string;
  totalBase: number;
};

export function DashboardCurrencyBreakdown({ snapshot, previous, baseCurrency, totalBase }: DashboardCurrencyBreakdownProps) {
  const listId = useId();
  const [expanded, setExpanded] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (expanded) return;
    const content = contentRef.current;
    const cell = content?.closest('td');
    const row = cell?.closest('tr');
    if (!content || !cell || !row) return;

    // Measure the collapsed content only so opening the list keeps the same center.
    const updateCenter = () => {
      const bounds = content.getBoundingClientRect();
      if (bounds.height === 0) {
        row.style.removeProperty('--dashboard-breakdown-center');
        return;
      }
      const center = bounds.top - cell.getBoundingClientRect().top + bounds.height / 2;
      row.style.setProperty('--dashboard-breakdown-center', `${center}px`);
    };
    updateCenter();
    const observer = new ResizeObserver(updateCenter);
    observer.observe(content);
    return () => observer.disconnect();
  }, [expanded]);

  const rows = useMemo(() => {
    const totals = calculateCurrencyTotals(snapshot);
    const previousTotals = previous ? calculateCurrencyTotals(previous) : {};
    const currencies = new Set([...Object.keys(totals), ...Object.keys(previousTotals)]);

    return Array.from(currencies, currency => {
      const amount = totals[currency] || 0;
      const previousAmount = previousTotals[currency] || 0;
      const delta = previous ? amount - previousAmount : 0;
      return {
        currency,
        amount,
        previousAmount,
        delta,
        deltaLabel: formatDashboardCurrencyDelta(delta, currency),
        amountInBase: convertAmount(amount, currency, baseCurrency, snapshot.data.rates)
      };
    })
      .filter(row => row.amount !== 0 || row.deltaLabel !== null)
      .sort((a, b) => Number(a.amount === 0) - Number(b.amount === 0)
        || b.amountInBase - a.amountInBase || a.currency.localeCompare(b.currency));
  }, [snapshot, previous, baseCurrency]);
  const remaining = rows.length - VISIBLE_CURRENCIES;
  const canExpand = remaining > 0;
  const visibleRows = expanded ? rows : rows.slice(0, VISIBLE_CURRENCIES);
  const toggleExpanded = () => setExpanded(open => !open);

  const handleCellClick = ({ currentTarget }: MouseEvent<HTMLTableCellElement>) => {
    const selection = currentTarget.ownerDocument.getSelection();
    if (selection && !selection.isCollapsed && selection.containsNode(currentTarget, true)) return;
    toggleExpanded();
  };

  const renderRow = ({ currency, amount, amountInBase, previousAmount, delta, deltaLabel }: (typeof rows)[number]) => {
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
    <td
      className={`dashboard-currency-breakdown-cell${canExpand ? ' is-expandable' : ''}`}
      onClick={canExpand ? handleCellClick : undefined}
    >
      <div ref={contentRef}>
        <div id={listId} className="dashboard-currency-breakdown">{visibleRows.map(renderRow)}</div>
        {canExpand && (
          <button
            type="button"
            className="scroll-for-more is-horizontal is-compact dashboard-currency-breakdown-toggle"
            aria-expanded={expanded}
            aria-controls={listId}
            aria-label={expanded
              ? `Show fewer currencies for ${snapshot.month}`
              : `Show ${remaining} more ${remaining === 1 ? 'currency' : 'currencies'} for ${snapshot.month}`}
            onClick={event => {
              event.stopPropagation();
              toggleExpanded();
            }}
          >
            {expanded ? <span>Show less</span> : <span><strong>+{remaining}</strong> more</span>}
            <ChevronDown className={expanded ? 'is-up' : undefined} size={12} aria-hidden="true" />
          </button>
        )}
      </div>
    </td>
  );
}
