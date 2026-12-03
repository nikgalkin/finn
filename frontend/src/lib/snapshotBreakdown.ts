import type { ParsedSnapshot } from '../types';
import { getCountryByAlpha3, getCountryDisplayName } from './countries.ts';
import { convertAmount } from './finance.ts';
import { toNumber } from './number.ts';

const addValue = (values: Record<string, number>, key: string, amount: number) => {
  values[key] = (values[key] || 0) + amount;
};

export function buildSnapshotBreakdown(
  snapshot: ParsedSnapshot, baseCurrency: string, mode: 'exact' | 'chart' = 'exact'
) {
  const chart = mode === 'chart';
  const organizations: Record<string, number> = {};
  const countries: Record<string, number> = {};
  const currencies: Record<string, number> = {};
  const tags: Record<string, number> = {};
  const currencyKeys = new Set<string>();
  const tagKeys = new Set<string>();

  snapshot.data.organizations.forEach(org => {
    let organizationValue = 0;
    org.balances.forEach(balance => {
      const rawAmount = chart ? Number(balance.amount || 0) : toNumber(balance.amount);
      const amount = convertAmount(rawAmount, balance.currency, baseCurrency, snapshot.data.rates);
      organizationValue += amount;

      const value = chart ? Math.round(amount) : amount;
      if (balance.currency) {
        addValue(currencies, balance.currency, value);
        if (rawAmount > 0) currencyKeys.add(balance.currency);
      }

      const balanceTags = balance.tags?.length ? balance.tags : ['untagged'];
      const share = value / balanceTags.length;
      balanceTags.forEach(tag => {
        tagKeys.add(tag);
        addValue(tags, tag, chart ? Math.round(share) : share);
      });
    });
    if (org.name) organizations[org.name] = organizationValue;
    const country = getCountryByAlpha3(org.country);
    addValue(countries, country ? getCountryDisplayName(country) : 'Unspecified', organizationValue);
  });

  return { organizations, countries, currencies, tags, currencyKeys: [...currencyKeys], tagKeys: [...tagKeys] };
}
