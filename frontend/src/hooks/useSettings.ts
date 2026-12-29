import { useEffect, useState } from 'react';
import { getInitialSettings } from '../lib/api';
import type { AppSettings } from '../types';
import { readCachedSettings, writeCachedSettings } from '../lib/settingsCache';
import { normalizeOrganizations } from '../lib/organizationSettings';

export const SETTINGS_UPDATED_EVENT = 'finn-settings-updated';

const defaultSettings: AppSettings = {
  organizations: [],
  currencies: [],
  tags: [],
  baseCurrency: 'RUB',
  secondaryCurrency: 'USD',
  tagReturnSnapshotTiming: 'start',
  cashFlow: {
    enabled: false,
    sources: [],
    taxRates: {},
    categories: []
  }
};

type StoredSettings = Omit<Partial<AppSettings>, 'organizations'> & { organizations?: unknown };

const normalizeSettings = (settings: StoredSettings): AppSettings => ({
  ...defaultSettings,
  ...settings,
  organizations: normalizeOrganizations(settings.organizations),
  currencies: settings.currencies ?? [],
  autoFetchCurrencies: settings.autoFetchCurrencies || [],
  tags: settings.tags ?? [],
  cashFlow: {
    ...defaultSettings.cashFlow!,
    ...(settings.cashFlow || {}),
    sources: settings.cashFlow?.sources || [],
    taxRates: settings.cashFlow?.taxRates || {},
    categories: settings.cashFlow?.categories ?? []
  }
});

let cachedSettings: AppSettings | null = null;
// Only a live response can identify the database at this origin.
let databaseScope = '';

const storedSeed = readCachedSettings<StoredSettings>();
const seedSettings = storedSeed ? normalizeSettings(storedSeed) : null;

const rememberSettings = (settings: AppSettings) => {
  cachedSettings = settings;
  writeCachedSettings(settings);
  return settings;
};

const loadSettings = async () => {
  const data = await getInitialSettings();
  if ('error' in data) throw new Error(data.error);
  databaseScope = data.databaseScope;
  return cachedSettings ?? rememberSettings(normalizeSettings({
    ...JSON.parse(data.value), directoryRevision: data.directoryRevision
  }));
};

export function useSettings() {
  const [settings, setSettings] = useState<AppSettings>(() => cachedSettings ?? seedSettings ?? defaultSettings);
  const [loading, setLoading] = useState(() => cachedSettings === null);
  const [error, setError] = useState<Error | null>(null);

  useEffect(() => {
    let cancelled = false;

    const handleSettingsUpdated = (event: Event) => {
      const updatedSettings = (event as CustomEvent<StoredSettings>).detail;
      if (updatedSettings) {
        setSettings(rememberSettings(normalizeSettings(updatedSettings)));
      }
    };

    window.addEventListener(SETTINGS_UPDATED_EVENT, handleSettingsUpdated);

    loadSettings()
      .then(loadedSettings => {
        if (cancelled) return;
        setSettings(loadedSettings);
      })
      .catch(err => {
        if (cancelled) return;
        console.error(err);
        setError(err);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
      window.removeEventListener(SETTINGS_UPDATED_EVENT, handleSettingsUpdated);
    };
  }, []);

  return { settings, setSettings, loading, error, databaseScope: loading || error ? '' : databaseScope };
}
