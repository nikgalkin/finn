import { apiFetch } from './api.ts';
import type { Snapshot } from '../types';

export type SnapshotSaveIntent = 'save' | 'replace' | 'create';

export type SnapshotSaveIssue = {
  message: string;
  sourceMissing?: boolean;
  reviewMonth?: string;
};

type SnapshotSaveOptions = {
  snapshot: Pick<Snapshot, 'month' | 'data' | 'duration_seconds'>;
  originalMonth?: string;
  revision: string | null;
  intent: SnapshotSaveIntent;
  confirmReplacement: (month: string) => string | null;
};

type SnapshotSaveResult = { status: 'saved' | 'cancelled' } | { status: 'failed'; issue: SnapshotSaveIssue };

export const missingSnapshotIssue: SnapshotSaveIssue = {
  message: 'The original snapshot no longer exists. Choose a month and save the draft as a new snapshot.',
  sourceMissing: true
};

export function restoredSnapshotIssue(
  originalMonth: string, loadedRevision: string | null, draftRevision?: string
): SnapshotSaveIssue | null {
  if (!loadedRevision || draftRevision === loadedRevision) return null;
  return {
    message: draftRevision
      ? 'The saved snapshot changed since this draft was started. You can save the draft as a new snapshot.'
      : 'This draft has no saved revision. You can review the saved snapshot or save the draft as a new snapshot.',
    reviewMonth: originalMonth
  };
}

export async function saveSnapshotDraft({
  snapshot, originalMonth, revision, intent, confirmReplacement
}: SnapshotSaveOptions, request: typeof apiFetch = apiFetch): Promise<SnapshotSaveResult> {
  const url = '/snapshots';
  const targetMonth = originalMonth || snapshot.month;
  const target = `${url}/${encodeURIComponent(targetMonth)}`;
  let expectedRevision = intent !== 'create' && originalMonth ? revision : undefined;

  if (intent !== 'create' && (!originalMonth || intent === 'replace' || expectedRevision === '')) {
    const current = await request(target);
    if (current.ok) {
      const saved = await current.json() as Snapshot;
      if (!saved.revision) return { status: 'failed', issue: { message: 'Could not verify the saved snapshot.' } };
      const typed = confirmReplacement(targetMonth);
      if (typed === null) return { status: 'cancelled' };
      if (typed !== targetMonth) {
        return { status: 'failed', issue: { message: 'Month name did not match. The draft is still open.' } };
      }
      expectedRevision = saved.revision;
    } else if (current.status === 404 && originalMonth) {
      return { status: 'failed', issue: missingSnapshotIssue };
    } else if (current.status !== 404) {
      const failure = await current.json().catch(() => null);
      return { status: 'failed', issue: { message: failure?.error || 'Could not load the saved snapshot. The draft is still open.' } };
    }
  }
  if (intent !== 'create' && originalMonth && !expectedRevision) {
    return { status: 'failed', issue: { message: 'Could not verify the saved snapshot. The draft is still open.' } };
  }

  const response = await request(expectedRevision ? target : url, {
    method: expectedRevision ? 'PUT' : 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...snapshot, expectedRevision })
  });
  if (response.ok) return { status: 'saved' };
  if (intent === 'create' && response.status === 409) {
    return { status: 'failed', issue: { message: `A snapshot for ${snapshot.month} already exists. Choose another month.` } };
  }

  const failure = await response.json().catch(() => null) as { error?: string; code?: string } | null;
  if (failure?.code === 'snapshot_missing') return { status: 'failed', issue: missingSnapshotIssue };
  return {
    status: 'failed',
    issue: {
      message: failure?.error || 'Could not save the snapshot. The draft is still open.',
      reviewMonth: failure?.code === 'snapshot_changed' ? targetMonth : undefined
    }
  };
}
