import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, X } from 'lucide-react';
import { useCloseOnEscape } from '../../hooks/useCloseOnEscape';
import { findFlowSnapshotRows, previewFlowSnapshotAmounts } from '../../lib/flowSnapshot';
import type { FlowSnapshotChange, FlowSnapshotSelection, SnapshotBalanceAmount } from '../../lib/flowSnapshot';
import { formatFlowAmount, formatFullFlowAmount, formatMonth } from '../../lib/format';
import { API_URL } from '../../types';
import type { OrganizationDraft, Snapshot, SnapshotData } from '../../types';
import { AppSelect } from './AppSelect';
import { Spinner } from './PageLoader';
import { QuickHoverTooltip } from './QuickHoverTooltip';

export type FlowSnapshotDraft = {
  organizations: OrganizationDraft[];
  onApply: (amounts: SnapshotBalanceAmount[]) => void;
};

type FlowSnapshotReviewProps = {
  changes: FlowSnapshotChange[];
  flowMonth: string;
  initialTargetMonth?: string;
  onBack: (pending: FlowSnapshotChange[], targetMonth: string) => void;
  onSnapshotBalancesSaved?: () => void;
  onClose: () => void;
  draft?: FlowSnapshotDraft;
};

type LoadedSnapshot =
  | { snapshot: Snapshot; data: SnapshotData; error?: never }
  | { snapshot?: never; data?: never; error: string };

function ReviewAmount({ value, currency, signed = false }: { value: number; currency: string; signed?: boolean }) {
  const prefix = signed ? (value < 0 ? '−' : '+') : '';
  const amount = signed ? Math.abs(value) : value;
  const shown = prefix + formatFlowAmount(amount, currency);
  const exact = prefix + formatFullFlowAmount(amount, currency);
  return (
    <QuickHoverTooltip className="flow-snapshot-amount-hover" placement="pointer" text={shown === exact ? '' : exact}>
      {shown}
    </QuickHoverTooltip>
  );
}

const isSnapshotMonth = (value: string) => /^\d{4}-(0[1-9]|1[0-2])$/.test(value);

export function FlowSnapshotReview({ changes, flowMonth, initialTargetMonth, draft, onBack, onSnapshotBalancesSaved, onClose }: FlowSnapshotReviewProps) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [targetMonth, setTargetMonth] = useState(initialTargetMonth ?? flowMonth);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [loaded, setLoaded] = useState<{ month: string; result: LoadedSnapshot | null }>();
  const [selection, setSelection] = useState<FlowSnapshotSelection>({});
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<{ message: string; action: 'reload' | 'retry' | 'close' } | null>(null);
  const target = loaded?.month === targetMonth ? loaded.result : undefined;
  const targetDraft = targetMonth === flowMonth ? draft : undefined;
  const isDraft = Boolean(targetDraft);
  const organizations = targetDraft?.organizations ?? target?.data?.organizations;
  const { rows, amounts } = previewFlowSnapshotAmounts(findFlowSnapshotRows(changes, organizations ?? []), selection);
  const invalidAmounts = rows.some(row => row.checked && !Number.isFinite(row.after));
  const locked = saving || saveError?.action === 'retry' || saveError?.action === 'close';

  useCloseOnEscape(onClose, { enabled: !saving, capture: false });

  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  useEffect(() => {
    if (isDraft) return;
    const controller = new AbortController();
    const finish = (result: LoadedSnapshot | null) => {
      if (!controller.signal.aborted) setLoaded({ month: targetMonth, result });
    };
    const load = async () => {
      try {
        const response = await fetch(`${API_URL}/snapshots/${targetMonth}`, { signal: controller.signal });
        if (response.status === 404) {
          finish(null);
          return;
        }
        if (!response.ok) throw new Error('Could not load the snapshot.');
        const snapshot = await response.json() as Snapshot;
        const data = JSON.parse(snapshot.data) as SnapshotData;
        if (!Array.isArray(data?.organizations)) throw new Error('Could not read the snapshot balances.');
        finish({ snapshot, data });
      } catch (error) {
        finish({ error: error instanceof Error ? error.message : 'Could not load the snapshot.' });
      }
    };
    void load();
    return () => controller.abort();
  }, [isDraft, loadAttempt, targetMonth]);

  const resetPreview = () => {
    setSelection({});
    setLoaded(undefined);
    setSaveError(null);
  };

  const changeTargetMonth = (value: string) => {
    if (!isSnapshotMonth(value) || value === targetMonth) return;
    resetPreview();
    setTargetMonth(value);
  };

  const selectRow = (key: string, rowKey: string, checked: boolean) => (
    setSelection(current => ({ ...current, [key]: { rowKey, checked } }))
  );

  const apply = async () => {
    if (saving || !amounts.length || invalidAmounts) return;
    if (targetDraft) {
      targetDraft.onApply(amounts);
      onClose();
      return;
    }
    if (!target?.snapshot) return;
    setSaving(true);
    try {
      const response = await fetch(`${API_URL}/snapshots/${targetMonth}/balances`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ snapshotID: target.snapshot.id, expectedData: target.snapshot.data, amounts })
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => null) as { error?: string } | null;
        if (response.status === 409 && saveError?.action === 'retry') {
          setSaveError({ message: 'The snapshot changed during the update. Check its current balances before applying changes again.', action: 'close' });
        } else {
          setSaveError({ message: payload?.error || 'Could not apply balance changes.', action: 'reload' });
        }
        return;
      }
      onSnapshotBalancesSaved?.();
      onClose();
    } catch {
      setSaveError({ message: 'Could not confirm the update. Retry to check and finish the same changes.', action: 'retry' });
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <header className="cash-flow-period-header">
        <div>
          <h3 id="flow-snapshot-title" ref={headingRef} tabIndex={-1}>Apply Cash Flow to snapshot</h3>
          <p>Cash Flow for {formatMonth(flowMonth)} updated. {isDraft ? 'Save the snapshot to keep the balance changes.' : 'Review the changes to apply.'}</p>
        </div>
        <button type="button" className="btn cash-flow-icon-button" onClick={onClose} disabled={saving} aria-label="Close"><X size={17} /></button>
      </header>
      <div className="cash-flow-import-body flow-snapshot-body">
        <label className="flow-snapshot-target">
          <span>Snapshot month</span>
          <input
            className="input cash-flow-month-input"
            type="month"
            name="flow-snapshot-month"
            defaultValue={targetMonth}
            placeholder="YYYY-MM"
            onChange={event => changeTargetMonth(event.currentTarget.value)}
            onBlur={event => {
              if (!isSnapshotMonth(event.currentTarget.value)) event.currentTarget.value = targetMonth;
            }}
            disabled={locked}
          />
        </label>
        {target === null && (
          <p className="flow-snapshot-message" role="status">No saved snapshot for this month. Choose another month or skip.</p>
        )}
        {!isDraft && target === undefined && <div className="flow-snapshot-message" role="status"><Spinner size={16} /> Loading snapshot…</div>}
        {organizations && rows.map(row => (
          <div key={row.key} className="flow-snapshot-change">
            <label className="flow-snapshot-change-label">
              <input
                type="checkbox"
                checked={row.checked}
                disabled={locked || row.candidate?.amount == null}
                onChange={event => row.candidate && selectRow(row.key, row.candidate.key, event.target.checked)}
              />
              <span>
                <strong>{row.account} · {row.currency}{row.tag && ` · ${row.tag}`}</strong>
                <small>{row.label}</small>
                {row.confirmation === 'recovered' && <small>Select this recovered movement if its balance change is still pending.</small>}
                {row.confirmation === 'previousReview' && <small>Pending from the previous review. Select to include.</small>}
              </span>
              <strong className={row.delta < 0 ? 'text-danger' : 'text-success'}>
                <ReviewAmount value={row.delta} currency={row.currency} signed />
              </strong>
            </label>
            <div className="flow-snapshot-change-detail">
              {row.candidates.length > 1 && (
                <AppSelect
                  ariaLabel={`Balance row for ${row.account} · ${row.currency} · ${row.label}`}
                  value={row.candidate?.key ?? ''}
                  options={row.candidates.map(candidate => ({
                    value: candidate.key,
                    label: candidate.amount == null ? 'Invalid balance amount' : formatFullFlowAmount(candidate.amount, row.currency),
                    description: candidate.comment,
                    meta: [...(candidate.tags ?? []), `Row ${candidate.balanceIndex + 1}`].join(' · '),
                    disabled: candidate.amount == null
                  }))}
                  placeholder="Choose a balance row"
                  onChange={value => selectRow(row.key, value, true)}
                  disabled={locked}
                  dropdownMatchTriggerWidth
                  showSelectedMeta={false}
                />
              )}
              {!row.candidates.length && <small>No matching balance row in this snapshot.</small>}
              {row.candidate && (row.before == null || row.after == null || !Number.isFinite(row.after) ? (
                <small>Balance amount is invalid or out of range.</small>
              ) : (
                <div className="flow-snapshot-amounts">
                  <span>
                    <ReviewAmount value={row.before} currency={row.currency} /> → <strong><ReviewAmount value={row.after} currency={row.currency} /></strong>
                  </span>
                  {row.candidate.comment && <small>{row.candidate.comment}</small>}
                </div>
              ))}
            </div>
          </div>
        ))}
        {(saveError || target?.error) && (
          <div className="cash-flow-period-error flow-snapshot-error" role="alert">
            <span>{saveError?.message || target?.error}</span>
            {(saveError?.action === 'reload' || target?.error) && (
              <button type="button" className="btn" onClick={() => {
                resetPreview();
                setLoadAttempt(attempt => attempt + 1);
              }}>Reload preview</button>
            )}
          </div>
        )}
      </div>
      <footer className="cash-flow-period-footer">
        <button type="button" className="btn flow-snapshot-back" onClick={() => onBack(changes, targetMonth)} disabled={locked}>
          <ArrowLeft size={15} /> Back
        </button>
        <button type="button" className="btn" onClick={onClose} disabled={saving}>Skip</button>
        {target !== null && (
          <button type="button" className="btn btn-primary" onClick={() => void apply()} disabled={saving || !amounts.length || invalidAmounts || saveError?.action === 'reload' || saveError?.action === 'close'}>
            {saving ? <><Spinner size={15} /> Applying…</> : saveError?.action === 'retry' ? 'Retry' : 'Apply selected'}
          </button>
        )}
      </footer>
    </>
  );
}
