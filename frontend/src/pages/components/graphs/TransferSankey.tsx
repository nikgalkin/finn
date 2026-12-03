import { createContext, Fragment, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type RefObject } from 'react';
import { Pencil, X } from 'lucide-react';
import { ResponsiveContainer, Sankey, Tooltip, type SankeyLinkProps, type TooltipContentProps } from 'recharts';
import { useBodyScrollLock } from '../../../hooks/useBodyScrollLock';
import { filterTransferDetails, sortFlowEntries, summarizeTransferAmounts, transferEndpointKey, transferRouteKey, type TransferEndpoint, type TransferFilters, type TransferRoute } from '../../../lib/cashFlow';
import { formatFlowNumber, formatFullFlowAmount, formatFullFlowNumber, formatMonth } from '../../../lib/format';
import { TRANSFER_RIBBON_RECIPIENT_PERCENT, TRANSFER_RIBBON_SENDER_PERCENT, transferRibbonGeometry } from '../../../lib/transferRibbon';
import { getCurrencyColor, getOrgColor, getTagColor, type FlowEntry } from '../../../types';
import { AppSelect } from '../AppSelect';
import { TransferAmountWarning } from '../TransferAmountWarning';
import { GraphTooltip } from './GraphTooltip';

const endpointLabel = ({ account, currency }: TransferEndpoint) => `${account}\u00a0(${currency})`;
const routeLabel = (route: TransferRoute) => `${route.fromAccount} → ${endpointLabel(route.to)}`;
const transferCount = (count: number) => `${count} ${count === 1 ? 'transfer' : 'transfers'}`;
const sortedAmounts = (amounts: ReadonlyMap<string, number>) => [...amounts].sort(([left], [right]) => left.localeCompare(right));
const minTooltipWidth = 220;
const tooltipContentStyle = { minWidth: `min(${minTooltipWidth}px, 100%)`, maxWidth: '100%', overflowWrap: 'anywhere' } as const;

type TransferNode = { side: 'from'; name: string } | { side: 'to'; name: string; endpoint: TransferEndpoint };
type TransferSelection = TransferNode | { routeKey: string };
const EMPTY_TRANSFER_FILTERS: TransferFilters = { account: [], tag: [], currency: [] };
const OrganizationColorContext = createContext(getOrgColor);

const matchesNode = (route: TransferRoute, node: TransferNode) => (
  node.side === 'from' ? route.fromAccount === node.name :
    route.to.account === node.endpoint.account && route.to.currency === node.endpoint.currency
);

function OrganizationName({ account }: { account: string }) {
  const getOrganizationColor = useContext(OrganizationColorContext);
  return <span style={{ color: getOrganizationColor(account) }}>{account}</span>;
}

function CurrencyCode({ currency }: { currency: string }) {
  return <span style={{ color: getCurrencyColor(currency) }}>{currency}</span>;
}

function TransferAccount({ account, currencies = [] }: { account: string; currencies?: Iterable<string> }) {
  const codes = [...new Set(currencies)].sort();
  return (
    <span>
      <OrganizationName account={account} />
      {codes.length > 0 && (
        <>
          {'\u00a0('}
          {codes.map((currency, index) => (
            <Fragment key={currency}>{index > 0 && ', '}<CurrencyCode currency={currency} /></Fragment>
          ))}
          {')'}
        </>
      )}
    </span>
  );
}

function TransferRouteTitle({ route, showSourceCurrencies = true }: { route: TransferRoute; showSourceCurrencies?: boolean }) {
  return (
    <>
      <TransferAccount account={route.fromAccount} currencies={showSourceCurrencies ? route.sentByCurrency.keys() : undefined} />
      {' → '}
      <TransferAccount account={route.to.account} currencies={[route.to.currency]} />
    </>
  );
}

function TransferNodeTitle({ node, routes }: { node: TransferNode; routes: TransferRoute[] }) {
  return node.side === 'from'
    ? <>From <TransferAccount account={node.name} currencies={routes.flatMap(route => [...route.sentByCurrency.keys()])} /></>
    : <>To <TransferAccount account={node.endpoint.account} currencies={[node.endpoint.currency]} /></>;
}

function TransferAmount({ amount, currency, approximate = false }: {
  amount: number;
  currency: string;
  approximate?: boolean;
}) {
  const shown = formatFlowNumber(amount);
  const exact = formatFullFlowNumber(amount);
  return (
    <span className="transfer-amount" title={shown === exact ? undefined : `${exact} ${currency}`}>
      {approximate && '≈ '}{shown}{' '}
      <CurrencyCode currency={currency} />
    </span>
  );
}

function SentAmounts({ route }: { route: TransferRoute }) {
  return sortedAmounts(route.sentByCurrency).map(([currency, amount], index) => (
    <Fragment key={currency}>{index > 0 && ' · '}<TransferAmount amount={amount} currency={currency} /></Fragment>
  ));
}

function TransferBalanceLabel({ account, tag }: { account?: string; tag: string }) {
  if (!account && !tag) return null;
  return (
    <small>
      {account && <OrganizationName account={account} />}
      {account && tag && ' · '}
      {tag}
    </small>
  );
}

const transferTriggerProps = (label: string, onOpen: () => void) => ({
  role: 'button',
  tabIndex: 0,
  'aria-label': label,
  'aria-haspopup': 'dialog' as const,
  onClick: (event: MouseEvent<SVGGraphicsElement>) => {
    event.currentTarget.focus();
    onOpen();
  },
  onKeyDown: (event: KeyboardEvent<SVGGraphicsElement>) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    onOpen();
  }
});

function buildSankeyData(routes: TransferRoute[]) {
  const nodes: TransferNode[] = [];
  const sourceNodes = new Map<string, number>();
  const targetNodes = new Map<string, number>();

  const nodeIndex = (node: TransferNode) => {
    const indices = node.side === 'from' ? sourceNodes : targetNodes;
    const key = node.side === 'from' ? node.name : transferEndpointKey(node.endpoint);
    const existing = indices.get(key);
    if (existing !== undefined) return existing;

    const index = nodes.length;
    nodes.push(node);
    indices.set(key, index);
    return index;
  };

  const links = routes.filter(route => route.value > 0).map(route => ({
    source: nodeIndex({ side: 'from', name: route.fromAccount }),
    target: nodeIndex({ side: 'to', name: endpointLabel(route.to), endpoint: route.to }),
    value: route.value,
    route
  }));
  return { data: { nodes, links }, columnSize: Math.max(sourceNodes.size, targetNodes.size) };
}

function TransferNodeTooltip({ node, routes, baseCurrency }: { node: TransferNode; routes: TransferRoute[]; baseCurrency: string }) {
  const outgoing = node.side === 'from';
  const connected = routes.filter(route => matchesNode(route, node));
  const total = connected.reduce((sum, route) => sum + (outgoing ? route.value : route.received), 0);
  const count = connected.reduce((sum, route) => sum + route.entries.length, 0);
  const missingRateCount = outgoing ? connected.reduce((sum, route) => sum + route.missingRateCount, 0) : 0;

  return (
    <GraphTooltip
      title={<TransferNodeTitle node={node} routes={connected} />}
      titleValue={<TransferAmount amount={total} currency={outgoing ? baseCurrency : node.endpoint.currency} approximate={missingRateCount > 0} />}
      style={tooltipContentStyle}
      rows={connected.map(route => ({
        key: outgoing ? transferEndpointKey(route.to) : route.fromAccount,
        label: outgoing ? <TransferAccount account={route.to.account} currencies={[route.to.currency]} /> : <OrganizationName account={route.fromAccount} />,
        value: outgoing ? <SentAmounts route={route} /> : <TransferAmount amount={route.received} currency={node.endpoint.currency} />,
        detail: transferCount(route.entries.length)
      }))}
    >
      <div className="graph-tooltip-note">{transferCount(count)}{missingRateCount > 0 && ` · ${missingRateCount} without rates`}</div>
    </GraphTooltip>
  );
}

function TransferTooltip({ active, payload, baseCurrency, routes }: Pick<TooltipContentProps, 'active' | 'payload'> & {
  baseCurrency: string;
  routes: TransferRoute[];
}) {
  const item = payload[0]?.payload?.payload as TransferNode | { route: TransferRoute } | undefined;
  if (!active || !item) return null;
  if (!('route' in item)) return <TransferNodeTooltip node={item} routes={routes} baseCurrency={baseCurrency} />;

  const { route } = item;
  return (
    <GraphTooltip
      title={<TransferRouteTitle route={route} />}
      titleValue={<TransferAmount amount={route.value} currency={baseCurrency} approximate={route.missingRateCount > 0} />}
      style={tooltipContentStyle}
      rows={[
        { label: 'Sent', value: <SentAmounts route={route} /> },
        { label: 'Received', value: <TransferAmount amount={route.received} currency={route.to.currency} /> }
      ]}
    >
      <div className="graph-tooltip-note">{transferCount(route.entries.length)}{route.missingRateCount > 0 && ` · ${route.missingRateCount} without rates`}</div>
    </GraphTooltip>
  );
}

function TransferDetailsDialog({ routes, node, filters, openingHeight, onFiltersChange, onEditTransfer, onClose }: {
  routes: TransferRoute[];
  node?: TransferNode;
  filters: TransferFilters;
  openingHeight?: RefObject<number | null>;
  onFiltersChange: (filters: TransferFilters) => void;
  onEditTransfer: (entry: FlowEntry) => void;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const getOrganizationColor = useContext(OrganizationColorContext);
  const entries = sortFlowEntries(routes.flatMap(route => route.entries));
  const { activeFilters, accounts, tags, currencies, visibleEntries } = filterTransferDetails(entries, node?.side ?? 'from', filters);
  const counterpartyLabel = node?.side === 'to' ? 'From' : 'To';
  const filtersActive = Object.values(activeFilters).some(values => values.length > 0);
  const filterControls = [
    {
      field: 'account', label: 'organization', all: node?.side === 'to' ? 'All senders' : 'All recipients',
      options: accounts.map(value => ({ value, label: value, color: getOrganizationColor(value) }))
    },
    {
      field: 'tag', label: 'tag', all: 'All tags',
      options: tags.map(value => ({ value, label: value || 'No tag', color: value ? getTagColor(value) : undefined }))
    },
    {
      field: 'currency', label: 'currency', all: 'All currencies',
      options: currencies.map(value => ({ value, label: value, color: getCurrencyColor(value) }))
    }
  ] as const;
  const { sent, received } = summarizeTransferAmounts(visibleEntries);
  useBodyScrollLock();

  useEffect(() => {
    if (activeFilters !== filters) onFiltersChange(activeFilters);
  }, [activeFilters, filters, onFiltersChange]);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    if (openingHeight) {
      openingHeight.current ??= dialog.getBoundingClientRect().height;
      dialog.style.height = `${openingHeight.current}px`;
    }
    return () => {
      dialog.close();
      dialog.style.height = '';
    };
  }, [openingHeight]);

  return (
    <dialog
      ref={dialogRef}
      className="transfer-route-dialog"
      aria-labelledby="transfer-route-title"
      data-escape-guard="true"
      data-hotkeys-guard="true"
      onCancel={event => {
        event.preventDefault();
        onClose();
      }}
      onClick={event => {
        if (event.target !== event.currentTarget) return;
        const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
        if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) onClose();
      }}
    >
      <header className="transfer-route-header">
        <div>
          <h3 id="transfer-route-title">{node ? <TransferNodeTitle node={node} routes={routes} /> : <TransferRouteTitle route={routes[0]} />}</h3>
          <span aria-live="polite">{filtersActive ? `${visibleEntries.length} of ${transferCount(entries.length)}` : transferCount(entries.length)}</span>
        </div>
        <button type="button" className="btn" autoFocus aria-label="Close transfers" onClick={onClose}><X size={16} /></button>
      </header>
      {node && (
        <div className="transfer-route-filters">
          <div className="cash-flow-filter-selects">
            <span className="cash-flow-filter-group-title">Filters</span>
            {filterControls.map(({ field, label, all, options }) => (
              <div className="cash-flow-filter-field" key={field}>
                <AppSelect
                  multiple
                  ariaLabel={`${counterpartyLabel} ${label}`}
                  value={activeFilters[field].map(value => `:${value}`)}
                  onChange={values => onFiltersChange({ ...activeFilters, [field]: values.map(value => value.slice(1)) })}
                  options={[{ value: '', label: all, clearSelection: true }, ...options.map(option => ({ ...option, value: `:${option.value}` }))]}
                  placeholder={all}
                  searchable={options.length > 7}
                  searchPlaceholder={`Find ${label}…`}
                  dropdownWidth={field === 'currency' ? 150 : 240}
                  dropdownAlign="left"
                  height="28px"
                />
              </div>
            ))}
          </div>
          <button type="button" className="btn" disabled={!filtersActive} onClick={() => onFiltersChange(EMPTY_TRANSFER_FILTERS)}>Clear filters</button>
        </div>
      )}
      <div className="transfer-route-scroll" tabIndex={0} role="region" aria-label="Transfer details">
        <dl className="transfer-route-totals">
          {[
            { label: 'Total sent', amounts: sent },
            { label: 'Total received', amounts: received }
          ].map(({ label, amounts }) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>
                {amounts.size === 0 ? '—' : sortedAmounts(amounts).map(([currency, amount]) => (
                  <TransferAmount key={currency} amount={amount} currency={currency} />
                ))}
              </dd>
            </div>
          ))}
        </dl>
        <table className="transfer-route-table">
          <thead>
            <tr><th scope="col">Month</th><th scope="col">Sent</th><th scope="col">Received</th><th scope="col" aria-label="Actions" /></tr>
          </thead>
          <tbody>
            {visibleEntries.length === 0 && <tr><td colSpan={4} className="transfer-route-empty">No transfers match the selected filters.</td></tr>}
            {visibleEntries.map(entry => {
              const month = formatMonth(entry.month);

              return (
                <tr key={entry.id}>
                  <th scope="row">
                    {month}
                    {entry.comment && <small>{entry.comment}</small>}
                  </th>
                  <td>
                    <TransferAmount amount={entry.amount} currency={entry.currency} />
                    <TransferBalanceLabel account={node?.side === 'to' ? entry.account : undefined} tag={entry.tag} />
                  </td>
                  <td>
                    <TransferAmount amount={entry.toAmount} currency={entry.toCurrency} />
                    <TransferBalanceLabel account={node?.side === 'from' ? entry.toAccount : undefined} tag={entry.toTag} />
                    <TransferAmountWarning entry={entry} />
                  </td>
                  <td>
                    <button
                      type="button"
                      className="btn cash-flow-icon-button"
                      title="Edit movement"
                      aria-label={`Edit movement · ${month} · ${formatFullFlowAmount(entry.amount, entry.currency)}`}
                      aria-haspopup="dialog"
                      onClick={() => onEditTransfer(entry)}
                    >
                      <Pencil size={15} />
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </dialog>
  );
}

function TransferRibbon({ color, emphasis, label, onOpen, onMouseMove, ...layout }: SankeyLinkProps & {
  color: string;
  emphasis?: 'active' | 'muted';
  label: string;
  onOpen: () => void;
}) {
  const { path, hitStrokeWidth } = transferRibbonGeometry(layout);
  return (
    <path
      className="transfer-sankey-ribbon"
      data-emphasis={emphasis}
      fill={color}
      style={{ '--transfer-ribbon-color': color } as CSSProperties}
      stroke="transparent"
      strokeWidth={hitStrokeWidth}
      strokeLinejoin="round"
      pointerEvents="all"
      {...transferTriggerProps(label, onOpen)}
      onMouseMove={onMouseMove}
      d={path}
    />
  );
}

export function TransferSankey({ routes, baseCurrency, getOrganizationColor, isEditingTransfer, onEditTransfer }: {
  routes: TransferRoute[];
  baseCurrency: string;
  getOrganizationColor: (account: string) => string;
  isEditingTransfer: boolean;
  onEditTransfer: (entry: FlowEntry) => void;
}) {
  const { data, columnSize } = useMemo(() => buildSankeyData(routes), [routes]);
  const chartRef = useRef<HTMLDivElement>(null);
  const detailsOpeningHeight = useRef<number | null>(null);
  const [labelSpace, setLabelSpace] = useState(0);
  const [hoveredItem, setHoveredItem] = useState<TransferNode | TransferRoute | null>(null);
  const [selection, setSelection] = useState<TransferSelection | null>(null);
  const [filters, setFilters] = useState(EMPTY_TRANSFER_FILTERS);
  const selectedNode = selection && 'side' in selection ? selection : undefined;
  const selectedRoutes = selection && !isEditingTransfer ? routes.filter(route => (
    'side' in selection ? matchesNode(route, selection) : transferRouteKey(route) === selection.routeKey
  )) : [];
  const hover = hoveredItem && ('side' in hoveredItem ? data.nodes.includes(hoveredItem) : routes.includes(hoveredItem)) ? hoveredItem : null;
  const chartHeight = Math.max(160, columnSize * 38 + 24);
  const unratedRoutes = routes.filter(route => route.value === 0);
  const missingRateCount = routes.reduce((total, route) => total + route.missingRateCount, 0);
  if (!routes.length) return <p className="transfer-sankey-note">No transfers in the selected period.</p>;

  const moveTooltip = (event: MouseEvent<SVGGraphicsElement>, preferRight?: boolean) => {
    const chart = chartRef.current;
    if (!chart) return;

    const bounds = chart.getBoundingClientRect();
    const cursorX = event.clientX - bounds.left;
    const openRight = preferRight ?? (cursorX <= bounds.width / 2);
    const minWidth = Math.min(minTooltipWidth, bounds.width);
    const x = openRight ? Math.min(cursorX + 10, bounds.width - minWidth) : Math.max(cursorX - 10, minWidth);
    const y = event.clientY - bounds.top;
    const availableWidth = openRight ? bounds.width - x : x;
    // Move the tooltip without recalculating the diagram on every mouse event.
    chart.style.setProperty('--transfer-tooltip-x', openRight ? `${x}px` : `calc(${x}px - 100%)`);
    chart.style.setProperty('--transfer-tooltip-y', `${y}px`);
    chart.style.setProperty('--transfer-tooltip-width', `${availableWidth}px`);
  };

  const openDetails = (selected: TransferSelection) => {
    setHoveredItem(null);
    detailsOpeningHeight.current = null;
    setFilters(EMPTY_TRANSFER_FILTERS);
    setSelection(selected);
  };

  return (
    <OrganizationColorContext value={getOrganizationColor}>
      {data.links.length > 0 && (
        <ResponsiveContainer className="transfer-sankey" ref={chartRef} width="100%" height={chartHeight} onResize={width => setLabelSpace(Math.min(180, Math.round(width * 0.3)))}>
          <Sankey
            role="group"
            aria-label="Internal transfers by route"
            data={data}
            margin={{ left: labelSpace, right: labelSpace, top: 10, bottom: 10 }}
            nodeWidth={0}
            nodePadding={22}
            onMouseEnter={({ index }, type, event) => {
              const node = type === 'node' ? data.nodes[index] : null;
              moveTooltip(event, node ? node.side === 'from' : undefined);
              setHoveredItem(node ?? data.links[index].route);
            }}
            onMouseLeave={() => setHoveredItem(null)}
            node={({ x, y, height, index }) => {
              const node = data.nodes[index];
              const from = node.side === 'from';
              const labelX = from ? x - labelSpace : x;
              const labelY = y + height / 2 - 10;
              return (
                <g
                  className="transfer-sankey-node"
                  {...transferTriggerProps(`View transfers ${node.side} ${node.name}`, () => openDetails(node))}
                  onMouseMove={event => moveTooltip(event, from)}
                >
                  <rect x={labelX} y={labelY} width={labelSpace} height={20} fill="transparent" />
                  <foreignObject x={labelX} y={labelY} width={labelSpace} height={20} pointerEvents="none">
                    <div className="transfer-sankey-label" data-side={node.side}>
                      <OrganizationName account={from ? node.name : node.endpoint.account} />
                      {!from && <span>(<CurrencyCode currency={node.endpoint.currency} />)</span>}
                    </div>
                  </foreignObject>
                </g>
              );
            }}
            link={props => {
              const { route } = data.links[props.index];
              const fromColor = getOrganizationColor(route.fromAccount);
              const toColor = getOrganizationColor(route.to.account);
              const active = hover && ('side' in hover ? matchesNode(route, hover) : route === hover);
              const emphasis = hover ? (active ? 'active' : 'muted') : undefined;
              return (
                <TransferRibbon
                  {...props}
                  color={`color-mix(in srgb, ${fromColor} ${TRANSFER_RIBBON_SENDER_PERCENT}%, ${toColor} ${TRANSFER_RIBBON_RECIPIENT_PERCENT}%)`}
                  emphasis={emphasis}
                  label={`View ${transferCount(route.entries.length)}: ${routeLabel(route)}`}
                  onMouseMove={moveTooltip}
                  onOpen={() => openDetails({ routeKey: transferRouteKey(route) })}
                />
              );
            }}
          >
            <Tooltip
              isAnimationActive={false}
              wrapperStyle={{
                transform: `translate(var(--transfer-tooltip-x, 0px), clamp(6px, calc(var(--transfer-tooltip-y, 0px) - 50%), calc(${chartHeight}px - 100% - 6px)))`,
                width: 'max-content',
                maxWidth: 'min(360px, var(--transfer-tooltip-width, 100%))'
              }}
              content={props => <TransferTooltip {...props} baseCurrency={baseCurrency} routes={routes} />}
            />
          </Sankey>
        </ResponsiveContainer>
      )}
      {missingRateCount > 0 && <p className="transfer-sankey-note">{transferCount(missingRateCount)} without snapshot rates. These amounts are excluded from the {baseCurrency} totals.</p>}
      {unratedRoutes.length > 0 && (
        <ul className="transfer-sankey-note">
          {unratedRoutes.map(route => (
            <li key={transferRouteKey(route)}>
              <button type="button" className="transfer-sankey-route-button" aria-haspopup="dialog" onClick={() => openDetails({ routeKey: transferRouteKey(route) })}>
                <TransferRouteTitle route={route} showSourceCurrencies={false} />
                {' · '}<SentAmounts route={route} />
                {' → '}<TransferAmount amount={route.received} currency={route.to.currency} />
                {' · '}{transferCount(route.entries.length)}
              </button>
            </li>
          ))}
        </ul>
      )}
      {selectedRoutes.length > 0 && (
        <TransferDetailsDialog
          routes={selectedRoutes} node={selectedNode} filters={filters}
          openingHeight={selectedNode ? detailsOpeningHeight : undefined} onFiltersChange={setFilters}
          onEditTransfer={onEditTransfer} onClose={() => setSelection(null)}
        />
      )}
    </OrganizationColorContext>
  );
}
