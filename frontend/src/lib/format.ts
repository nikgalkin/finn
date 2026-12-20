export const DELTA_POSITIVE_COLOR = 'var(--diff-positive, hsl(142, 45%, 55%))';
export const DELTA_NEGATIVE_COLOR = 'var(--diff-negative, hsl(0, 45%, 60%))';
export const DELTA_NEUTRAL_COLOR = 'var(--text-secondary)';

const normalizeDisplayNumber = (value: number, precision = 0.005) => Math.abs(value) < precision ? 0 : value;

export const getDeltaColor = (value: number) => {
  if (value > 0) return DELTA_POSITIVE_COLOR;
  if (value < 0) return DELTA_NEGATIVE_COLOR;
  return DELTA_NEUTRAL_COLOR;
};

export const getMoneyDeltaColor = (value: number) => getDeltaColor(normalizeDisplayNumber(value, 0.5));
export const getPercentDeltaColor = (value: number) => getDeltaColor(normalizeDisplayNumber(value));

export const formatNumber = (value: number) => Math.round(normalizeDisplayNumber(value, 0.5)).toLocaleString('en-US');

const dashboardFractionFormat = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 5,
  maximumFractionDigits: 5
});

export const formatDashboardBalance = (value: number) => (
  value !== 0 && value < 1 ? dashboardFractionFormat.format(value) : formatNumber(value)
);

export const formatMoney = (value: number, suffix: string) => `${formatNumber(value)} ${suffix}`;

export const formatIncomeMultiple = (value: number) => `${new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1
}).format(value)}×`;

export const formatSigned = (value: number) => {
  const normalized = normalizeDisplayNumber(value, 0.5);
  return `${normalized > 0 ? '+' : ''}${formatNumber(normalized)}`;
};

export const formatDashboardCurrencyDelta = (value: number, currency: string): string | null => {
  if (currency.toUpperCase() !== 'BTC') return Math.abs(value) >= 1 ? formatSigned(value) : null;

  // Round to satoshis first so adding balances can't create phantom deltas.
  const delta = Number(value.toFixed(8));
  if (delta === 0) return null;

  const sign = delta > 0 ? '+' : '-';
  const magnitude = Math.abs(delta);
  return `${sign}${magnitude < 0.000005 ? '<0.00001' : dashboardFractionFormat.format(magnitude)}`;
};

export const formatSignedMoney = (value: number, suffix: string) => `${formatSigned(value)} ${suffix}`;

export const formatPercent = (value: number, fractionDigits = 2) => {
  const normalized = normalizeDisplayNumber(value);
  return `${normalized > 0 ? '+' : ''}${normalized.toFixed(fractionDigits)}%`;
};

export const formatAllocationPercent = (value: number) => {
  const rounded = value.toFixed(0);
  if (value >= 100 || rounded !== '100') return `${rounded}%`;

  // Keep a nearly full segment distinguishable from an actually full one.
  return `${(Math.floor(value * 10) / 10).toFixed(1)}%`;
};

const DISPLAYED_FRACTION_DIGITS = 2;

const FLOW_FRACTION_DIGITS_CAP = 8;

const numberFormats = new Map<string, Intl.NumberFormat>();

const numberFormat = (maximumFractionDigits: number, trimmed: boolean) => {
  const key = `${maximumFractionDigits}${trimmed ? '-trimmed' : ''}`;
  const cached = numberFormats.get(key);
  if (cached) return cached;

  const format = new Intl.NumberFormat('en-US', trimmed
    ? { maximumFractionDigits, roundingMode: 'trunc' }
    : { maximumFractionDigits });
  numberFormats.set(key, format);
  return format;
};

const trimmedFractionDigits = (value: number, maximumFractionDigits: number) => {
  const absolute = Math.abs(value);
  if (absolute === 0 || absolute >= 1) return Math.min(maximumFractionDigits, DISPLAYED_FRACTION_DIGITS);

  const leadingZeros = Math.max(0, -Math.floor(Math.log10(absolute)) - 1);
  return Math.min(maximumFractionDigits, leadingZeros + DISPLAYED_FRACTION_DIGITS);
};

export const formatTrimmedNumber = (value: number, maximumFractionDigits: number) => (
  numberFormat(trimmedFractionDigits(value, maximumFractionDigits), true).format(value)
);

export const formatFullNumber = (value: number, maximumFractionDigits: number) => (
  numberFormat(maximumFractionDigits, false).format(value)
);

export const formatAmountInputNumber = (value: number, maximumFractionDigits: number) => (
  Math.abs(value) < 1
    ? formatFullNumber(value, maximumFractionDigits)
    : formatTrimmedNumber(value, maximumFractionDigits)
);

export const formatFlowNumber = (value: number) => {
  // Strip floating-point noise beyond the supported precision before truncating.
  const atFlowPrecision = Number(value.toFixed(FLOW_FRACTION_DIGITS_CAP));
  return formatTrimmedNumber(atFlowPrecision, FLOW_FRACTION_DIGITS_CAP);
};

export const formatFullFlowNumber = (value: number) => formatFullNumber(value, FLOW_FRACTION_DIGITS_CAP);

export const formatPurchasePrice = (value: number | null) =>
  value === null ? '—' : formatFullNumber(value, value < 1 ? FLOW_FRACTION_DIGITS_CAP : 2);

export const formatSpendingMonths = (value: number) => {
  const months = formatFullNumber(value, 1);
  return `${months} ${months === '1' ? 'month' : 'months'}`;
};

export const formatFlowAmount = (value: number, currency: string) => `${formatFlowNumber(value)} ${currency}`;

export const formatFullFlowAmount = (value: number, currency: string) => (
  `${formatFullFlowNumber(value)} ${currency}`
);

const EXCHANGE_RATE_FRACTION_DIGITS = 1;

export const formatExchangeRate = (value: number, useGrouping = true) => (
  new Intl.NumberFormat('en-US', {
    useGrouping,
    maximumFractionDigits: EXCHANGE_RATE_FRACTION_DIGITS
  }).format(value)
);

export const formatNativeAmount = (value: number) => {
  const absolute = Math.abs(value);
  const maximumFractionDigits = absolute >= 1000 ? 0 : absolute >= 1 ? 2 : 6;
  return normalizeDisplayNumber(value).toLocaleString('en-US', { maximumFractionDigits });
};

export const formatCompact = (value: number) => (
  Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(value)
);

const COMPACT_FLOW_THRESHOLD = 100_000;

const compactFlowNumberFormat = new Intl.NumberFormat('en-US', {
  notation: 'compact',
  maximumFractionDigits: 1,
  roundingMode: 'trunc'
});

const isCompactFlowValue = (value: number) => Math.abs(value) >= COMPACT_FLOW_THRESHOLD;

export const formatCompactFlowAmount = (value: number, currency: string) => (
  `${isCompactFlowValue(value) ? compactFlowNumberFormat.format(value) : formatFlowNumber(value)} ${currency}`
);

export const formatFriendlyTime = (seconds: number) => {
  if (seconds < 120) return `${Math.round(seconds)}s`;

  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = Math.round(seconds % 60);
  return remainingSeconds > 0 ? `${minutes}m ${remainingSeconds}s` : `${minutes}m`;
};

export const formatMonth = (month: string) => {
  const [year, monthNumber] = month.split('-').map(Number);
  if (!year || !monthNumber) return month;
  return new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric' }).format(new Date(year, monthNumber - 1, 1));
};
