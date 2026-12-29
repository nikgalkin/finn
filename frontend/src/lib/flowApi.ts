import { apiFetch } from './api';
import type { FlowEntry } from '../types';

export async function readFlowError(response: Response, fallback = 'Cash Flow request failed.') {
  const payload = await response.json().catch(() => null) as { error?: string } | null;
  return payload?.error || fallback;
}

export async function fetchFlowEntries({ showServerError = true } = {}): Promise<FlowEntry[]> {
  const response = await apiFetch('/flows');
  if (!response.ok) {
    const fallback = 'Could not load Cash Flow.';
    throw new Error(showServerError ? await readFlowError(response, fallback) : fallback);
  }
  // GET /flows already returns complete rows ordered by month and ID, newest first.
  return (await response.json()) ?? [];
}
