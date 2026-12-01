import { useEffect, useState, useRef, useMemo } from 'react';
import { useParams, useNavigate, useLocation } from 'react-router-dom';
import { v4 as uuidv4 } from 'uuid';
import { API_URL } from '../types';
import type { BalanceDraft, FlowEntry, SnapshotData, SnapshotDraftData } from '../types';
import { DraftRestoreBanner } from './components/DraftRestoreBanner';
import { ConfirmLeaveModal } from './components/ConfirmLeaveModal';
import { OrganizationsEditor } from './components/OrganizationsEditor';
import { PageLoader } from './components/PageLoader';
import { PeriodRatesPanel } from './components/PeriodRatesPanel';
import { SnapshotCommentModal } from './components/SnapshotCommentModal';
import type { ActiveSnapshotComment } from './components/SnapshotCommentModal';
import { SnapshotEditorHeader } from './components/SnapshotEditorHeader';
import { FlowPeriodModal } from './components/FlowPeriodModal';
import type { FlowPeriodDraft } from '../lib/cashFlow';
import { useSnapshotDraft } from './hooks/useSnapshotDraft';
import { stripCommentsFromSnapshot, useSnapshotEditorData } from './hooks/useSnapshotEditorData';
import { useEscapeToDashboard } from '../hooks/useEscapeToDashboard';
import { copyFlowPeriodEntries, serializeFlowPeriodEntries } from '../lib/cashFlow';
import { applySnapshotBalanceAmounts, newFlowSnapshotChanges, type FlowSnapshotReviewState } from '../lib/flowSnapshot';
import { fetchLatestCurrencyRates } from '../lib/exchangeRates';
import { normalizeRates } from '../lib/finance';
import { normalizeSnapshotAmounts } from '../lib/snapshotAmounts';
import { removeSnapshotDraft } from '../lib/snapshotDraftStorage';
import {
  UNSAVED_NAVIGATION_REQUEST_EVENT,
  type UnsavedNavigationRequestDetail
} from '../lib/unsavedNavigation';

const previousMonth = (month: string) => {
  const [year, monthNumber] = month.split('-').map(Number);
  if (!year || !monthNumber) return '';
  const date = new Date(year, monthNumber - 2, 1);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
};

export default function SnapshotEdit() {
  const { month, sourceMonth } = useParams<{ month?: string; sourceMonth?: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const restoreDraftOnOpen = Boolean((location.state as { restoreDraft?: boolean } | null)?.restoreDraft);

  const isNew = !month && !sourceMonth;
  const isCopy = !!sourceMonth;

  const {
    currentMonth,
    data,
    durationSeconds,
    latestSnapshot,
    loading,
    originalMonth,
    settings,
    settingsLoaded,
    setCurrentMonth,
    setData,
    setDurationSeconds
  } = useSnapshotEditorData({ isCopy, isNew, month, sourceMonth });

  const [activeDropdownOrgId, setActiveDropdownOrgId] = useState<string | null>(null);

  const [activeComment, setActiveComment] = useState<ActiveSnapshotComment | null>(null);

  const [fetchingRates, setFetchingRates] = useState<'latest' | 'periodStart' | null>(null);
  const [showLeaveConfirm, setShowLeaveConfirm] = useState(false);
  const [pendingNavigation, setPendingNavigation] = useState<string | null>(null);
  const [newBalances, setNewBalances] = useState<Array<{ orgId: string; index: number }>>([]);
  const [recentlyAddedOrgId, setRecentlyAddedOrgId] = useState<string | null>(null);
  const [cashFlowEditor, setCashFlowEditor] = useState<{
    month: string;
    entries: FlowEntry[];
    previousEntries: ReturnType<typeof copyFlowPeriodEntries>;
    snapshotReview?: FlowSnapshotReviewState;
  } | null>(null);
  const [cashFlowLoading, setCashFlowLoading] = useState(false);
  const [cashFlowSaving, setCashFlowSaving] = useState(false);
  const [cashFlowError, setCashFlowError] = useState('');

  const orgRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const addOrganizationFocusTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [initialDataHash, setInitialDataHash] = useState('');
  const [draftBaseline, setDraftBaseline] = useState<{ data: SnapshotDraftData; currentMonth: string } | null>(null);
  const draftKey = isCopy ? `finn_draft_copy_${sourceMonth}` : `finn_draft_${month || 'new'}`;

  const isDirty = useMemo(() => {
    if (!initialDataHash) return false;
    return initialDataHash !== JSON.stringify({ data, currentMonth });
  }, [data, currentMonth, initialDataHash]);

  const { draftToRestore, setDraftToRestore, discardDraft } = useSnapshotDraft({
    draftKey,
    isDirty,
    data,
    currentMonth,
    durationSeconds,
    isNew: isNew || isCopy,
    baseline: draftBaseline
  });

  useEscapeToDashboard({
    blocked: !!activeComment || !!cashFlowEditor || cashFlowLoading || showLeaveConfirm,
    confirmWhen: isDirty,
    confirmMessage: 'This snapshot has unsaved changes. Leave without saving?',
    onConfirmRequired: () => setShowLeaveConfirm(true)
  });

  useEffect(() => {
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      if (isDirty) {
        e.preventDefault();
        e.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [isDirty]);

  useEffect(() => {
    const handleInternalLinkClick = (event: MouseEvent) => {
      if (!isDirty || showLeaveConfirm || event.defaultPrevented || event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;

      const anchor = (event.target as Element | null)?.closest('a[href]') as HTMLAnchorElement | null;
      if (!anchor || anchor.target === '_blank') return;

      const url = new URL(anchor.href, window.location.href);
      if (url.origin !== window.location.origin || !url.hash.startsWith('#/')) return;

      event.preventDefault();
      event.stopPropagation();
      setPendingNavigation(url.hash.slice(1));
      setShowLeaveConfirm(true);
    };

    document.addEventListener('click', handleInternalLinkClick, true);
    return () => document.removeEventListener('click', handleInternalLinkClick, true);
  }, [isDirty, showLeaveConfirm]);

  useEffect(() => {
    const handleNavigationRequest = (event: Event) => {
      const route = (event as CustomEvent<UnsavedNavigationRequestDetail>).detail?.route;
      if (!route) return;
      setPendingNavigation(route);
      setShowLeaveConfirm(true);
    };

    window.addEventListener(UNSAVED_NAVIGATION_REQUEST_EVENT, handleNavigationRequest);
    return () => window.removeEventListener(UNSAVED_NAVIGATION_REQUEST_EVENT, handleNavigationRequest);
  }, []);

  useEffect(() => () => {
    if (addOrganizationFocusTimer.current) clearTimeout(addOrganizationFocusTimer.current);
  }, []);

  const handleRestoreDraft = () => {
    if (draftToRestore) {
      setNewBalances([]);
      setData(draftToRestore.data);
      setCurrentMonth(draftToRestore.currentMonth);
      setDurationSeconds(draftToRestore.durationSeconds || 0);
      setDraftToRestore(null);
    }
  };

  useEffect(() => {
    if (loading || !initialDataHash || !restoreDraftOnOpen) return;

    if (draftToRestore) {
      setData(draftToRestore.data);
      setCurrentMonth(draftToRestore.currentMonth);
      setDurationSeconds(draftToRestore.durationSeconds || 0);
      setDraftToRestore(null);
    }

    navigate(`${location.pathname}${location.search}`, { replace: true, state: null });
  }, [
    draftToRestore,
    initialDataHash,
    loading,
    location.pathname,
    location.search,
    navigate,
    restoreDraftOnOpen,
    setCurrentMonth,
    setData,
    setDraftToRestore,
    setDurationSeconds
  ]);

  const handleDiscardDraft = () => {
    if (confirm('Are you sure you want to discard this draft? This cannot be undone.')) {
      discardDraft();
    }
  };

  const leaveEditor = (removeDraft: boolean) => {
    const target = pendingNavigation || '/';
    if (removeDraft) discardDraft();
    setShowLeaveConfirm(false);
    setPendingNavigation(null);
    navigate(target);
  };

  useEffect(() => {
    if (loading) return;

    const interval = setInterval(() => {
      if (!document.hidden) {
        setDurationSeconds(prev => prev + 1);
      }
    }, 1000);

    return () => clearInterval(interval);
  }, [loading, setDurationSeconds]);

  useEffect(() => {
    setInitialDataHash('');
    setDraftBaseline(null);
  }, [draftKey]);

  useEffect(() => {
    if (!loading && settingsLoaded && !initialDataHash) {
      const timer = setTimeout(() => {
        const baseline = { data, currentMonth };
        setDraftBaseline(baseline);
        setInitialDataHash(JSON.stringify(baseline));
      }, 50);
      return () => clearTimeout(timer);
    }
  }, [loading, settingsLoaded, data, currentMonth, initialDataHash]);

  useEffect(() => {
    if (!loading && data.organizations.length > 0) {
      const params = new URLSearchParams(location.search);
      const focusOrgName = params.get('focusOrg');
      if (focusOrgName) {
        const org = data.organizations.find(o => o.name.toLowerCase() === focusOrgName.toLowerCase());
        if (org && orgRefs.current[org.id]) {
          setTimeout(() => {
            orgRefs.current[org.id]?.scrollIntoView({ behavior: 'smooth', block: 'center' });
            const selectEl = orgRefs.current[org.id]?.querySelector('select');
            if (selectEl) selectEl.focus();
          }, 300);
        }
      }
    }
  }, [loading, data.organizations, location.search]);

  useEffect(() => {
    if (settings.currencies.length > 0) {
      setData(prev => {
        let changed = false;
        const newRates = { ...prev.rates };
        const base = settings.baseCurrency || 'RUB';
        settings.currencies.forEach(c => {
          if (newRates[c] === undefined) {
            newRates[c] = c === base ? 1 : 0;
            changed = true;
          }
        });
        if (changed) {
          return { ...prev, rates: newRates };
        }
        return prev;
      });
    }
  }, [settings.currencies, settings.baseCurrency, setData]);

  const completeSave = () => {
    removeSnapshotDraft(draftKey);
    navigate('/');
  };

  const openCashFlowEditor = async () => {
    if (cashFlowLoading || !currentMonth) return;
    setCashFlowLoading(true);
    setCashFlowError('');
    try {
      const response = await fetch(`${API_URL}/flows`);
      if (!response.ok) throw new Error('Could not load Cash Flow.');
      const entries = (await response.json() as FlowEntry[] || []).map(entry => ({
        ...entry,
        entryType: entry.entryType || 'external' as const,
        account: entry.account || '',
        taxRate: entry.taxRate || 0,
        toAccount: entry.toAccount || '',
        toCurrency: entry.toCurrency || '',
        toAmount: entry.toAmount || 0
      }));
      setCashFlowEditor({
        month: currentMonth,
        entries: entries
          .filter(entry => entry.month === currentMonth)
          .sort((left, right) => right.id - left.id),
        previousEntries: copyFlowPeriodEntries(entries, previousMonth(currentMonth))
      });
    } catch (error) {
      window.alert(error instanceof Error ? error.message : 'Could not load Cash Flow.');
    } finally {
      setCashFlowLoading(false);
    }
  };

  const saveCashFlowPeriod = async (drafts: FlowPeriodDraft[]) => {
    if (!cashFlowEditor || cashFlowSaving) return;
    setCashFlowSaving(true);
    setCashFlowError('');
    try {
      const reviewEnabled = settings.cashFlow?.enabled && settings.cashFlow.applyToSnapshot !== false;
      const response = await fetch(`${API_URL}/flows/months/${cashFlowEditor.month}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          entries: serializeFlowPeriodEntries(drafts)
        })
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => null) as { error?: string } | null;
        throw new Error(payload?.error || 'Could not save the Cash Flow period.');
      }
      const saved = await response.json() as FlowEntry[];
      const changes = reviewEnabled
        ? newFlowSnapshotChanges(saved, drafts, cashFlowEditor.snapshotReview?.changes) : [];
      setCashFlowEditor(changes.length ? {
        ...cashFlowEditor,
        entries: saved,
        snapshotReview: { changes, targetMonth: cashFlowEditor.snapshotReview?.targetMonth, reviewing: true }
      } : null);
    } catch (error) {
      setCashFlowError(error instanceof Error ? error.message : 'Could not save the Cash Flow period.');
    } finally {
      setCashFlowSaving(false);
    }
  };

  const handleSave = () => {
    const organizationNames = data.organizations
      .map(org => org.name.trim().toLocaleLowerCase())
      .filter(Boolean);
    const duplicateOrganizationNames = Array.from(new Set(
      organizationNames.filter((name, index) => organizationNames.indexOf(name) !== index)
    ));

    if (duplicateOrganizationNames.length > 0) {
      const displayNames = duplicateOrganizationNames.map(name => (
        data.organizations.find(org => org.name.trim().toLocaleLowerCase() === name)?.name.trim() || name
      ));
      alert(`Each organization can only be added once. Remove or rename the duplicate: ${displayNames.join(', ')}.`);
      return;
    }

    const { organizations: normalizedOrganizations, uncalculatedAmounts } = normalizeSnapshotAmounts(data.organizations);

    if (uncalculatedAmounts.length > 0) {
      const details = uncalculatedAmounts
        .map(item => `• ${item.organization || 'Unnamed organization'}${item.currency ? ` (${item.currency})` : ''}: "${item.value}"`)
        .join('\n');
      alert(`⚠️ Save Error!\n\nThese amounts are not valid numbers and would be saved as 0:\n\n${details}\n\nPlease fix them and save again.`);
      return;
    }

    const usedCurrencies = new Set<string>();

    normalizedOrganizations.forEach(org => {
      org.balances.forEach(b => {
        if (b.amount !== 0 && b.currency) {
          usedCurrencies.add(b.currency);
        }
      });
    });

    const baseCur = settings.baseCurrency || 'RUB';
    const normalizedRates = normalizeRates(data.rates, baseCur);
    const missingRates: string[] = [];

    usedCurrencies.forEach(curr => {
      const rate = normalizedRates[curr];
      if (!Number.isFinite(rate) || rate <= 0) {
        missingRates.push(curr);
      }
    });

    if (missingRates.length > 0) {
      alert(`⚠️ Save Error!\n\nYou have balances in ${missingRates.join(', ')}, but their exchange rates are missing.\n\nPlease enter a rate > 0 to calculate totals correctly.`);
      return;
    }

    const isEditing = !isNew && !isCopy;

    const snapshotData: SnapshotData = {
      ...data,
      rates: normalizedRates,
      organizations: normalizedOrganizations.map(org => {
        if (org.country) return org;
        const configured = settings.organizations.find(organization => (
          organization.name.trim().toLocaleLowerCase() === org.name.trim().toLocaleLowerCase()
        ));
        return { ...org, country: configured?.country };
      })
    };
    const requestBody = JSON.stringify({ month: currentMonth, data: JSON.stringify(snapshotData), duration_seconds: durationSeconds });

    if (!isEditing) {
      const createSnapshot = () => {
        fetch(`${API_URL}/snapshots`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: requestBody
        })
          .then(res => {
            if (res.ok) completeSave();
            else if (res.status === 409) {
              alert(`A snapshot for "${currentMonth}" already exists. Change the month or use Edit instead.`);
            } else {
              alert('Failed to save');
            }
          });
      };

      const overwriteSnapshot = () => {
        fetch(`${API_URL}/snapshots/${currentMonth}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: requestBody
        })
          .then(res => {
            if (res.ok) completeSave();
            else alert('Failed to overwrite snapshot');
          });
      };

      fetch(`${API_URL}/snapshots/${currentMonth}`)
        .then(res => {
          if (res.ok) {
            const typed = window.prompt(
              `A snapshot for "${currentMonth}" already exists.\n\nTo overwrite it, type the month name (${currentMonth}):`
            );
            if (typed === currentMonth) overwriteSnapshot();
            else if (typed !== null) alert('Month name did not match. Overwrite cancelled.');
          } else {
            createSnapshot();
          }
        })
        .catch(() => createSnapshot());
      return;
    }

    if (currentMonth !== originalMonth) {
      fetch(`${API_URL}/snapshots/${originalMonth}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: requestBody
      })
        .then(res => {
          if (res.status === 409) {
            alert(`A snapshot for "${currentMonth}" already exists. Please choose a different month.`);
          } else if (res.ok) {
            completeSave();
          } else {
            alert('Failed to save');
          }
        });
    } else {
      fetch(`${API_URL}/snapshots/${originalMonth}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: requestBody
      })
        .then(res => {
          if (res.ok) completeSave();
          else alert('Failed to save');
        });
    }
  };

  const applyFetchedRates = (fetchedRates: Record<string, number>) => {
    const normalizedRates = Object.fromEntries(
      Object.entries(fetchedRates).map(([currency, rate]) => [currency.toUpperCase(), rate])
    );
    const base = (settings.baseCurrency || 'RUB').toUpperCase();
    const autoFetchList = new Set((settings.autoFetchCurrencies || []).map(currency => currency.toUpperCase()));

    setData(prev => {
      const newRates = { ...prev.rates };

      Object.keys(newRates).forEach(currency => {
        if (currency.toUpperCase() === base || !autoFetchList.has(currency.toUpperCase())) return;

        const sourceCurrency = currency === 'USDT' && !normalizedRates.USDT ? 'USD' : currency;
        const fetchedRate = normalizedRates[sourceCurrency];

        if (Number.isFinite(fetchedRate) && fetchedRate > 0) {
          newRates[currency] = 1 / fetchedRate;
        }
      });

      newRates[base] = 1;

      return { ...prev, rates: newRates };
    });
  };

  const fetchLatestRates = async () => {
    setFetchingRates('latest');
    const base = (settings.baseCurrency || 'RUB').toLowerCase();

    try {
      const rates = await fetchLatestCurrencyRates(base);
      applyFetchedRates(rates);
    } catch (error) {
      console.error(error);
      alert('Failed to fetch latest rates');
    } finally {
      setFetchingRates(null);
    }
  };

  const fetchPeriodStartRates = async () => {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(currentMonth)) {
      alert('Enter a valid period in YYYY-MM format first.');
      return;
    }

    const date = `${currentMonth}-01`;
    const base = (settings.baseCurrency || 'RUB').toLowerCase();
    const urls = [
      `https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@${date}/v1/currencies/${base}.json`,
      `https://${date}.currency-api.pages.dev/v1/currencies/${base}.json`
    ];

    setFetchingRates('periodStart');

    try {
      let lastError: unknown;

      for (const url of urls) {
        try {
          const response = await fetch(url);
          if (!response.ok) throw new Error(`Exchange rate request failed with status ${response.status}`);

          const responseData: Record<string, unknown> = await response.json();
          const rates = responseData[base];
          if (!rates || typeof rates !== 'object' || Array.isArray(rates)) {
            throw new Error('Exchange rate response does not contain rates');
          }

          applyFetchedRates(rates as Record<string, number>);
          return;
        } catch (error) {
          lastError = error;
        }
      }

      throw lastError || new Error('All exchange rate sources failed');
    } catch (error) {
      console.error(error);
      alert(`Failed to fetch rates for ${date}`);
    } finally {
      setFetchingRates(null);
    }
  };

  const copyFromPrevious = () => {
    if (latestSnapshot) {
      setNewBalances([]);
      const cleanData = stripCommentsFromSnapshot(latestSnapshot);
      const organizations = cleanData.organizations
        .filter(org => {
          const configured = settings.organizations.find(organization => (
            organization.name.trim().toLocaleLowerCase() === org.name.trim().toLocaleLowerCase()
          ));
          return !configured?.archivedAt;
        })
        .map(org => {
          const configured = settings.organizations.find(organization => (
            organization.name.trim().toLocaleLowerCase() === org.name.trim().toLocaleLowerCase()
          ));
          return { ...org, country: configured?.country || org.country };
        });
      setData({ ...data, organizations });
    }
  };

  const fillFromSettings = () => {
    setNewBalances([]);
    const uniqueOrganizations = settings.organizations.filter((organization, index, organizations) => (
      !organization.archivedAt
      && organizations.findIndex(candidate => !candidate.archivedAt && candidate.name.trim().toLocaleLowerCase() === organization.name.trim().toLocaleLowerCase()) === index
    ));
    setData({
      ...data,
      organizations: uniqueOrganizations.map(organization => ({
        id: uuidv4(),
        name: organization.name,
        country: organization.country,
        balances: [{ currency: settings.baseCurrency || 'RUB', amount: 0, comment: '', tags: [] }]
      }))
    });
  };

  const addOrganization = () => {
    const selectedOrganizationNames = new Set(
      data.organizations.map(organization => organization.name.trim().toLocaleLowerCase()).filter(Boolean)
    );
    const nextOrganization = settings.organizations.find((organization, index, organizations) => {
      const normalizedName = organization.name.trim().toLocaleLowerCase();
      const isFirstActiveOccurrence = organizations.findIndex(candidate => (
        !candidate.archivedAt
        && candidate.name.trim().toLocaleLowerCase() === normalizedName
      )) === index;
      return !organization.archivedAt && isFirstActiveOccurrence && !selectedOrganizationNames.has(normalizedName);
    });
    if (!nextOrganization) return;

    const id = uuidv4();
    setData(prev => ({
      ...prev,
      organizations: [...prev.organizations, {
        id,
        name: nextOrganization.name,
        country: nextOrganization.country,
        balances: []
      }]
    }));
    setRecentlyAddedOrgId(id);

    if (addOrganizationFocusTimer.current) clearTimeout(addOrganizationFocusTimer.current);
    addOrganizationFocusTimer.current = setTimeout(() => {
      const card = orgRefs.current[id];
      card
        ?.querySelector<HTMLButtonElement>('.snapshot-add-balance')
        ?.focus({ preventScroll: true });
      addOrganizationFocusTimer.current = null;
    }, 350);
  };

  const updateOrganizationField = (id: string, field: 'name' | 'comment', value: string) => {
    setData({
      ...data,
      organizations: data.organizations.map(o => {
        if (o.id !== id) return o;
        if (field !== 'name') return { ...o, [field]: value };
        const configured = settings.organizations.find(organization => (
          !organization.archivedAt
          && organization.name.trim().toLocaleLowerCase() === value.trim().toLocaleLowerCase()
        ));
        return { ...o, name: value, country: configured?.country };
      })
    });
  };

  const removeOrganization = (id: string) => {
    if (confirm('Remove this organization?')) {
      setNewBalances(current => current.filter(balance => balance.orgId !== id));
      setData({
        ...data,
        organizations: data.organizations.filter(o => o.id !== id)
      });
    }
  };

  const addBalance = (orgId: string) => {
    const organization = data.organizations.find(candidate => candidate.id === orgId);
    if (!organization) return;
    const index = organization.balances.length;
    setNewBalances(current => [...current, { orgId, index }]);

    setData({
      ...data,
      organizations: data.organizations.map(o => {
        if (o.id === orgId) {
          return {
            ...o,
            balances: [...o.balances, { currency: settings.baseCurrency || 'RUB', amount: 0, comment: '', tags: [] }]
          };
        }
        return o;
      })
    });
  };

  const updateBalance = (orgId: string, index: number, field: keyof BalanceDraft, value: any) => {
    setData({
      ...data,
      organizations: data.organizations.map(o => {
        if (o.id === orgId) {
          const newBalances = [...o.balances];
          newBalances[index] = { ...newBalances[index], [field]: value };
          return { ...o, balances: newBalances };
        }
        return o;
      })
    });
  };

  const removeBalance = (orgId: string, index: number) => {
    const org = data.organizations.find(o => o.id === orgId);
    if (!org) return;

    const balance = org.balances[index];
    if (balance && balance.amount !== 0 && balance.amount !== '') {
      if (!confirm('This balance is not empty. Are you sure you want to delete it?')) {
        return;
      }
    }

    setData({
      ...data,
      organizations: data.organizations.map(o => {
        if (o.id === orgId) {
          const newBalances = [...o.balances];
          newBalances.splice(index, 1);
          return { ...o, balances: newBalances };
        }
        return o;
      })
    });
    setNewBalances(current => current.flatMap(balance => {
      if (balance.orgId !== orgId) return [balance];
      if (balance.index === index) return [];
      return [{ ...balance, index: balance.index > index ? balance.index - 1 : balance.index }];
    }));
  };

  const updateRate = (currency: string, value: string | number) => {
    setData({
      ...data,
      rates: { ...data.rates, [currency]: value }
    });
  };

  const addRate = () => {
    const curr = prompt('Currency code (e.g. USDT):');
    const currency = curr?.trim().toUpperCase();
    if (currency) {
      const baseCurrency = (settings.baseCurrency || 'RUB').toUpperCase();
      setData({
        ...data,
        rates: { ...data.rates, [currency]: currency === baseCurrency ? 1 : 0 }
      });
    }
  };

  const saveComment = () => {
    if (!activeComment) return;
    const { type, text, orgId, index } = activeComment;

    if (type === 'month') {
      setData(prev => ({ ...prev, comment: text }));
    } else if (type === 'org' && orgId) {
      updateOrganizationField(orgId, 'comment', text);
    } else if (type === 'balance' && orgId && index !== undefined) {
      updateBalance(orgId, index, 'comment', text);
    }
    setActiveComment(null);
  };

  const handleCloseComment = () => {
    if (activeComment && activeComment.text !== activeComment.initialText) {
      if (confirm('You have unsaved changes. Do you want to save them?')) {
        saveComment();
        return;
      }
    }
    setActiveComment(null);
  };

  if (loading || restoreDraftOnOpen) {
    return <PageLoader label={restoreDraftOnOpen ? 'Restoring draft' : 'Loading snapshot'} />;
  }

  return (
    <div className="snapshot-editor-page" data-unsaved-changes={isDirty ? 'true' : undefined}>
      {draftToRestore && (
        <DraftRestoreBanner
          draftTimestamp={draftToRestore.timestamp}
          onRestore={handleRestoreDraft}
          onDiscard={handleDiscardDraft}
        />
      )}
      <style>{`
        input[type="number"]::-webkit-outer-spin-button,
        input[type="number"]::-webkit-inner-spin-button {
          -webkit-appearance: none;
          margin: 0;
        }
        input[type="number"] {
          -moz-appearance: textfield;
        }
      `}</style>

      <SnapshotEditorHeader
        title={isNew || isCopy ? 'New Snapshot' : `Edit Snapshot ${month}`}
        subtitle={isNew
          ? 'Create a monthly portfolio checkpoint'
          : isCopy
            ? 'Review the copied balances before saving'
            : 'Update balances, exchange rates and notes'}
        copySourceMonth={isCopy ? sourceMonth : undefined}
        cleanStateLabel={isNew || isCopy ? 'Ready' : 'Up to date'}
        durationSeconds={durationSeconds}
        hasMonthlyComment={!!data.comment}
        isDirty={isDirty}
        cashFlowEnabled={!!settings.cashFlow?.enabled}
        cashFlowLoading={cashFlowLoading}
        onOpenMonthlyComment={() => setActiveComment({ type: 'month', text: data.comment || '', initialText: data.comment || '', title: 'Monthly Note' })}
        onOpenCashFlow={() => void openCashFlowEditor()}
        onSave={handleSave}
      />

      {cashFlowEditor && (
        <FlowPeriodModal
          key={`snapshot-cash-flow-${cashFlowEditor.month}`}
          month={cashFlowEditor.month}
          entries={cashFlowEditor.entries}
          copyPreviousEntries={cashFlowEditor.previousEntries}
          balanceOrganizations={data.organizations}
          settings={settings}
          appendBlank={cashFlowEditor.entries.length === 0}
          lockMonth
          saving={cashFlowSaving}
          error={cashFlowError}
          snapshotReview={cashFlowEditor.snapshotReview}
          onBackFromSnapshot={snapshotReview => setCashFlowEditor(previous => previous && { ...previous, snapshotReview })}
          snapshotDraft={{
            organizations: data.organizations,
            onApply: amounts => setData(previous => ({
              ...previous,
              organizations: applySnapshotBalanceAmounts(previous.organizations, amounts)
            }))
          }}
          onMonthChange={() => undefined}
          onClose={() => {
            if (cashFlowSaving) return;
            setCashFlowEditor(null);
            setCashFlowError('');
          }}
          onSave={drafts => void saveCashFlowPeriod(drafts)}
        />
      )}

      <PeriodRatesPanel
        currentMonth={currentMonth}
        rates={data.rates}
        settings={settings}
        fetchingRates={fetchingRates}
        onAddRate={addRate}
        onFetchLatestRates={fetchLatestRates}
        onFetchPeriodStartRates={fetchPeriodStartRates}
        onMonthChange={setCurrentMonth}
        onRateChange={updateRate}
      />

      <OrganizationsEditor
        activeDropdownOrgId={activeDropdownOrgId}
        isNew={isNew}
        latestSnapshotAvailable={!!latestSnapshot}
        newBalances={newBalances}
        recentlyAddedOrgId={recentlyAddedOrgId}
        organizations={data.organizations}
        orgRefs={orgRefs}
        settings={settings}
        onActiveDropdownChange={setActiveDropdownOrgId}
        onAddBalance={addBalance}
        onAddOrganization={addOrganization}
        onCopyFromPrevious={copyFromPrevious}
        onFillFromSettings={fillFromSettings}
        onOpenComment={setActiveComment}
        onRemoveBalance={removeBalance}
        onRemoveOrganization={removeOrganization}
        onUpdateBalance={updateBalance}
        onUpdateOrganizationField={updateOrganizationField}
      />

      {activeComment && (
        <SnapshotCommentModal
          comment={activeComment}
          onChange={setActiveComment}
          onClose={handleCloseComment}
          onSave={saveComment}
        />
      )}

      {showLeaveConfirm && (
        <ConfirmLeaveModal
          message="This snapshot has unsaved changes. You can keep a draft for 90 days or discard it before leaving."
          onCancel={() => {
            setShowLeaveConfirm(false);
            setPendingNavigation(null);
          }}
          secondaryAction={{ label: 'Leave & keep draft', onClick: () => leaveEditor(false) }}
          confirmLabel="Discard & leave"
          onConfirm={() => leaveEditor(true)}
        />
      )}
    </div>
  );
}
