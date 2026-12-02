import { useEffect, useMemo } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { TrendingUp, Edit, Copy, Trash2, Calendar, MessageSquare, ArrowLeftRight, Clock, Plus } from 'lucide-react';
import { AreaChart, Area, Line, CartesianGrid, XAxis, YAxis, Tooltip, ResponsiveContainer, PieChart, Pie, Cell } from 'recharts';
import { API_URL } from '../types';
import type { ParsedSnapshot } from '../types';
import { useSettings } from '../hooks/useSettings';
import { useSnapshots } from '../hooks/useSnapshots';
import { useFlowEntries } from '../hooks/useFlowEntries';
import { useVisualPreferences } from '../hooks/useVisualPreferences';
import { DashboardNetWorthPanel } from './components/DashboardNetWorthPanel';
import type { NetWorthDelta } from './components/DashboardNetWorthPanel';
import { SnapshotDiffModal } from './components/SnapshotDiffModal';
import { SnapshotNotesModal } from './components/SnapshotNotesModal';
import { PageLoader } from './components/PageLoader';
import { GraphTooltip, SimpleGraphTooltip } from './components/graphs/GraphTooltip';
import { ScrollForMore } from './components/ScrollForMore';
import { SnapshotDraftsNotice } from './components/SnapshotDraftsNotice';
import { allocationColor } from '../lib/chartColors';
import { createOrganizationColorLookup } from '../lib/organizationSettings';
import { isTextInputTarget } from '../lib/hotkeys';
import { useHistoryEntryState } from '../lib/historyEntryState';
import { formatCompact, formatNumber, formatPercent, formatSigned, getDeltaColor, getMoneyDeltaColor } from '../lib/format';
import {
  calculateCurrencyTotals,
  calculateFlowDecomposition,
  calculateOrganizationTotal,
  calculateTotals,
  convertAmount,
  hasAnyComments
} from '../lib/finance';

const DASHBOARD_PIE_VISIBLE_ROWS = 6;

type DashboardModalState =
  | { type: 'notes'; month: string }
  | { type: 'diff'; currentMonth: string; previousMonth: string; scrollTop: number }
  | null;

type DashboardViewState = {
  modal: DashboardModalState;
  onlyChanges: boolean;
};

const INITIAL_DASHBOARD_VIEW_STATE: DashboardViewState = {
  modal: null,
  onlyChanges: true
};

const CustomTooltip = ({ active, payload, label, baseCurrency, secondaryCurrency }: any) => {
  if (!active || !payload || !payload.length) return null;

  const hasComment = payload[0]?.payload?.hasComment;
  const rows = [
    { name: 'BASE', currency: baseCurrency, color: '#10b981' },
    { name: 'SECONDARY', currency: secondaryCurrency, color: '#6366f1' }
  ].flatMap(series => {
    const item = payload.find((entry: any) => entry.name === series.name);
    if (!item || !series.currency) return [];
    return [{
      key: series.name,
      label: `Total ${series.currency}`,
      value: Number(item.value || 0).toLocaleString('en-US'),
      color: series.color,
      markerColor: series.color
    }];
  });

  return (
    <GraphTooltip
      title={label}
      titleValue={hasComment ? '📝 Click to view notes' : undefined}
      rows={rows}
      style={{ minWidth: '250px' }}
    />
  );
};

export default function Dashboard() {
  const { settings } = useSettings();
  const { netWorthCard, netWorthStrip } = useVisualPreferences();
  const baseCurrency = settings.baseCurrency || 'RUB';
  const { snapshots, setSnapshots, loading } = useSnapshots({ sort: 'asc', baseCurrency });
  const secondaryCurrency = settings.secondaryCurrency ?? 'USD';

  const [dashboardView, setDashboardView, persistDashboardView] = useHistoryEntryState(
    'dashboard',
    INITIAL_DASHBOARD_VIEW_STATE
  );
  const dashboardModal = dashboardView.modal;
  const activeViewNotes = dashboardModal?.type === 'notes'
    ? snapshots.find(snapshot => snapshot.month === dashboardModal.month) || null
    : null;
  const diffModalData = dashboardModal?.type === 'diff'
    ? {
        current: snapshots.find(snapshot => snapshot.month === dashboardModal.currentMonth) || null,
        previous: snapshots.find(snapshot => snapshot.month === dashboardModal.previousMonth) || null
      }
    : null;
  const onlyChanges = dashboardView.onlyChanges;
  const { entries: flowEntries } = useFlowEntries(Boolean(settings.cashFlow?.enabled && diffModalData));

  const navigate = useNavigate();
  const latestSnapshot = useMemo(() => snapshots.length > 0 ? snapshots[snapshots.length - 1] : null, [snapshots]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || isTextInputTarget(e.target)) return;

      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setDashboardView(previous => ({ ...previous, modal: null }));
        return;
      }

      if (activeViewNotes) {
        if (e.code === 'KeyE') {
          e.preventDefault();
          navigate(`/snapshot/${activeViewNotes.month}`);
        }
        return;
      }

      if (dashboardModal?.type === 'diff') {
        if (e.code === 'KeyD') {
          e.preventDefault();
          setDashboardView(previous => ({ ...previous, onlyChanges: !previous.onlyChanges }));
        }
        return;
      }

      if (e.code === 'KeyC' && latestSnapshot) {
        e.preventDefault();
        navigate(`/snapshot/copy/${latestSnapshot.month}`);
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [activeViewNotes, dashboardModal, latestSnapshot, navigate, setDashboardView]);

  const handleDelete = (month: string) => {
    const confirmText = prompt(`To delete this snapshot, type its name: ${month}`);
    if (confirmText === month) {
      fetch(`${API_URL}/snapshots/${month}`, { method: 'DELETE' })
        .then(res => res.json())
        .then(() => setSnapshots(prev => prev.filter(s => s.month !== month)))
        .catch(e => {
          console.error(e);
          alert('Failed to delete snapshot');
        });
    } else if (confirmText !== null) {
      alert('Name did not match. Deletion cancelled.');
    }
  };

  const chartData = useMemo(() => {
    const points = snapshots.map(s => {
      const totals = calculateTotals(s, baseCurrency, secondaryCurrency);
      return {
        name: s.month,
        BASE: Math.round(totals.totalBase),
        SECONDARY: Math.round(totals.totalSecondary),
        hasComment: hasAnyComments(s)
      };
    });
    return points;
  }, [snapshots, baseCurrency, secondaryCurrency]);

  const CommentDot = (props: any) => {
    const { cx, cy, index, payload } = props;
    if (payload && payload.hasComment) {
      return (
        <g key={cx} style={{ cursor: 'pointer', filter: 'drop-shadow(0 0 3px rgba(52, 211, 153, 0.34))' }}>
          <line
            x1={cx}
            y1={cy + 7}
            x2={cx}
            y2="calc(100% - 45px)"
            stroke="#34d399"
            strokeWidth={1}
            strokeDasharray="3 5"
            opacity={0.28}
          />
          <circle
            className="dashboard-comment-dot-halo"
            cx={cx}
            cy={cy}
            r={6.4}
            fill="none"
            stroke="rgba(110, 231, 183, 0.56)"
            strokeWidth={1}
          >
            <animate
              attributeName="r"
              values="6.4;11.5"
              dur="2.8s"
              begin={`${(Number(index || 0) % 5) * 0.42}s`}
              repeatCount="indefinite"
            />
            <animate
              attributeName="opacity"
              values="0.82;0"
              dur="2.8s"
              begin={`${(Number(index || 0) % 5) * 0.42}s`}
              repeatCount="indefinite"
            />
          </circle>
          <circle cx={cx} cy={cy} r={5.25} fill="var(--bg-color)" fillOpacity={0.96} stroke="#6ee7b7" strokeWidth={2.5} />
          <circle cx={cx} cy={cy} r={2.25} fill="#10b981" />
        </g>
      );
    }
    return <g />;
  };

  const handleChartClick = (state: any) => {
    if (state && state.activeLabel) {
      const clickedMonth = state.activeLabel;
      const snapshot = snapshots.find(s => s.month === clickedMonth);
      if (snapshot && hasAnyComments(snapshot)) {
        setDashboardView(previous => ({
          ...previous,
          modal: { type: 'notes', month: snapshot.month }
        }));
      }
    }
  };

  const showsNetWorthOverview = netWorthCard === 'split';

  const latestTotals = useMemo(
    () => latestSnapshot ? calculateTotals(latestSnapshot, baseCurrency, secondaryCurrency) : { totalBase: 0, totalSecondary: 0 },
    [latestSnapshot, baseCurrency, secondaryCurrency]
  );
  const latestYearAgoMonth = latestSnapshot
    ? `${Number(latestSnapshot.month.slice(0, 4)) - 1}${latestSnapshot.month.slice(4)}`
    : null;
  const latestYearAgoSnapshot = latestYearAgoMonth
    ? snapshots.find(snapshot => snapshot.month === latestYearAgoMonth) || null
    : null;
  const latestYearAgoTotals = useMemo(
    () => latestYearAgoSnapshot
      ? calculateTotals(latestYearAgoSnapshot, baseCurrency, secondaryCurrency)
      : null,
    [baseCurrency, latestYearAgoSnapshot, secondaryCurrency]
  );
  const previousTotals = useMemo(
    () => snapshots.length > 1
      ? calculateTotals(snapshots[snapshots.length - 2], baseCurrency, secondaryCurrency)
      : null,
    [snapshots, baseCurrency, secondaryCurrency]
  );

  const toDelta = (previousBase: number | undefined): NetWorthDelta | null => {
    if (previousBase === undefined) return null;
    const amount = latestTotals.totalBase - previousBase;
    return { amount, percent: previousBase ? (amount / previousBase) * 100 : 0 };
  };

  const hasSecondaryCurrency = Boolean(secondaryCurrency && secondaryCurrency !== baseCurrency);
  const monthDelta = toDelta(previousTotals?.totalBase);
  const yearDelta = toDelta(latestYearAgoTotals?.totalBase);
  const secondaryRate = hasSecondaryCurrency && latestSnapshot
    ? convertAmount(1, secondaryCurrency, baseCurrency, latestSnapshot.data.rates)
    : null;

  const configuredOrganizationColor = useMemo(() => createOrganizationColorLookup(settings.organizations), [settings.organizations]);
  const pieData = useMemo(() => {
    if (!latestSnapshot) return [];
    return latestSnapshot.data.organizations.map(org => {
      const orgTotalBase = calculateOrganizationTotal(org, latestSnapshot.data.rates, baseCurrency);
      return { name: org.name || 'Unnamed', value: Math.round(orgTotalBase), color: configuredOrganizationColor(org.name) };
    })
      .filter(item => item.value > 0)
      .sort((a, b) => b.value - a.value);
  }, [latestSnapshot, baseCurrency, configuredOrganizationColor]);

  const currencyAllocation = useMemo(() => {
    if (!latestSnapshot) return [];
    return Object.entries(calculateCurrencyTotals(latestSnapshot))
      .map(([currency, amount]) => ({
        name: currency,
        value: Math.round(convertAmount(amount, currency, baseCurrency, latestSnapshot.data.rates))
      }))
      .filter(item => item.value > 0)
      .sort((a, b) => b.value - a.value);
  }, [latestSnapshot, baseCurrency]);

  const netWorthFlow = useMemo(() => {
    if (!latestSnapshot || snapshots.length < 2) return null;
    const previous = snapshots[snapshots.length - 2];
    const { organicDelta, fxImpactDelta } = calculateFlowDecomposition(latestSnapshot, previous, baseCurrency);
    return {
      previousMonth: previous.month,
      previousTotal: calculateTotals(previous, baseCurrency, secondaryCurrency).totalBase,
      deposits: organicDelta,
      fxImpact: fxImpactDelta
    };
  }, [latestSnapshot, snapshots, baseCurrency, secondaryCurrency]);

  const netWorthHistory = useMemo(() => chartData.slice(1).map((point, index) => {
    const previousTotal = chartData[index].BASE;
    const delta = point.BASE - previousTotal;
    return {
      month: point.name,
      delta,
      percent: previousTotal ? (delta / previousTotal) * 100 : 0
    };
  }), [chartData]);

  const renderDiff = (current: number, previous: number | undefined) => {
    if (previous === undefined || previous === 0) return null;
    const diff = current - previous;
    if (Math.abs(diff) < 1) return null;
    const percent = (diff / previous) * 100;

    return (
      <div className="dashboard-value-diff" style={{ color: getDeltaColor(diff) }}>
        {formatSigned(diff)} ({formatPercent(percent, 1)})
      </div>
    );
  };

  const formatDuration = (seconds?: number) => {
    if (!seconds || seconds <= 0) return '0s';
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = seconds % 60;
    
    const parts = [];
    if (h > 0) parts.push(`${h}h`);
    if (m > 0) parts.push(`${m}m`);
    if (s > 0 || parts.length === 0) parts.push(`${s}s`);
    return parts.join(' ');
  };

  const currentYear = new Date().getFullYear().toString();

  const { groupsByYear, sortedYears, reversedSnapshots } = useMemo(() => {
    const groups: Record<string, ParsedSnapshot[]> = {};
    const reversed = [...snapshots].reverse();

    reversed.forEach(s => {
      const year = s.month.split('-')[0];
      if (!groups[year]) groups[year] = [];
      groups[year].push(s);
    });

    const sorted = Object.keys(groups).sort((a, b) => b.localeCompare(a));
    return { groupsByYear: groups, sortedYears: sorted, reversedSnapshots: reversed };
  }, [snapshots]);

  const handleOpenDiff = (currentSnapshot: ParsedSnapshot) => {
    const globalIndex = snapshots.findIndex(s => s.month === currentSnapshot.month);
    const previousSnapshot = globalIndex > 0 ? snapshots[globalIndex - 1] : null;
    setDashboardView(previous => ({
      ...previous,
      modal: {
        type: 'diff',
        currentMonth: currentSnapshot.month,
        previousMonth: previousSnapshot?.month || '',
        scrollTop: 0
      }
    }));
  };

  return (
    <div className="dashboard-page">
      <header className="dashboard-page-header">
        <div className="dashboard-page-title">
          <span className="dashboard-page-icon" aria-hidden="true"><TrendingUp size={21} /></span>
          <div>
            <div className="dashboard-page-title-row">
              <h2>Overview</h2>
              {latestSnapshot && (
                <span className="dashboard-latest-period"><Calendar size={12} /> {latestSnapshot.month}</span>
              )}
            </div>
            <p>Your portfolio history, allocation and latest recorded position.</p>
          </div>
        </div>
        <Link to="/snapshot/new" className="btn btn-primary" title="New Snapshot (N)">
          <Plus size={16} /> New Snapshot
        </Link>
      </header>

      <SnapshotDraftsNotice />

      {loading ? (
        <PageLoader label="Loading dashboard" />
      ) : snapshots.length === 0 ? (
        <section className="glass-panel dashboard-empty-state">
          <div className="dashboard-empty-state-icon" aria-hidden="true">
            <TrendingUp size={26} />
          </div>
          <div>
            <h3>Start your financial history</h3>
            <p>Click New Snapshot to record where you are today and begin tracking changes over time.</p>
          </div>
          <Link to="/snapshot/new" className="btn btn-primary" title="New Snapshot (N)">
            New Snapshot
          </Link>
          <span className="dashboard-empty-state-hint">You can also press N</span>
        </section>
      ) : (
        <>
          <div className={`dashboard-overview-grid${showsNetWorthOverview ? ' is-single' : ''}`}>
            <DashboardNetWorthPanel
              variant={netWorthCard}
              strip={netWorthStrip}
              data={{
                month: latestSnapshot?.month ?? '',
                baseCurrency,
                secondaryCurrency: hasSecondaryCurrency ? secondaryCurrency : null,
                totalBase: latestTotals.totalBase,
                totalSecondary: latestTotals.totalSecondary,
                secondaryRate,
                monthDelta,
                yearDelta,
                organizations: pieData,
                snapshots: snapshots.length,
                allocation: currencyAllocation,
                flow: netWorthFlow,
                history: netWorthHistory
              }}
            />

            {!showsNetWorthOverview && (
            <section className="glass-panel dashboard-pie-panel">
              <div className="dashboard-pie-content">
                <div className="dashboard-pie-chart">
                  <ResponsiveContainer width="100%" height="100%">
                    <PieChart>
                      <Pie data={pieData} cx="50%" cy="50%" innerRadius={32} outerRadius={47} paddingAngle={3} dataKey="value">
                        {pieData.map((entry, idx) => (
                          <Cell key={`cell-${idx}`} fill={entry.color ?? allocationColor(idx)} />
                        ))}
                      </Pie>
                      <Tooltip content={<SimpleGraphTooltip formatter={(value, _name, item) => [
                        `${Number(value).toLocaleString('en-US')} ${baseCurrency}`,
                        item.payload.name
                      ]} />} />
                    </PieChart>
                  </ResponsiveContainer>
                </div>

                <ScrollForMore
                  orientation="vertical"
                  rowGap={1}
                  rowHeight={16}
                  scrollContainerId="dashboard-pie-legend-scroll"
                  total={pieData.length}
                />

                <div className="dashboard-pie-legend">
                  <div
                    id="dashboard-pie-legend-scroll"
                    className="dashboard-pie-legend-scroll"
                    tabIndex={pieData.length > DASHBOARD_PIE_VISIBLE_ROWS ? 0 : undefined}
                    aria-label={pieData.length > DASHBOARD_PIE_VISIBLE_ROWS ? 'Organization allocation. Scroll for more organizations.' : 'Organization allocation'}
                  >
                    {pieData.map((entry, idx) => {
                      const percent = latestTotals.totalBase > 0 ? (entry.value / latestTotals.totalBase) * 100 : 0;
                      return (
                        <div key={entry.name} className="dashboard-pie-legend-row">
                          <span className="dashboard-pie-legend-marker" style={{ backgroundColor: entry.color ?? allocationColor(idx) }} />
                          <span className="dashboard-pie-legend-name" title={entry.name}>{entry.name}</span>
                          <span className="dashboard-pie-legend-value">{percent.toFixed(1)}%</span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            </section>
            )}
          </div>

          {snapshots.length > 0 && (
            <section className="glass-panel dashboard-trend-panel">
              <div className="dashboard-panel-heading">
                <h3>Net Worth Trend</h3>
              </div>
              <div className="dashboard-trend-chart">
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={chartData} margin={chartStyles.margin} onClick={handleChartClick}>
                    <defs>
                      <linearGradient id="colorBase" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor="#10b981" stopOpacity={0.6} />
                        <stop offset="95%" stopColor="#10b981" stopOpacity={0} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="rgba(255,255,255,0.05)" />
                    <XAxis dataKey="name" stroke="var(--text-secondary)" tickMargin={10} />
                    <YAxis yAxisId="left" stroke="var(--text-secondary)" tickFormatter={formatCompact} />
                    {secondaryCurrency && secondaryCurrency !== baseCurrency && (
                      <YAxis yAxisId="right" orientation="right" stroke="#6366f1" tickFormatter={formatCompact} />
                    )}
                    <Tooltip content={<CustomTooltip baseCurrency={baseCurrency} secondaryCurrency={secondaryCurrency} />} />
                    <Area yAxisId="left" type="monotone" dataKey="BASE" name="BASE_FILL" stroke="none" fillOpacity={1} fill="url(#colorBase)" dot={false} activeDot={false} />
                    {secondaryCurrency && secondaryCurrency !== baseCurrency && (
                      <Line yAxisId="right" type="monotone" dataKey="SECONDARY" name="SECONDARY" stroke="#6366f1" strokeWidth={3} dot={{ r: 3 }} activeDot={{ r: 6 }} />
                    )}
                    <Line
                      yAxisId="left"
                      type="monotone"
                      dataKey="BASE"
                      name="BASE"
                      stroke="#10b981"
                      strokeWidth={2.5}
                      dot={<CommentDot />}
                      activeDot={{ r: 6, fill: '#10b981', stroke: '#d1fae5', strokeWidth: 2 }}
                    />
                  </AreaChart>
                </ResponsiveContainer>
              </div>
            </section>
          )}

          <div className="dashboard-section-heading">
            <div>
              <span className="dashboard-eyebrow">Snapshots</span>
            </div>
          </div>
          {sortedYears.map(year => {
            const yearSnaps = groupsByYear[year];
            const yearLatestTotals = calculateTotals(yearSnaps[0], baseCurrency, secondaryCurrency);
            const prevYearStr = String(Number(year) - 1);
            const prevYearSnaps = groupsByYear[prevYearStr];
            const prevYearTotals = prevYearSnaps ? calculateTotals(prevYearSnaps[0], baseCurrency, secondaryCurrency) : undefined;
            const isDefaultOpen = year === currentYear || year === sortedYears[0];

            return (
              <details key={year} open={isDefaultOpen} className="glass-panel dashboard-year-group">
                <summary className="dashboard-year-summary">
                  <div className="dashboard-year-title">
                    <span aria-hidden="true"><Calendar size={17} /></span>
                    <div>
                      <strong>{year}</strong>
                      <small>{yearSnaps.length} {yearSnaps.length === 1 ? 'snapshot' : 'snapshots'}</small>
                    </div>
                  </div>
                  <div className="dashboard-year-totals">
                    <div>
                      <b>{formatNumber(yearLatestTotals.totalBase)} <small>{baseCurrency}</small></b>
                      {renderDiff(yearLatestTotals.totalBase, prevYearTotals?.totalBase)}
                    </div>
                    {secondaryCurrency && secondaryCurrency !== baseCurrency && (
                      <div>
                        <b>{formatNumber(yearLatestTotals.totalSecondary)} <small>{secondaryCurrency}</small></b>
                        {renderDiff(yearLatestTotals.totalSecondary, prevYearTotals?.totalSecondary)}
                      </div>
                    )}
                  </div>
                </summary>
                <div className="dashboard-history-body">
                  <table className="table dashboard-history-table">
                    <thead>
                      <tr>
                        <th style={{ width: '15%' }}>Month</th>
                        <th style={{ width: secondaryCurrency && secondaryCurrency !== baseCurrency ? '20%' : '25%' }}>Total {baseCurrency}</th>
                        {secondaryCurrency && secondaryCurrency !== baseCurrency && (
                          <th style={{ width: '20%' }}>Total {secondaryCurrency}</th>
                        )}
                        <th style={{ width: '25%' }}>Breakdown by Currency</th>
                        <th style={{ width: '10%' }} className="text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {yearSnaps.map(s => {
                        const totals = calculateTotals(s, baseCurrency, secondaryCurrency);
                        const currencyTotals = calculateCurrencyTotals(s);
                        const globalIndex = reversedSnapshots.findIndex(snap => snap.month === s.month);
                        const prevSnapshot = reversedSnapshots[globalIndex + 1];
                        const prevTotals = prevSnapshot ? calculateTotals(prevSnapshot, baseCurrency, secondaryCurrency) : undefined;
                        const prevCurrencyTotals = prevSnapshot ? calculateCurrencyTotals(prevSnapshot) : {};
                        const allMergedCurrencies = Array.from(new Set([...Object.keys(currencyTotals), ...Object.keys(prevCurrencyTotals)]));
                        const changedCurrencies: { curr: string, amt: number, diff: number }[] = [];
                        const unchangedCurrencies: { curr: string, amt: number, diff: number }[] = [];
                        const { organicDelta: organicBase, fxImpactDelta: fxImpactBase } = calculateFlowDecomposition(s, prevSnapshot || null, baseCurrency);

                        allMergedCurrencies.forEach(curr => {
                          const currentAmt = currencyTotals[curr] || 0;
                          const prevAmt = prevCurrencyTotals[curr] || 0;
                          const diff = prevSnapshot ? currentAmt - prevAmt : 0;

                          if (Math.abs(diff) >= 1) changedCurrencies.push({ curr, amt: currentAmt, diff });
                          else if (currentAmt > 0) unchangedCurrencies.push({ curr, amt: currentAmt, diff });
                        });
                        changedCurrencies.sort((a, b) => a.curr.localeCompare(b.curr));
                        unchangedCurrencies.sort((a, b) => a.curr.localeCompare(b.curr));

                        const renderCurrencyRow = ({ curr, amt, diff }: { curr: string, amt: number, diff: number }) => {
                          const amtInBase = convertAmount(amt, curr, baseCurrency, s.data.rates);
                          const percentOfTotal = totals.totalBase > 0 ? (amtInBase / totals.totalBase) * 100 : 0;
                          const prevAmt = (prevCurrencyTotals[curr] || 0);
                          const diffPercent = prevAmt > 0 ? (diff / prevAmt) * 100 : 0;

                          return (
                            <div key={curr} className="dashboard-currency-breakdown-row">
                              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                                <span style={{ fontSize: '0.85em', color: 'var(--text-secondary)', fontWeight: 600, letterSpacing: '0.05em' }}>{curr}</span>
                                <span style={{ fontSize: '0.75em', color: 'rgba(255,255,255,0.4)', background: 'rgba(255,255,255,0.03)', padding: '1px 4px', borderRadius: '4px' }}>{percentOfTotal.toFixed(1)}%</span>
                              </div>
                              <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end' }}>
                                <span style={{ fontSize: '0.95em', fontWeight: 500, color: amt === 0 ? 'var(--text-secondary)' : 'inherit' }}>{formatNumber(amt)}</span>
                                {Math.abs(diff) >= 1 && (
                                  <span style={{ fontSize: '0.75em', color: getDeltaColor(diff), fontWeight: 500, marginTop: '1px' }}>
                                    {formatSigned(diff)}{prevAmt > 0 && ` (${formatPercent(diffPercent, 1)})`}
                                  </span>
                                )}
                              </div>
                            </div>
                          );
                        };

                        return (
                          <tr key={s.month}>
                            <td style={{ verticalAlign: 'top', paddingTop: '16px' }}>
                              <div style={{ fontWeight: 500, fontSize: '1.05em' }}>{s.month}</div>
                              <div className="flex flex-col gap-1 items-start mt-2">
                                {hasAnyComments(s) && <button className="btn text-primary hover:underline" style={{ padding: 0, background: 'transparent', border: 'none', display: 'flex', alignItems: 'center', gap: '6px', fontSize: '0.85em', color: '#3b82f6' }} onClick={() => setDashboardView(previous => ({ ...previous, modal: { type: 'notes', month: s.month } }))}><MessageSquare size={14} /> Notes</button>}
                                <button className="btn text-primary hover:underline" style={{ padding: 0, background: 'transparent', border: 'none', display: 'flex', alignItems: 'center', gap: '6px', fontSize: '0.85em', color: '#10b981' }} onClick={() => handleOpenDiff(s)}><ArrowLeftRight size={14} /> Diff</button>
                                {s.duration_seconds !== undefined && s.duration_seconds > 0 && <div style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '0.75em', color: 'var(--text-secondary)', marginTop: '4px' }}><Clock size={12} /> {formatDuration(s.duration_seconds)}</div>}
                              </div>
                            </td>
                            <td style={{ verticalAlign: 'top', paddingTop: '16px' }}>
                              <div style={{ fontWeight: 500 }}>{formatNumber(totals.totalBase)}</div>
                              {renderDiff(totals.totalBase, prevTotals?.totalBase)}

                              {prevSnapshot && (Math.abs(organicBase) > 1 || Math.abs(fxImpactBase) > 1) && (
                                <div style={{ fontSize: '0.75em', marginTop: '8px', padding: '6px 10px', background: 'rgba(255,255,255,0.02)', border: '1px solid var(--glass-border)', borderRadius: '6px', display: 'inline-block', minWidth: '135px' }}>
                                  <div style={{ marginBottom: '2px', display: 'flex', justifyContent: 'space-between', gap: '8px' }}>
                                    <span style={{ color: 'var(--text-secondary)' }}>Deposits:</span>
                                    <span style={{ fontWeight: 600, color: getMoneyDeltaColor(organicBase) }}>
                                      {formatSigned(organicBase)}
                                    </span>
                                  </div>
                                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px' }}>
                                    <span style={{ color: 'var(--text-secondary)' }}>FX Impact:</span>
                                    <span style={{ fontWeight: 600, color: getMoneyDeltaColor(fxImpactBase) }}>
                                      {formatSigned(fxImpactBase)}
                                    </span>
                                  </div>
                                </div>
                              )}
                            </td>
                            {secondaryCurrency && secondaryCurrency !== baseCurrency && (
                              <td style={{ verticalAlign: 'top', paddingTop: '16px' }}>
                                <div style={{ fontWeight: 500 }}>{formatNumber(totals.totalSecondary)}</div>
                                {renderDiff(totals.totalSecondary, prevTotals?.totalSecondary)}
                              </td>
                            )}
                            <td style={{ verticalAlign: 'top', paddingTop: '12px', paddingBottom: '16px', minWidth: '180px' }}>
                              <div className="dashboard-currency-breakdown">
                                {changedCurrencies.map(renderCurrencyRow)}
                                {unchangedCurrencies.length > 0 && (
                                  <details style={{ cursor: 'pointer', marginTop: changedCurrencies.length > 0 ? '8px' : '0' }}>
                                    <summary style={{ fontSize: '0.85em', color: '#6366f1', fontWeight: 500, userSelect: 'none', listStyle: 'none' }}>{changedCurrencies.length > 0 ? 'View unchanged' : 'View Breakdown'}</summary>
                                    <div className="dashboard-currency-breakdown" style={{ marginTop: '12px' }}>{unchangedCurrencies.map(renderCurrencyRow)}</div>
                                  </details>
                                )}
                              </div>
                            </td>
                            <td className="text-right align-top" style={{ paddingTop: '16px' }}>
                              <div className="flex justify-end gap-2">
                                <Link to={`/snapshot/${s.month}`} className="btn btn-primary" title="Edit" style={{ padding: '8px' }}><Edit size={16} /></Link>
                                <button className="btn" title={s.month === latestSnapshot?.month ? 'Copy as new snapshot (C)' : 'Copy as new snapshot'} style={{ padding: '8px' }} onClick={() => navigate(`/snapshot/copy/${s.month}`)}><Copy size={16} /></button>
                                <button className="btn btn-danger" title="Delete snapshot" style={{ padding: '8px' }} onClick={() => handleDelete(s.month)}><Trash2 size={16} /></button>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </details>
            );
          })}
        </>
      )}

      {activeViewNotes && (
        <SnapshotNotesModal
          snapshot={activeViewNotes}
          onClose={() => setDashboardView(previous => ({ ...previous, modal: null }))}
        />
      )}

      {diffModalData?.current && dashboardView.modal?.type === 'diff' && (
        <SnapshotDiffModal
          current={diffModalData.current}
          previous={diffModalData.previous}
          snapshots={snapshots}
          cashFlowEnabled={Boolean(settings.cashFlow?.enabled)}
          flowEntries={flowEntries}
          onlyChanges={onlyChanges}
          onOnlyChangesChange={value => setDashboardView(previous => ({ ...previous, onlyChanges: value }))}
          scrollTop={dashboardView.modal.scrollTop}
          onScrollTopChange={scrollTop => persistDashboardView(previous => (
            previous.modal?.type === 'diff'
              ? { ...previous, modal: { ...previous.modal, scrollTop } }
              : previous
          ))}
          onPeriodChange={(currentMonth, previousMonth) => setDashboardView(previous => (
            previous.modal?.type === 'diff'
              ? { ...previous, modal: { ...previous.modal, currentMonth, previousMonth } }
              : previous
          ))}
          onClose={() => setDashboardView(previous => ({ ...previous, modal: null }))}
        />
      )}
    </div>
  );
}

const chartStyles = {
  margin: {
    top: 10,
    right: 10,
    left: 0,
    bottom: 15,
  },
};
