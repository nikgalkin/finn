import { useEffect, useState } from 'react';
import { API_URL, type AppSettings, type Snapshot, type SnapshotDraftData } from '../../types';
import { useSettings } from '../../hooks/useSettings';
import { normalizeRates } from '../../lib/finance';
import { monthAfterLatestSnapshot } from '../../lib/snapshotMonth';

const initialSnapshotData: SnapshotDraftData = { comment: '', rates: {}, organizations: [] };

type UseSnapshotEditorDataProps = { isCopy: boolean; isNew: boolean; month?: string; sourceMonth?: string };

const getCurrentMonth = () => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
};

export const stripCommentsFromSnapshot = (snapshotData: SnapshotDraftData): SnapshotDraftData => ({
  ...snapshotData,
  comment: '',
  organizations: snapshotData.organizations.map(org => ({
    ...org,
    comment: '',
    balances: org.balances.map(balance => ({ ...balance, comment: '', tags: balance.tags || [] }))
  }))
});

const withNormalizedSnapshotData = (
  snapshotData: SnapshotDraftData,
  settings: AppSettings,
  refreshOrganizationMetadata = false,
  excludeArchived = false
): SnapshotDraftData => ({
  ...snapshotData,
  rates: normalizeRates(snapshotData.rates || {}, settings.baseCurrency || 'RUB'),
  organizations: (snapshotData.organizations || [])
    .filter(org => {
      if (!excludeArchived) return true;
      const configured = settings.organizations.find(organization => (
        organization.name.trim().toLocaleLowerCase() === org.name.trim().toLocaleLowerCase()
      ));
      return !configured?.archivedAt;
    })
    .map(org => {
      const configured = settings.organizations.find(organization => (
        organization.name.trim().toLocaleLowerCase() === org.name.trim().toLocaleLowerCase()
      ));
      return {
        ...org,
        country: refreshOrganizationMetadata ? configured?.country || org.country : org.country || configured?.country,
        balances: org.balances.map(balance => ({ ...balance, tags: balance.tags || [] }))
      };
    })
});

const parseSnapshotData = (
  snapshot: Snapshot,
  settings: AppSettings,
  refreshOrganizationMetadata = false,
  excludeArchived = false
) => withNormalizedSnapshotData(JSON.parse(snapshot.data), settings, refreshOrganizationMetadata, excludeArchived);

export function useSnapshotEditorData({ isCopy, isNew, month, sourceMonth }: UseSnapshotEditorDataProps) {
  const { settings, loading: settingsLoading } = useSettings();
  const [currentMonth, setCurrentMonth] = useState(() => (isNew || isCopy ? getCurrentMonth() : ''));
  const [originalMonth, setOriginalMonth] = useState('');
  const [snapshotRevision, setSnapshotRevision] = useState<string | null>(null);
  const [missingOnLoad, setMissingOnLoad] = useState(false);
  const [data, setData] = useState<SnapshotDraftData>(initialSnapshotData);
  const [durationSeconds, setDurationSeconds] = useState(0);
  const [latestSnapshot, setLatestSnapshot] = useState<SnapshotDraftData | null>(null);
  const [snapshotLoading, setSnapshotLoading] = useState(true);

  useEffect(() => {
    if (settingsLoading) return;
    let cancelled = false;

    const load = async () => {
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
              fetch(`${API_URL}/snapshots/${sourceMonth}`).then(res => res.json()),
              fetch(`${API_URL}/snapshots`).then(res => res.json())
            ]);
            if (!cancelled && snapshot.data) {
              setData(stripCommentsFromSnapshot(parseSnapshotData(snapshot, settings, true, true)));
              setCurrentMonth(monthAfterLatestSnapshot(snapshots, sourceMonth) || targetMonth);
            }
          } else {
            setData(initialSnapshotData);
            const snapshots: Snapshot[] = await fetch(`${API_URL}/snapshots`).then(res => res.json());
            if (!cancelled && snapshots?.length > 0) setLatestSnapshot(parseSnapshotData(snapshots[0], settings));
          }
        } else {
          setCurrentMonth(month || '');
          setOriginalMonth(month || '');
          const response = await fetch(`${API_URL}/snapshots/${month}`);
          if (cancelled) return;
          if (response.status === 404) {
            setMissingOnLoad(true);
            setData(initialSnapshotData);
            return;
          }
          if (!response.ok) throw new Error('Could not load the saved snapshot.');
          const snapshot = await response.json() as Snapshot;
          if (!cancelled) {
            setData(parseSnapshotData(snapshot, settings));
            setDurationSeconds(snapshot.duration_seconds ?? 0);
            setSnapshotRevision(snapshot.revision ?? null);
          }
        }
      } catch (error) {
        console.error(error);
      } finally {
        if (!cancelled) setSnapshotLoading(false);
      }
    };

    load();
    return () => { cancelled = true; };
  }, [month, sourceMonth, isNew, isCopy, settings, settingsLoading]);

  return {
    currentMonth, data, durationSeconds, latestSnapshot, loading: settingsLoading || snapshotLoading, originalMonth,
    settings, settingsLoaded: !settingsLoading, snapshotRevision, missingOnLoad,
    setSnapshotRevision, setCurrentMonth, setData, setDurationSeconds
  };
}
