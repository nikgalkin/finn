import type { AppSettings } from '../types';

export function serializeSettingsForComparison(settings: AppSettings): string {
  return JSON.stringify(settings, (_key, value: unknown) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
    // Object fields can be reordered when saved settings are normalized. Array order is meaningful.
    const record = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map(key => [key, record[key]]));
  });
}
