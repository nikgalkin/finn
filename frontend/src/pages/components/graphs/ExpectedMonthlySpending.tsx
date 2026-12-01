import { useId, useState } from 'react';
import { convertHistoricalAmount } from '../../../lib/finance';
import { formatCompact, formatFullNumber } from '../../../lib/format';
import type { ParsedSnapshot } from '../../../types';
import { AmountInput } from '../AmountInput';
import { AppSelect } from '../AppSelect';
import { QuickHoverTooltip } from '../QuickHoverTooltip';

type Spending = { amount: number; currency: string };
const STORAGE_KEY = 'finn:expected-monthly-spending';

function formatSpendingDuration(wholeMonths: number) {
  const years = Math.floor(wholeMonths / 12);
  const remainingMonths = wholeMonths % 12;
  const monthsLabel = `${remainingMonths} ${remainingMonths === 1 ? 'month' : 'months'}`;
  if (years === 0) return monthsLabel;

  const yearsLabel = `${formatFullNumber(years, 0)} ${years === 1 ? 'year' : 'years'}`;
  return remainingMonths === 0 ? yearsLabel : `${yearsLabel} ${monthsLabel}`;
}

function readSpending(): Spending | null {
  try {
    const stored = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? 'null') as Partial<Spending> | null;
    if (typeof stored?.amount === 'number' && Number.isFinite(stored.amount) && stored.amount >= 0
      && typeof stored.currency === 'string' && stored.currency.trim()) {
      return { amount: stored.amount, currency: stored.currency.trim() };
    }
  } catch {
    // The field also works when browser storage is unavailable.
  }
  return null;
}

export function ExpectedMonthlySpending({ netWorth, baseCurrency, currencies, snapshot }: {
  netWorth: number | null;
  baseCurrency: string;
  currencies: string[];
  snapshot?: ParsedSnapshot;
}) {
  const amountId = useId();
  const [saved, setSaved] = useState(readSpending);
  const [draft, setDraft] = useState<number | string>(() => saved?.amount ?? '');
  const [hasNegativeAmount, setHasNegativeAmount] = useState(false);
  const currency = saved?.currency ?? baseCurrency;
  const options = [...new Set([baseCurrency, ...currencies, ...Object.keys(snapshot?.data.sourceRates ?? snapshot?.data.rates ?? {}), currency])]
    .filter(Boolean).map(value => ({ value }));

  const amount = saved?.amount ?? 0;
  const inBaseCurrency = !hasNegativeAmount && amount > 0 ? convertHistoricalAmount(amount, currency, baseCurrency, snapshot) : null;
  const hasRate = inBaseCurrency !== null && Number.isFinite(inBaseCurrency) && inBaseCurrency > 0;
  const months = hasRate && netWorth !== null ? Math.max(0, netWorth) / inBaseCurrency : null;
  const hasCoverage = months !== null && Number.isFinite(months);
  const numberOfMonths = hasCoverage ? formatFullNumber(months, 1) : null;
  let result = '—';
  if (hasNegativeAmount) result = 'Enter a positive amount';
  else if (inBaseCurrency !== null && !hasRate) result = 'Rate unavailable';
  else if (hasRate && netWorth === null) result = 'Net worth unavailable';
  else if (numberOfMonths !== null) result = `${numberOfMonths} ${numberOfMonths === '1' ? 'month' : 'months'}`;
  const displayResult = hasCoverage && months >= 1_000 ? `${formatCompact(months)} months` : result;
  const wholeMonths = hasCoverage ? Math.floor(months) : null;
  const coverageTooltip = wholeMonths === null ? '' : `${formatSpendingDuration(wholeMonths)}${displayResult !== result ? ` (${formatFullNumber(wholeMonths, 0)} months)` : ''}`;
  const resultTooltip = coverageTooltip || (result === '—' ? 'Net worth at the end of the selected period divided by expected monthly spending' : result);

  const saveSpending = (next: Spending) => {
    setSaved(next);
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Keep the current value usable when storage is blocked.
    }
  };

  const updateSpending = (value: number | string) => {
    setDraft(value);
    if (typeof value !== 'number' || !Number.isFinite(value)) return;

    setHasNegativeAmount(value < 0);
    if (value >= 0) saveSpending({ amount: value, currency });
  };

  return (
    <div className="expected-monthly-spending">
      <QuickHoverTooltip text={coverageTooltip} placement="pointer">
        <label htmlFor={amountId}>Expected monthly spending</label>
      </QuickHoverTooltip>
      <div className="expected-monthly-spending-controls">
        <QuickHoverTooltip text={resultTooltip} placement="pointer">
          <output htmlFor={amountId} aria-label="Net worth in months of spending" tabIndex={0}>
            {displayResult}
          </output>
        </QuickHoverTooltip>
        <div className="expected-monthly-spending-amount">
          <AmountInput id={amountId} value={draft} onChange={updateSpending} ariaLabel={`Expected monthly spending in ${currency}`} />
          <AppSelect
            ariaLabel="Expected monthly spending currency"
            value={currency}
            options={options}
            onChange={next => saveSpending({ amount: saved?.amount ?? 0, currency: next })}
            placeholder="Currency"
            width="72px"
            height="28px"
            dropdownWidth={155}
            dropdownAlign="right"
            searchable={options.length > 8}
            searchPlaceholder="Find currency…"
          />
        </div>
      </div>
    </div>
  );
}
