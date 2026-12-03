import { useId } from 'react';
import type { useExpectedMonthlySpending } from '../../../hooks/useExpectedMonthlySpending';
import { formatCompact, formatFullNumber, formatSpendingMonths } from '../../../lib/format';
import { calculateSpendingCoverage } from '../../../lib/netWorthIncome';
import type { ParsedSnapshot } from '../../../types';
import { AmountInput } from '../AmountInput';
import { AppSelect } from '../AppSelect';
import { QuickHoverTooltip } from '../QuickHoverTooltip';

function formatSpendingDuration(wholeMonths: number) {
  const years = Math.floor(wholeMonths / 12);
  const remainingMonths = wholeMonths % 12;
  const monthsLabel = `${remainingMonths} ${remainingMonths === 1 ? 'month' : 'months'}`;
  if (years === 0) return monthsLabel;

  const yearsLabel = `${formatFullNumber(years, 0)} ${years === 1 ? 'year' : 'years'}`;
  return remainingMonths === 0 ? yearsLabel : `${yearsLabel} ${monthsLabel}`;
}

export function ExpectedMonthlySpending({ netWorth, baseCurrency, currencies, snapshot, spending }: {
  netWorth: number | null;
  baseCurrency: string;
  currencies: string[];
  snapshot?: ParsedSnapshot;
  spending: ReturnType<typeof useExpectedMonthlySpending>;
}) {
  const amountId = useId();
  const { budget, currency, draft, hasNegativeAmount, updateAmount, updateCurrency } = spending;
  const options = [...new Set([baseCurrency, ...currencies, ...Object.keys(snapshot?.data.sourceRates ?? snapshot?.data.rates ?? {}), currency])]
    .filter(Boolean).map(value => ({ value }));

  const { months, error } = calculateSpendingCoverage(netWorth, budget, baseCurrency, snapshot);
  const result = months !== null ? formatSpendingMonths(months) : (hasNegativeAmount ? 'Enter a positive amount' : error ?? '—');
  const displayResult = months !== null && months >= 1_000 ? `${formatCompact(months)} months` : result;
  const wholeMonths = months === null ? null : Math.floor(months);
  const coverageTooltip = wholeMonths === null ? '' : `${formatSpendingDuration(wholeMonths)}${displayResult !== result ? ` (${formatFullNumber(wholeMonths, 0)} months)` : ''}`;
  const resultTooltip = coverageTooltip || (result === '—' ? 'Net worth at the end of the selected period divided by expected monthly spending' : result);

  return (
    <div className="expected-monthly-spending">
      <QuickHoverTooltip text={coverageTooltip} placement="pointer">
        <label htmlFor={amountId}>Expected monthly spending</label>
      </QuickHoverTooltip>
      <div className="expected-monthly-spending-controls">
        <div className="expected-monthly-spending-amount">
          <AmountInput id={amountId} value={draft} onChange={updateAmount} ariaLabel={`Expected monthly spending in ${currency}`} />
          <AppSelect
            ariaLabel="Expected monthly spending currency"
            value={currency}
            options={options}
            onChange={updateCurrency}
            placeholder="Currency"
            width="72px"
            height="28px"
            dropdownWidth={155}
            dropdownAlign="right"
            searchable={options.length > 8}
            searchPlaceholder="Find currency…"
          />
        </div>
        <QuickHoverTooltip text={resultTooltip} placement="pointer">
          <output htmlFor={amountId} aria-label="Net worth in months of spending" tabIndex={0}>
            {displayResult}
          </output>
        </QuickHoverTooltip>
      </div>
    </div>
  );
}
