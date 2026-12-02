import type { FlowEntry, OrganizationDraft } from '../types';
import { calculateFlowTax } from './cashFlow.ts';
import { parseNumberExpression } from './numberExpression.ts';

export type FlowSnapshotChange = {
  key: string;
  flowId: number;
  account: string;
  currency: string;
  tag: string;
  label: string;
  delta: number;
  requiresConfirmation?: true;
};

export type FlowSnapshotReviewState = {
  changes: FlowSnapshotChange[];
  targetMonth?: string;
  reviewing: boolean;
};

export type SnapshotBalanceAmount = {
  organizationIndex: number;
  balanceIndex: number;
  amount: number;
};

const flowLegs = (entry: FlowEntry): FlowSnapshotChange[] => {
  const tax = calculateFlowTax(entry);
  const incoming = entry.direction === 'in';
  const changes: FlowSnapshotChange[] = [{
    key: `${entry.id}-source`,
    flowId: entry.id,
    account: entry.account,
    currency: entry.currency,
    tag: entry.tag,
    delta: incoming ? entry.amount - tax : -entry.amount,
    label: entry.entryType === 'transfer'
      ? `To ${entry.toAccount}`
      : `${incoming ? 'From' : 'To'} ${entry.counterparty}${tax > 0 ? ' · after tax' : ''}`
  }];
  if (entry.entryType === 'transfer') {
    changes.push({
      key: `${entry.id}-destination`,
      flowId: entry.id,
      account: entry.toAccount,
      currency: entry.toCurrency,
      tag: entry.toTag,
      delta: entry.toAmount,
      label: `From ${entry.account}`
    });
  }
  return changes.filter(change => change.account && change.delta !== 0);
};

export const newFlowSnapshotChanges = (
  saved: FlowEntry[],
  drafts: ReadonlyArray<{ id?: number; reviewRecovered?: true }>,
  pending: FlowSnapshotChange[] = []
): FlowSnapshotChange[] => {
  const existing = new Set(drafts.map(draft => draft.id));
  const awaitingApplication = new Set(pending.map(change => change.flowId));
  const recovered = new Set(drafts.filter(draft => draft.reviewRecovered).map(draft => draft.id));
  for (const change of pending) {
    if (change.requiresConfirmation) recovered.add(change.flowId);
  }
  return saved
    .filter(entry => !existing.has(entry.id) || awaitingApplication.has(entry.id) || recovered.has(entry.id))
    .flatMap(entry => {
      const changes = flowLegs(entry);
      return recovered.has(entry.id)
        ? changes.map(change => ({ ...change, requiresConfirmation: true as const }))
        : changes;
    });
};

const matchKey = (value: string) => value.trim().toLocaleLowerCase();

export const findFlowSnapshotRows = (changes: FlowSnapshotChange[], organizations: OrganizationDraft[]) => (
  changes.map(change => ({
    ...change,
    candidates: organizations.flatMap((organization, organizationIndex) => {
      if (matchKey(organization.name) !== matchKey(change.account)) return [];
      return organization.balances.flatMap((balance, balanceIndex) => {
        if (matchKey(balance.currency) !== matchKey(change.currency) ||
          (change.tag && !balance.tags?.some(tag => matchKey(tag) === matchKey(change.tag)))) return [];
        const raw = typeof balance.amount === 'string' ? balance.amount.trim() : balance.amount;
        return [{
          key: `${organizationIndex}-${balanceIndex}`,
          organizationIndex,
          balanceIndex,
          comment: balance.comment,
          tags: balance.tags,
          amount: parseNumberExpression(raw === '' ? 0 : raw)
        }];
      });
    })
  }))
);

export type FlowSnapshotSelection = Record<string, { rowKey: string; checked: boolean }>;

export const previewFlowSnapshotAmounts = (
  changes: ReturnType<typeof findFlowSnapshotRows>,
  selection: FlowSnapshotSelection
) => {
  const updates = new Map<string, SnapshotBalanceAmount>();
  const rows = changes.map(change => {
    const chosen = selection[change.key];
    const candidate = chosen
      ? change.candidates.find(row => row.key === chosen.rowKey)
      : change.candidates.length === 1 ? change.candidates[0] : undefined;
    const before = candidate && (updates.get(candidate.key)?.amount ?? candidate.amount);
    const after = before == null ? undefined : before + change.delta;
    const checked = candidate?.amount != null && (chosen?.checked ?? !change.requiresConfirmation);
    if (checked && after !== undefined && Number.isFinite(after)) {
      const { key, organizationIndex, balanceIndex } = candidate;
      updates.set(key, { organizationIndex, balanceIndex, amount: after });
    }
    return { ...change, candidate, before, after, checked };
  });
  return { rows, amounts: [...updates.values()] };
};

export const applySnapshotBalanceAmounts = (organizations: OrganizationDraft[], amounts: SnapshotBalanceAmount[]) => {
  const updated = organizations.slice();
  for (const { organizationIndex, balanceIndex, amount } of amounts) {
    if (updated[organizationIndex] === organizations[organizationIndex]) {
      const organization = organizations[organizationIndex];
      updated[organizationIndex] = { ...organization, balances: organization.balances.slice() };
    }
    const balances = updated[organizationIndex].balances;
    balances[balanceIndex] = { ...balances[balanceIndex], amount };
  }
  return updated;
};
