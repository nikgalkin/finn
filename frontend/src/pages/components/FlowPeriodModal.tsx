import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowDown, ArrowRightLeft, ArrowUp, Copy, MessageSquare, Plus, Save, Trash2, X } from 'lucide-react';
import { getCurrencyColor, getTagColor } from '../../types';
import type { AppSettings, FlowEntry } from '../../types';
import { flowAccountBalances, flowBalanceChoices, selectFlowBalance } from '../../lib/cashFlow';
import type { FlowBalanceOrganization, FlowPeriodDraft, FlowPeriodSeed } from '../../lib/cashFlow';
import type { FlowSnapshotChange, FlowSnapshotReviewState } from '../../lib/flowSnapshot';
import { AmountFieldHelp, AmountInput } from './AmountInput';
import { AppSelect, type AppSelectOption } from './AppSelect';
import { HelpTooltip } from './HelpTooltip';
import { Spinner } from './PageLoader';
import { QuickHoverTooltip } from './QuickHoverTooltip';
import { useBodyScrollLock } from '../../hooks/useBodyScrollLock';
import { useCloseOnEscape } from '../../hooks/useCloseOnEscape';
import { CommentModal } from './SnapshotCommentModal';
import { formatFlowNumber, formatMonth } from '../../lib/format';
import { FlowSnapshotReview, type FlowSnapshotDraft } from './FlowSnapshotReview';

type FlowPeriodModalProps = {
  month: string;
  entries: FlowEntry[];
  seedEntries?: FlowPeriodSeed[];
  categorySuggestions?: string[];
  balanceOrganizations?: readonly FlowBalanceOrganization[];
  settings: AppSettings;
  appendBlank?: boolean;
  focusEntryID?: number;
  lockMonth?: boolean;
  copyPreviousEntries?: FlowPeriodSeed[];
  saving: boolean;
  error: string;
  snapshotReview?: FlowSnapshotReviewState;
  snapshotDraft?: FlowSnapshotDraft;
  onBackFromSnapshot: (review: FlowSnapshotReviewState) => void;
  onMonthChange: (month: string) => void;
  onClose: () => void;
  onSave: (drafts: FlowPeriodDraft[]) => void;
};

const NO_CATEGORY_OPTION = 'No category';
const NO_ACCOUNT_OPTION = 'None';
const NO_TAG_OPTION = 'Auto';
const NO_BALANCE_ORGANIZATIONS: readonly FlowBalanceOrganization[] = [];
const TAG_FIELD_HELP = 'Selecting an account with one tag fills it in. A tag with one currency fills in the currency. Auto uses the account’s balances for tag analytics. Search for another tag or currency if the balance is missing.';
const appSelectOptions = (
  options: string[],
  color?: (option: string) => string | undefined
): AppSelectOption[] => options.map(value => ({ value, color: color?.(value) }));

const balanceSelectOptions = (
  preferred: string[], current: string, all: string[], scoped: boolean, color: (value: string) => string | undefined
): AppSelectOption[] => {
  const listed = new Set([...preferred, current].filter(Boolean));
  return [...new Set([...listed, ...all])].map(value => ({
    value,
    color: color(value),
    searchOnly: scoped && !listed.has(value)
  }));
};

const draftID = () => globalThis.crypto?.randomUUID?.() || `flow-${Date.now()}-${Math.random()}`;

const emptyDraft = (currency: string): FlowPeriodDraft => ({
  clientID: draftID(),
  entryType: 'external',
  direction: 'in',
  counterparty: '',
  account: '',
  tag: '',
  currency,
  amount: '',
  taxRate: 0,
  category: '',
  comment: '',
  toAccount: '',
  toTag: '',
  toCurrency: currency,
  toAmount: ''
});

const entryToDraft = (entry: FlowEntry): FlowPeriodDraft => ({
  clientID: `entry-${entry.id}`,
  id: entry.id,
  entryType: entry.entryType || 'external',
  direction: entry.direction,
  counterparty: entry.counterparty,
  account: entry.account || '',
  tag: entry.tag || '',
  currency: entry.currency,
  amount: String(entry.amount),
  taxRate: entry.taxRate || 0,
  category: entry.category,
  comment: entry.comment,
  toAccount: entry.toAccount || '',
  toTag: entry.toTag || '',
  toCurrency: entry.toCurrency || entry.currency,
  toAmount: entry.toAmount ? String(entry.toAmount) : ''
});

const seedToDraft = (entry: FlowPeriodSeed): FlowPeriodDraft => ({
  ...entry,
  clientID: draftID(),
  amount: String(entry.amount),
  taxRate: entry.taxRate || 0,
  toAmount: entry.toAmount ? String(entry.toAmount) : ''
});

const isUntouchedBlankDraft = (draft: FlowPeriodDraft, currency: string) => (
  !draft.id
  && draft.entryType === 'external'
  && draft.direction === 'in'
  && !draft.counterparty
  && !draft.account
  && !draft.tag
  && draft.currency === currency
  && draft.amount === ''
  && Number(draft.taxRate) === 0
  && !draft.category
  && !draft.comment
  && !draft.toAccount
  && !draft.toTag
  && draft.toCurrency === currency
  && draft.toAmount === ''
);

export function FlowPeriodModal({
  month,
  entries,
  seedEntries = [],
  categorySuggestions = [],
  balanceOrganizations = NO_BALANCE_ORGANIZATIONS,
  settings,
  appendBlank = false,
  focusEntryID,
  lockMonth = false,
  copyPreviousEntries,
  saving,
  error,
  snapshotReview,
  snapshotDraft,
  onBackFromSnapshot,
  onMonthChange,
  onClose,
  onSave
}: FlowPeriodModalProps) {
  const defaultCurrency = settings.baseCurrency || settings.currencies[0] || 'RUB';
  const snapshotChanges = snapshotReview?.reviewing ? snapshotReview.changes : undefined;
  const [drafts, setDrafts] = useState<FlowPeriodDraft[]>(() => {
    const initial = [
      ...entries.map(entryToDraft),
      ...seedEntries.map(seedToDraft)
    ];
    if (appendBlank || initial.length === 0) initial.push(emptyDraft(defaultCurrency));
    return initial;
  });
  const initialDrafts = useRef(JSON.stringify(drafts));
  const listRef = useRef<HTMLDivElement | null>(null);
  const pendingScrollToEnd = useRef(false);
  const pendingScrollToDraft = useRef<string | null>(null);
  const [validationError, setValidationError] = useState('');
  const [commentEditor, setCommentEditor] = useState<{ clientID: string; text: string } | null>(null);
  const [copiedPrevious, setCopiedPrevious] = useState(false);
  const dirty = JSON.stringify(drafts) !== initialDrafts.current;

  const counterpartyOptions = useMemo(() => Array.from(new Set([
    ...(settings.cashFlow?.sources || []),
    ...drafts.map(draft => draft.counterparty)
  ].filter(Boolean))), [drafts, settings.cashFlow?.sources]);
  const categoryOptions = useMemo(() => Array.from(new Set([
    ...(settings.cashFlow?.categories || []),
    ...categorySuggestions,
    ...drafts.map(draft => draft.category)
  ].filter(Boolean))), [categorySuggestions, drafts, settings.cashFlow?.categories]);
  const accountOptions = useMemo(() => Array.from(new Set([
    ...settings.organizations.map(organization => organization.name),
    ...drafts.flatMap(draft => [draft.account, draft.toAccount])
  ].filter(Boolean))), [drafts, settings.organizations]);
  const currencyOptions = useMemo(() => Array.from(new Set([
    ...settings.currencies,
    ...drafts.flatMap(draft => [draft.currency, draft.toCurrency])
  ].filter(Boolean))), [drafts, settings.currencies]);
  const tagOptions = useMemo(() => Array.from(new Set([
    ...(settings.tags || []),
    ...drafts.flatMap(draft => [draft.tag, draft.toTag])
  ].filter(Boolean))), [drafts, settings.tags]);
  const balances = useMemo(() => flowAccountBalances(balanceOrganizations), [balanceOrganizations]);
  const accountSelectOptions = useMemo(() => appSelectOptions(accountOptions), [accountOptions]);
  const ownAccountSelectOptions = useMemo(
    () => appSelectOptions([NO_ACCOUNT_OPTION, ...accountOptions]),
    [accountOptions]
  );
  const counterpartySelectOptions = useMemo(() => appSelectOptions(counterpartyOptions), [counterpartyOptions]);
  const categorySelectOptions = useMemo(() => appSelectOptions([NO_CATEGORY_OPTION, ...categoryOptions]), [categoryOptions]);
  const balanceOptionsFor = (account: string, tag: string, currency: string) => {
    const choices = flowBalanceChoices(balances, account, tag);
    const currencies = balanceSelectOptions(choices.currencies, currency, currencyOptions, choices.hasBalances, getCurrencyColor);
    return {
      currencies,
      searchCurrencies: currencies.length > 8 || currencies.some(option => option.searchOnly),
      tags: balanceSelectOptions(
        [NO_TAG_OPTION, ...choices.tags], tag, tagOptions, choices.hasBalances,
        value => value === NO_TAG_OPTION ? undefined : getTagColor(value)
      )
    };
  };

  const requestClose = () => {
    if (saving) return;
    if (dirty && !window.confirm('Discard unsaved Cash Flow changes?')) return;
    onClose();
  };

  const backFromSnapshot = (changes: FlowSnapshotChange[], targetMonth: string) => {
    const savedDrafts = entries.map(entryToDraft);
    initialDrafts.current = JSON.stringify(savedDrafts);
    setDrafts(savedDrafts);
    setValidationError('');
    onBackFromSnapshot({ changes, targetMonth, reviewing: false });
    requestAnimationFrame(() => document.getElementById('cash-flow-period-title')?.focus());
  };

  useEffect(() => {
    if (!focusEntryID) return;
    const timer = window.setTimeout(() => {
      document.getElementById(`flow-period-entry-${focusEntryID}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }, 50);
    return () => window.clearTimeout(timer);
  }, [focusEntryID]);

  useBodyScrollLock();
  useCloseOnEscape(requestClose, {
    enabled: !commentEditor && !snapshotChanges,
    capture: false,
    preventDefault: false,
    stopPropagation: false,
    stopImmediatePropagation: false
  });

  useEffect(() => {
    if (pendingScrollToDraft.current) {
      document.getElementById(`flow-period-draft-${pendingScrollToDraft.current}`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      pendingScrollToDraft.current = null;
    }
    if (!pendingScrollToEnd.current) return;
    pendingScrollToEnd.current = false;

    const container = listRef.current;
    if (!container || container.scrollTop + container.clientHeight >= container.scrollHeight - 1) return;
    container.scrollTo({ top: container.scrollHeight, behavior: 'smooth' });
  }, [drafts.length]);

  const addDraft = () => {
    pendingScrollToEnd.current = true;
    setDrafts(current => [...current, emptyDraft(defaultCurrency)]);
    setValidationError('');
  };

  const copyDraft = (draft: FlowPeriodDraft) => {
    if (saving) return;
    const { id: _id, ...values } = draft;
    const copy = { ...values, clientID: draftID() };
    pendingScrollToDraft.current = copy.clientID;
    setDrafts(current => current.flatMap(item => item.clientID === draft.clientID ? [item, copy] : [item]));
    setValidationError('');
  };

  const updateDraft = (clientID: string, patch: Partial<FlowPeriodDraft>) => {
    setDrafts(current => current.map(draft => draft.clientID === clientID ? { ...draft, ...patch } : draft));
    setValidationError('');
  };

  const updateEndpoint = (draft: FlowPeriodDraft, end: 'source' | 'destination', change: { account?: string; tag?: string }) => {
    if (end === 'destination') {
      const selected = selectFlowBalance(balances, { account: draft.toAccount, tag: draft.toTag, currency: draft.toCurrency }, change);
      updateDraft(draft.clientID, { toAccount: selected.account, toTag: selected.tag, toCurrency: selected.currency });
      return;
    }
    updateDraft(draft.clientID, selectFlowBalance(balances, draft, change));
  };

  const defaultTaxRate = (counterparty: string) => settings.cashFlow?.taxRates?.[counterparty] || 0;

  const copyPrevious = () => {
    if (!copyPreviousEntries?.length || copiedPrevious || saving) return;
    pendingScrollToEnd.current = true;
    setDrafts(current => [
      ...(current.length === 1 && isUntouchedBlankDraft(current[0], defaultCurrency) ? [] : current),
      ...copyPreviousEntries.map(seedToDraft)
    ]);
    setCopiedPrevious(true);
    setValidationError('');
  };

  const changeMonth = (nextMonth: string) => {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(nextMonth)) return false;
    if (nextMonth === month) return true;
    if (dirty && !window.confirm('Switch month and discard unsaved changes?')) {
      return false;
    }
    onMonthChange(nextMonth);
    return true;
  };

  const commitMonthInput = (input: HTMLInputElement) => {
    if (!changeMonth(input.value)) input.value = month;
  };

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (saving || snapshotChanges) return;
    const invalidIndex = drafts.findIndex(draft => {
      const amount = Number(draft.amount);
      const taxRate = Number(draft.taxRate);
      if (draft.entryType === 'transfer') {
        const toAmount = Number(draft.toAmount);
        return !draft.account.trim() || !draft.toAccount.trim() || !draft.currency || !draft.toCurrency
          || !Number.isFinite(amount) || amount <= 0 || !Number.isFinite(toAmount) || toAmount <= 0
          || (draft.account.trim() === draft.toAccount.trim() && draft.currency === draft.toCurrency);
      }
      return !draft.counterparty.trim() || !draft.currency || !Number.isFinite(amount) || amount <= 0
        || !Number.isFinite(taxRate) || taxRate < 0 || taxRate > 100;
    });
    if (invalidIndex >= 0) {
      setValidationError(`Movement ${invalidIndex + 1}: check its accounts, amounts, currencies, counterparty, and tax rate.`);
      return;
    }
    onSave(drafts);
  };

  const renderEditor = () => {
    const rows = drafts.map(draft => ({
      draft,
      source: balanceOptionsFor(draft.account, draft.tag, draft.currency),
      destination: draft.entryType === 'transfer'
        ? balanceOptionsFor(draft.toAccount, draft.toTag, draft.toCurrency)
        : null
    }));
    return (
      <>
        <div className="cash-flow-period-header">
          <div className="cash-flow-period-header-month">
            <input
              id="cash-flow-period-month"
              name="cash-flow-period-month"
              className="input cash-flow-month-input"
              type="month"
              aria-label="Cash Flow month"
              defaultValue={month}
              onBlur={event => commitMonthInput(event.currentTarget)}
              onKeyDown={event => {
                if (event.key !== 'Enter') return;
                event.preventDefault();
                commitMonthInput(event.currentTarget);
              }}
              disabled={saving || lockMonth}
              title={lockMonth ? 'This month is linked to the snapshot period.' : undefined}
            />
          </div>
          <div className="cash-flow-period-header-info">
            <h3 id="cash-flow-period-title" tabIndex={-1}>Cash Flow · {formatMonth(month)}</h3>
            <p>Edit all movements for this month, then save the period once.</p>
          </div>
          <div className="cash-flow-period-header-actions">
            <button type="button" className="btn cash-flow-icon-button" onClick={requestClose} disabled={saving} title="Close"><X size={18} /></button>
          </div>
        </div>

        <div className="cash-flow-period-toolbar">
          <span className="cash-flow-label-with-help">
            Amount supports calculations and shortcuts
            <HelpTooltip text={<AmountFieldHelp />} ariaLabel="Amount field help" width={400} />
          </span>
          <div className="cash-flow-period-toolbar-actions">
            <span>{drafts.length} movement{drafts.length === 1 ? '' : 's'}</span>
            {copyPreviousEntries && (
              <button
                type="button"
                className="btn"
                onClick={copyPrevious}
                disabled={saving || copiedPrevious || copyPreviousEntries.length === 0}
                title={copyPreviousEntries.length === 0 ? 'The previous month has no external movements.' : `Copy ${copyPreviousEntries.length} external movement${copyPreviousEntries.length === 1 ? '' : 's'} from the previous month`}
              >
                <Copy size={15} /> {copiedPrevious ? 'Previous copied' : 'Copy previous'}
              </button>
            )}
            <button type="button" className="btn cash-flow-add-movement" onClick={addDraft} disabled={saving}><Plus size={15} /> Add movement</button>
          </div>
        </div>

        <div className="cash-flow-period-list" ref={listRef}>
          {drafts.length === 0 ? (
            <div className="cash-flow-period-empty">This month will be empty after saving.</div>
          ) : rows.map(({ draft, source, destination }, index) => (
            <div
              key={draft.clientID}
              id={draft.id ? `flow-period-entry-${draft.id}` : `flow-period-draft-${draft.clientID}`}
              className={`cash-flow-period-row${draft.entryType === 'transfer' ? ' is-transfer' : ''}${draft.id === focusEntryID ? ' is-focused' : ''}`}
            >
              <div className="cash-flow-period-row-number">{index + 1}</div>
              <div className="cash-flow-field cash-flow-period-direction">
                <span>Type</span>
                <div className="cash-flow-direction-switch" role="group" aria-label={`Movement ${index + 1} type`}>
                  <QuickHoverTooltip text="Incoming">
                    <button type="button" className={draft.entryType === 'external' && draft.direction === 'in' ? 'is-active is-in' : ''} aria-label="Incoming movement" aria-pressed={draft.entryType === 'external' && draft.direction === 'in'} onClick={() => updateDraft(draft.clientID, { entryType: 'external', direction: 'in', taxRate: defaultTaxRate(draft.counterparty) })}><ArrowDown size={16} /></button>
                  </QuickHoverTooltip>
                  <QuickHoverTooltip text="Outgoing">
                    <button type="button" className={draft.entryType === 'external' && draft.direction === 'out' ? 'is-active is-out' : ''} aria-label="Outgoing movement" aria-pressed={draft.entryType === 'external' && draft.direction === 'out'} onClick={() => updateDraft(draft.clientID, { entryType: 'external', direction: 'out', taxRate: 0 })}><ArrowUp size={16} /></button>
                  </QuickHoverTooltip>
                  <QuickHoverTooltip text="Transfer between accounts">
                    <button type="button" className={draft.entryType === 'transfer' ? 'is-active is-transfer' : ''} aria-label="Transfer between accounts" aria-pressed={draft.entryType === 'transfer'} onClick={() => updateDraft(draft.clientID, { entryType: 'transfer', direction: 'out', taxRate: 0 })}><ArrowRightLeft size={16} /></button>
                  </QuickHoverTooltip>
                </div>
              </div>
              {destination ? (
                <>
                  <div className="cash-flow-field cash-flow-period-counterparty cash-flow-period-transfer-from">
                    <span className="cash-flow-label-with-help">From account · tag <HelpTooltip text={TAG_FIELD_HELP} ariaLabel="Source tag help" width={330} /></span>
                    <div className="cash-flow-account-control">
                      <AppSelect ariaLabel={`Movement ${index + 1} source account`} value={draft.account} onChange={account => updateEndpoint(draft, 'source', { account })} options={accountSelectOptions} placeholder="Account" searchable searchPlaceholder="Find account…" width="100%" dropdownWidth={240} height="36px" textAlign="left" />
                      <AppSelect ariaLabel={`Movement ${index + 1} source tag`} value={draft.tag || NO_TAG_OPTION} onChange={tag => updateEndpoint(draft, 'source', { tag: tag === NO_TAG_OPTION ? '' : tag })} options={source.tags} placeholder={NO_TAG_OPTION} searchable searchPlaceholder="Find tag…" width="100%" dropdownWidth={220} height="36px" textAlign="left" />
                    </div>
                  </div>
                  <div className="cash-flow-field cash-flow-period-amount">
                    <span>Sent</span>
                    <div className="cash-flow-amount-control">
                      <AmountInput value={draft.amount} onChange={amount => updateDraft(draft.clientID, { amount })} maximumFractionDigits={8} required ariaLabel={`Movement ${index + 1} sent amount`} />
                      <AppSelect id={`flow-${draft.clientID}-sent-currency`} name={`flow-${draft.clientID}-sent-currency`} ariaLabel={`Movement ${index + 1} sent currency`} value={draft.currency} onChange={currency => updateDraft(draft.clientID, { currency })} options={source.currencies} placeholder="Currency" searchable={source.searchCurrencies} searchPlaceholder="Find currency…" width="100%" dropdownWidth={180} height="36px" textAlign="left" />
                    </div>
                  </div>
                  <div className="cash-flow-field cash-flow-period-destination">
                    <span className="cash-flow-label-with-help">To account · tag <HelpTooltip text={TAG_FIELD_HELP} ariaLabel="Destination tag help" width={330} /></span>
                    <div className="cash-flow-account-control">
                      <AppSelect ariaLabel={`Movement ${index + 1} destination account`} value={draft.toAccount} onChange={account => updateEndpoint(draft, 'destination', { account })} options={accountSelectOptions} placeholder="Account" searchable searchPlaceholder="Find account…" width="100%" dropdownWidth={240} height="36px" textAlign="left" />
                      <AppSelect ariaLabel={`Movement ${index + 1} destination tag`} value={draft.toTag || NO_TAG_OPTION} onChange={tag => updateEndpoint(draft, 'destination', { tag: tag === NO_TAG_OPTION ? '' : tag })} options={destination.tags} placeholder={NO_TAG_OPTION} searchable searchPlaceholder="Find tag…" width="100%" dropdownWidth={220} height="36px" textAlign="left" />
                    </div>
                  </div>
                  <div className="cash-flow-field cash-flow-period-received">
                    <span className="cash-flow-period-received-label">
                      Received
                      {!draft.id && (
                        <button
                          type="button"
                          className="cash-flow-transfer-copy-values"
                          onClick={() => updateDraft(draft.clientID, { toAmount: draft.amount, toCurrency: draft.currency })}
                          disabled={saving || String(draft.amount).trim() === '' || !draft.currency}
                          aria-label={`Use sent amount and currency for movement ${index + 1}`}
                          title="Use sent amount and currency"
                        >
                          <Copy size={10} /> Same
                        </button>
                      )}
                    </span>
                    <div className="cash-flow-amount-control">
                      <AmountInput value={draft.toAmount} onChange={toAmount => updateDraft(draft.clientID, { toAmount })} maximumFractionDigits={8} required ariaLabel={`Movement ${index + 1} received amount`} />
                      <AppSelect id={`flow-${draft.clientID}-received-currency`} name={`flow-${draft.clientID}-received-currency`} ariaLabel={`Movement ${index + 1} received currency`} value={draft.toCurrency} onChange={toCurrency => updateDraft(draft.clientID, { toCurrency })} options={destination.currencies} placeholder="Currency" searchable={destination.searchCurrencies} searchPlaceholder="Find currency…" width="100%" dropdownWidth={180} height="36px" textAlign="left" />
                    </div>
                  </div>
                </>
              ) : (
                <>
                  <div className="cash-flow-field cash-flow-period-counterparty">
                    <span>{draft.direction === 'in' ? 'From' : 'To'}</span>
                    <AppSelect ariaLabel={`Movement ${index + 1} ${draft.direction === 'in' ? 'from' : 'to'}`} value={draft.counterparty} onChange={counterparty => updateDraft(draft.clientID, { counterparty, taxRate: draft.direction === 'in' ? defaultTaxRate(counterparty) : 0 })} options={counterpartySelectOptions} placeholder={draft.direction === 'in' ? 'Source' : 'Recipient'} allowCustom searchPlaceholder="Find counterparty…" width="100%" dropdownWidth={260} height="36px" textAlign="left" />
                  </div>
                  <div className="cash-flow-field cash-flow-period-account">
                    <span className="cash-flow-label-with-help">Own account · tag <HelpTooltip text={TAG_FIELD_HELP} ariaLabel="Own account and tag help" width={330} /></span>
                    <div className="cash-flow-account-control">
                      <AppSelect ariaLabel={`Movement ${index + 1} own account`} value={draft.account || NO_ACCOUNT_OPTION} onChange={account => updateEndpoint(draft, 'source', { account: account === NO_ACCOUNT_OPTION ? '' : account })} options={ownAccountSelectOptions} placeholder={NO_ACCOUNT_OPTION} searchable searchPlaceholder="Find account…" width="100%" dropdownWidth={240} height="36px" textAlign="left" />
                      <AppSelect ariaLabel={`Movement ${index + 1} tag`} value={draft.tag || NO_TAG_OPTION} onChange={tag => updateEndpoint(draft, 'source', { tag: tag === NO_TAG_OPTION ? '' : tag })} options={source.tags} placeholder={NO_TAG_OPTION} searchable searchPlaceholder="Find tag…" width="100%" dropdownWidth={220} height="36px" textAlign="left" />
                    </div>
                  </div>
                  <div className="cash-flow-field cash-flow-period-amount">
                    <span>{draft.direction === 'in' && Number(draft.taxRate) > 0 ? 'Gross amount' : 'Amount'}</span>
                    <div className="cash-flow-amount-control">
                      <AmountInput value={draft.amount} onChange={amount => updateDraft(draft.clientID, { amount })} maximumFractionDigits={8} required ariaLabel={`Movement ${index + 1} amount`} />
                      <AppSelect id={`flow-${draft.clientID}-currency`} name={`flow-${draft.clientID}-currency`} ariaLabel={`Movement ${index + 1} currency`} value={draft.currency} onChange={currency => updateDraft(draft.clientID, { currency })} options={source.currencies} placeholder="Currency" searchable={source.searchCurrencies} searchPlaceholder="Find currency…" width="100%" dropdownWidth={180} height="36px" textAlign="left" />
                    </div>
                  </div>
                  <div className="cash-flow-field cash-flow-period-tax">
                    <span className="cash-flow-period-tax-label">Tax {draft.direction === 'in' && Number(draft.taxRate) > 0 && Number(draft.amount) > 0 && <small>−{formatFlowNumber(Number(draft.amount) * Number(draft.taxRate) / 100)} {draft.currency}</small>}</span>
                    {draft.direction === 'in' ? <div className="cash-flow-tax-rate-control"><input id={`flow-${draft.clientID}-tax-rate`} name={`flow-${draft.clientID}-tax-rate`} className="input" type="number" min="0" max="100" step="0.01" aria-label={`Movement ${index + 1} tax rate`} value={draft.taxRate} onChange={event => updateDraft(draft.clientID, { taxRate: event.target.value })} /><span>%</span></div> : <div className="cash-flow-tax-disabled">—</div>}
                  </div>
                  <div className="cash-flow-field cash-flow-period-category">
                    <span>Category</span>
                    <AppSelect ariaLabel={`Movement ${index + 1} category`} value={draft.category || NO_CATEGORY_OPTION} onChange={category => updateDraft(draft.clientID, { category: category === NO_CATEGORY_OPTION ? '' : category })} options={categorySelectOptions} placeholder={NO_CATEGORY_OPTION} allowCustom searchPlaceholder="Find category…" width="100%" dropdownWidth={220} height="36px" textAlign="left" />
                  </div>
                </>
              )}
              <div className="cash-flow-field cash-flow-period-comment">
                <span>Comment</span>
                <QuickHoverTooltip text={draft.comment}>
                  <button
                    type="button"
                    className={`cash-flow-comment-button${draft.comment ? ' has-comment' : ''}`}
                    onClick={() => setCommentEditor({ clientID: draft.clientID, text: draft.comment })}
                    aria-label={draft.comment ? 'Edit comment' : 'Add comment'}
                  >
                    <MessageSquare size={16} />
                    <span>{draft.comment || 'Add note'}</span>
                  </button>
                </QuickHoverTooltip>
              </div>
              <div className="cash-flow-period-row-actions">
                <button type="button" className="btn" onClick={() => copyDraft(draft)} disabled={saving} title="Copy movement" aria-label={`Copy movement ${index + 1}`}><Copy size={16} /></button>
                <button type="button" className="btn btn-danger" onClick={() => setDrafts(current => current.filter(item => item.clientID !== draft.clientID))} disabled={saving} title="Remove movement" aria-label={`Remove movement ${index + 1}`}><Trash2 size={16} /></button>
              </div>
            </div>
          ))}
        </div>

        {(validationError || error) && <div className="cash-flow-period-error">{validationError || error}</div>}
        <div className="cash-flow-period-footer">
          <button type="button" className="btn" onClick={requestClose} disabled={saving}>Cancel</button>
          <button type="submit" className="btn btn-primary" disabled={saving}>
            {saving ? <Spinner label="Saving Cash Flow period" size={16} /> : <Save size={16} />} Save period
          </button>
        </div>
      </>
    );
  };

  const modal = (
    <div className="cash-flow-modal-backdrop" data-hotkeys-guard="true" onMouseDown={event => {
      if (!snapshotChanges && event.target === event.currentTarget) requestClose();
    }}>
      <form
        className={snapshotChanges ? 'glass-panel cash-flow-import-modal flow-snapshot-modal' : 'glass-panel cash-flow-period-modal'}
        role="dialog"
        aria-modal="true"
        aria-labelledby={snapshotChanges ? 'flow-snapshot-title' : 'cash-flow-period-title'}
        onSubmit={submit}
      >
        {snapshotChanges ? (
          <FlowSnapshotReview
            changes={snapshotChanges}
            flowMonth={month}
            initialTargetMonth={snapshotReview?.targetMonth}
            draft={snapshotDraft}
            onBack={backFromSnapshot}
            onClose={onClose}
          />
        ) : renderEditor()}
      </form>
    </div>
  );

  return (
    <>
      {createPortal(modal, document.body)}
      {commentEditor && !snapshotChanges && (
        <CommentModal
          title="Movement comment"
          description="Enter saves · Shift+Enter adds a new line · Esc closes"
          text={commentEditor.text}
          onChange={text => setCommentEditor({ ...commentEditor, text })}
          onClose={() => setCommentEditor(null)}
          onSave={() => {
            updateDraft(commentEditor.clientID, { comment: commentEditor.text });
            setCommentEditor(null);
          }}
          placeholder="Context for this movement"
          saveLabel="Save comment"
        />
      )}
    </>
  );
}
