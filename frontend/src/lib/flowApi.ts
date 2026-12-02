import { API_URL, type FlowEntry } from '../types';
import { sortFlowEntries, withFlowEntryDefaults } from './cashFlow';

export async function readFlowError(response: Response, fallback = 'Cash Flow request failed.') {
  const payload = await response.json().catch(() => null) as { error?: string } | null;
  return payload?.error || fallback;
}

export async function fetchFlowEntries({ showServerError = true } = {}): Promise<FlowEntry[]> {
  const response = await fetch(`${API_URL}/flows`);
  if (!response.ok) {
    const fallback = 'Could not load Cash Flow.';
    throw new Error(showServerError ? await readFlowError(response, fallback) : fallback);
  }
  const entries = await response.json() as FlowEntry[] | null;
  return sortFlowEntries((entries ?? []).map(withFlowEntryDefaults));
}
