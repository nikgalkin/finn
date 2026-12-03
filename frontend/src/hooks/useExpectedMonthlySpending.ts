import { useState } from 'react';
import type { MonthlySpending } from '../lib/netWorthIncome';

const STORAGE_KEY = 'finn:expected-monthly-spending';

function readSpending(): MonthlySpending | null {
  try {
    const stored = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? 'null') as Partial<MonthlySpending> | null;
    if (typeof stored?.amount === 'number' && Number.isFinite(stored.amount) && stored.amount >= 0
      && typeof stored.currency === 'string' && stored.currency.trim()) {
      return { amount: stored.amount, currency: stored.currency.trim() };
    }
  } catch {
    // The field also works when browser storage is unavailable.
  }
  return null;
}

export function useExpectedMonthlySpending(baseCurrency: string) {
  const [saved, setSaved] = useState(readSpending);
  const [draft, setDraft] = useState<number | string>(() => saved?.amount ?? '');
  const [hasNegativeAmount, setHasNegativeAmount] = useState(false);
  const currency = saved?.currency ?? baseCurrency;

  const saveSpending = (next: MonthlySpending) => {
    setSaved(next);
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Keep the current value usable when storage is blocked.
    }
  };

  const updateAmount = (value: number | string) => {
    setDraft(value);
    if (typeof value !== 'number' || !Number.isFinite(value)) return;
    setHasNegativeAmount(value < 0);
    if (value >= 0) saveSpending({ amount: value, currency });
  };

  return {
    budget: !hasNegativeAmount && saved && saved.amount > 0 ? saved : null,
    currency,
    draft,
    hasNegativeAmount,
    updateAmount,
    updateCurrency: (next: string) => saveSpending({ amount: saved?.amount ?? 0, currency: next })
  };
}
