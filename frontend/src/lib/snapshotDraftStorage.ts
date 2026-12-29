import type { SnapshotDraftData } from '../types';
import type { SnapshotDraftChangeSummary } from './snapshotDraftDiff';

export const SNAPSHOT_DRAFT_PREFIX = 'finn_draft_';
export const SNAPSHOT_DRAFT_TTL_DAYS = 90;
export const SNAPSHOT_DRAFTS_CHANGED_EVENT = 'finn:snapshot-drafts-changed';

const SNAPSHOT_DRAFT_TTL_MS = SNAPSHOT_DRAFT_TTL_DAYS * 24 * 60 * 60 * 1000;

export type SnapshotDraft = {
  version: 1;
  unscoped?: boolean;
  data: SnapshotDraftData;
  currentMonth: string;
  durationSeconds: number;
  timestamp: number;
  snapshotRevision?: string;
  changeSummary?: SnapshotDraftChangeSummary;
  originalDraft?: Omit<SnapshotDraft, 'originalDraft'>;
};

export type SnapshotDraftSummary = SnapshotDraft & {
  key: string;
  label: string;
  route: string;
};

export type DraftStorage = Pick<Storage, 'length' | 'key' | 'getItem' | 'setItem' | 'removeItem'>;

const browserStorage = (): DraftStorage | null => {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> => (
  typeof value === 'object' && value !== null && !Array.isArray(value)
);

const summaryNumberFields: Array<keyof Omit<SnapshotDraftChangeSummary, 'monthChanged'>> = [
  'organizationsAdded',
  'organizationsRemoved',
  'organizationsUpdated',
  'balancesAdded',
  'balancesRemoved',
  'balancesUpdated',
  'ratesChanged',
  'notesChanged'
];

const normalizeChangeSummary = (value: unknown): SnapshotDraftChangeSummary | undefined => {
  if (!isRecord(value) || typeof value.monthChanged !== 'boolean') return undefined;
  if (!summaryNumberFields.every(field => {
    const fieldValue = value[field];
    return typeof fieldValue === 'number' && Number.isInteger(fieldValue) && fieldValue >= 0;
  })) return undefined;
  return {
    organizationsAdded: Number(value.organizationsAdded),
    organizationsRemoved: Number(value.organizationsRemoved),
    organizationsUpdated: Number(value.organizationsUpdated),
    balancesAdded: Number(value.balancesAdded),
    balancesRemoved: Number(value.balancesRemoved),
    balancesUpdated: Number(value.balancesUpdated),
    ratesChanged: Number(value.ratesChanged),
    notesChanged: Number(value.notesChanged),
    monthChanged: value.monthChanged
  };
};

const normalizeDraft = (value: unknown): SnapshotDraft | null => {
  if (!isRecord(value) || !isRecord(value.data)) return null;
  if (!isRecord(value.data.rates) || !Array.isArray(value.data.organizations)) return null;
  if (typeof value.currentMonth !== 'string') return null;

  const timestamp = Number(value.timestamp);
  if (!Number.isFinite(timestamp) || timestamp <= 0) return null;

  const durationSeconds = Number(value.durationSeconds);
  return {
    version: 1,
    ...(value.unscoped === true ? { unscoped: true } : {}),
    data: value.data as SnapshotDraftData,
    currentMonth: value.currentMonth,
    durationSeconds: Number.isFinite(durationSeconds) && durationSeconds >= 0 ? durationSeconds : 0,
    timestamp,
    snapshotRevision: typeof value.snapshotRevision === 'string' ? value.snapshotRevision : undefined,
    changeSummary: normalizeChangeSummary(value.changeSummary),
    ...(isRecord(value.originalDraft) && isRecord(value.originalDraft.data) && Array.isArray(value.originalDraft.data.organizations)
      ? { originalDraft: value.originalDraft as SnapshotDraft } : {})
  };
};

const safelyRemove = (storage: DraftStorage, key: string) => {
  try {
    storage.removeItem(key);
  } catch {
    // A blocked localStorage should not break the editor.
  }
};

const notifyDraftsChanged = () => {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(SNAPSHOT_DRAFTS_CHANGED_EVENT));
  }
};

export const readSnapshotDraft = (
  key: string,
  storage: DraftStorage | null = browserStorage(),
  now = Date.now()
): SnapshotDraft | null => {
  if (!storage || !key) return null;

  try {
    const serialized = storage.getItem(key);
    if (!serialized) return null;

    const draft = normalizeDraft(JSON.parse(serialized));
    if (!draft || now - draft.timestamp > SNAPSHOT_DRAFT_TTL_MS) {
      safelyRemove(storage, key);
      return null;
    }
    return draft;
  } catch {
    safelyRemove(storage, key);
    return null;
  }
};

export const writeSnapshotDraft = (
  key: string,
  draft: Omit<SnapshotDraft, 'version'>,
  storage: DraftStorage | null = browserStorage()
) => {
  if (!storage || !key) return false;

  try {
    const previous = readSnapshotDraft(key, storage, draft.timestamp);
    const legacy = previous?.unscoped || previous?.data.organizations.some(org => typeof org?.id === 'string');
    const originalDraft = previous?.originalDraft ?? (previous && legacy ? previous : undefined);
    storage.setItem(key, JSON.stringify({ ...draft, originalDraft, version: 1 } satisfies SnapshotDraft));
    notifyDraftsChanged();
    return true;
  } catch {
    return false;
  }
};

export const removeSnapshotDraft = (
  key: string,
  storage: DraftStorage | null = browserStorage()
) => {
  if (!storage || !key) return;
  safelyRemove(storage, key);
  notifyDraftsChanged();
};

export const snapshotDraftKey = (scope: string, suffix: string) => (
  scope ? SNAPSHOT_DRAFT_PREFIX + scope + ':' + suffix : ''
);

const draftPresentation = (suffix: string, draft: SnapshotDraft) => {
  if (suffix === 'new') {
    return { label: `New snapshot · ${draft.currentMonth}`, route: '/snapshot/new' };
  }
  if (suffix.startsWith('copy_')) {
    const sourceMonth = suffix.slice('copy_'.length);
    return {
      label: `Copy of ${sourceMonth} · ${draft.currentMonth}`,
      route: `/snapshot/copy/${encodeURIComponent(sourceMonth)}`
    };
  }
  return {
    label: `Snapshot ${draft.currentMonth || suffix}`,
    route: `/snapshot/${encodeURIComponent(suffix)}`
  };
};

const draftKeys = (storage: DraftStorage) => Array.from({ length: storage.length }, (_, index) => storage.key(index))
  .filter((key): key is string => Boolean(key?.startsWith(SNAPSHOT_DRAFT_PREFIX)));

// Only an explicit null requests older drafts whose database is unknown.
export const listSnapshotDrafts = (
  scope: string | null,
  storage: DraftStorage | null = browserStorage(),
  now = Date.now()
): SnapshotDraftSummary[] => {
  if (!storage || scope === '') return [];
  const prefix = scope === null ? SNAPSHOT_DRAFT_PREFIX : snapshotDraftKey(scope, '');
  return draftKeys(storage).flatMap(key => {
    if (!key.startsWith(prefix) || (scope === null && key.includes(':'))) return [];
    const draft = readSnapshotDraft(key, storage, now);
    if (!draft) return [];
    return [{ key, ...draft, ...draftPresentation(key.slice(prefix.length), draft) }];
  }).sort((left, right) => right.timestamp - left.timestamp);
};

export const importSnapshotDraft = (
  scope: string, key: string, storage: DraftStorage | null = browserStorage()
) => {
  if (!storage || !scope || scope.startsWith('demo-') || !key.startsWith(SNAPSHOT_DRAFT_PREFIX) || key.includes(':')) return false;
  const draft = readSnapshotDraft(key, storage);
  const target = snapshotDraftKey(scope, key.slice(SNAPSHOT_DRAFT_PREFIX.length));
  if (!draft || readSnapshotDraft(target, storage)) return false;
  try {
    // Never trust numeric IDs from a database we cannot identify.
    storage.setItem(target, JSON.stringify({ ...draft, unscoped: true }));
  } catch {
    return false;
  }
  removeSnapshotDraft(key, storage);
  return true;
};

export const pruneExpiredSnapshotDrafts = () => {
  const storage = browserStorage();
  if (storage) draftKeys(storage).forEach(key => readSnapshotDraft(key, storage));
};
