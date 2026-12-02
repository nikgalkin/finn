import type { FlowEntry } from '../types';
import { fetchFlowEntries } from '../lib/flowApi';
import { useAsyncResource } from './useAsyncResource';

const NO_ENTRIES: FlowEntry[] = [];

export function useFlowEntries(enabled: boolean) {
  const { data, loading, loaded, error } = useAsyncResource(
    NO_ENTRIES,
    () => fetchFlowEntries({ showServerError: false }),
    'flows',
    { enabled, fallbackError: 'Could not load Cash Flow.' }
  );

  return { entries: data, error, loading, loaded };
}
