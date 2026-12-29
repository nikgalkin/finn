import { useEffect, useState } from 'react';
import { apiFetch } from '../../lib/api';
import type { AppSettings, Snapshot, SnapshotDraftData } from '../../types';
import { useSettings } from '../../hooks/useSettings';
import { copySnapshotOrganizations } from '../../lib/draftOrganizations';
import { normalizeRates } from '../../lib/finance';
import { monthAfterLatestSnapshot } from '../../lib/snapshotMonth';

const initialSnapshotData: SnapshotDraftData = { comment: '', rates: {}, organizations: [] };

type UseSnapshotEditorDataProps = { isCopy: boolean; isNew: boolean; month?: string; sourceMonth?: string };

const getCurrentMonth = () => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
};

const readSnapshotResponse = async (response: Response) => {
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || 'Failed to load snapshot.');
  return body;
};

const parseSnapshotData = (snapshot: Snapshot, settings: AppSettings): SnapshotDraftData => {
  const data: SnapshotDraftData = JSON.parse(snapshot.data);
  return {
    ...data,
    rates: normalizeRates(data.rates || {}, settings.baseCurrency || 'RUB'),
    organizations: (data.organizations || []).map(org => ({
      ...org,
      balances: org.balances.map(balance => ({ ...balance, tags: balance.tags || [] }))
    }))
  };
};

export function useSnapshotEditorData({ isCopy, isNew, month, sourceMonth }: UseSnapshotEditorDataProps) {
  const { settings, databaseScope, loading: settingsLoading, error: settingsError } = useSettings();
  const [currentMonth, setCurrentMonth] = useState(() => (isNew || isCopy ? getCurrentMonth() : ''));
  const [originalMonth, setOriginalMonth] = useState('');
  const [snapshotRevision, setSnapshotRevision] = useState<string | null>(null);
  const [missingOnLoad, setMissingOnLoad] = useState(false);
  const [data, setData] = useState<SnapshotDraftData>(initialSnapshotData);
  const [durationSeconds, setDurationSeconds] = useState(0);
  const [latestSnapshot, setLatestSnapshot] = useState<SnapshotDraftData | null>(null);
  const [loadError, setLoadError] = useState<string>();
  const [snapshotLoading, setSnapshotLoading] = useState(true);

  useEffect(() => {
    if (!databaseScope) return;
    let cancelled = false;

    const load = async () => {
      setLoadError(undefined);
      setSnapshotLoading(true);
      setLatestSnapshot(null);
      setDurationSeconds(0);
      setSnapshotRevision(null);
      setMissingOnLoad(false);

      try {
        if (isNew || isCopy) {
          const targetMonth = getCurrentMonth();
          setCurrentMonth(targetMonth);
          setOriginalMonth('');

          if (sourceMonth) {
            const [snapshot, snapshots]: [Snapshot, Snapshot[]] = await Promise.all([
              apiFetch(`/snapshots/${sourceMonth}`).then(readSnapshotResponse),
              apiFetch('/snapshots').then(readSnapshotResponse)
            ]);
            if (!cancelled && snapshot.data) {
              const source = parseSnapshotData(snapshot, settings);
              setData({ ...source, comment: '', organizations: copySnapshotOrganizations(source, settings.organizations) });
              setCurrentMonth(monthAfterLatestSnapshot(snapshots, sourceMonth) || targetMonth);
            }
          } else {
            setData(initialSnapshotData);
            const snapshots: Snapshot[] = await apiFetch('/snapshots').then(readSnapshotResponse);
            if (!cancelled && snapshots?.length > 0) setLatestSnapshot(parseSnapshotData(snapshots[0], settings));
          }
        } else {
          setCurrentMonth(month || '');
          setOriginalMonth(month || '');
          const response = await apiFetch(`/snapshots/${month}`);
          if (cancelled) return;
          if (response.status === 404) {
            setMissingOnLoad(true);
            setData(initialSnapshotData);
            return;
          }
          const snapshot = await readSnapshotResponse(response) as Snapshot;
          if (!cancelled) {
            setData(parseSnapshotData(snapshot, settings));
            setDurationSeconds(snapshot.duration_seconds ?? 0);
            setSnapshotRevision(snapshot.revision ?? null);
          }
        }
      } catch (error) {
        if (!cancelled) setLoadError(error instanceof Error ? error.message : 'Failed to load snapshot.');
      } finally {
        if (!cancelled) setSnapshotLoading(false);
      }
    };

    load();
    return () => { cancelled = true; };
  }, [month, sourceMonth, isNew, isCopy, settings, databaseScope]);

  return {
    loadError: settingsError?.message || loadError,
    currentMonth, data, durationSeconds, latestSnapshot, loading: settingsLoading || snapshotLoading, originalMonth,
    settings, databaseScope, settingsLoaded: !settingsLoading, snapshotRevision, missingOnLoad,
    setSnapshotRevision, setCurrentMonth, setData, setDurationSeconds
  };
}
