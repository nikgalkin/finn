import { useMemo, useRef, useState, type MouseEvent } from 'react';
import { ResponsiveContainer, Sankey, Text, Tooltip, type SankeyLinkProps, type TooltipContentProps } from 'recharts';
import type { TransferEndpoint, TransferRoute } from '../../../lib/cashFlow';
import { formatFlowAmount, formatFullFlowAmount } from '../../../lib/format';
import { GraphTooltip } from './GraphTooltip';

const endpointLabel = ({ account, currency }: TransferEndpoint) => `${account} (${currency})`;
const sourceLabel = (account: string, currencies: Iterable<string>) => `${account} (${[...new Set(currencies)].sort().join(', ')})`;
const routeLabel = (route: TransferRoute, from = route.fromAccount) => `${from} → ${endpointLabel(route.to)}`;
const transferCount = (count: number) => `${count} ${count === 1 ? 'transfer' : 'transfers'}`;
const formatSentAmounts = (route: TransferRoute) => [...route.sentByCurrency]
  .sort(([left], [right]) => left.localeCompare(right))
  .map(([currency, amount]) => formatFullFlowAmount(amount, currency)).join(' · ');
const formatBaseAmount = (value: number, baseCurrency: string, missingRateCount: number) => (
  `${missingRateCount ? '≈ ' : ''}${formatFlowAmount(value, baseCurrency)}`
);
const tooltipContentStyle = { minWidth: 'min(220px, 100%)', maxWidth: 'min(320px, 100%)', overflowWrap: 'anywhere' } as const;
const ribbonColors = [
  'var(--brand-solid)',
  'color-mix(in srgb, var(--brand-solid) 60%, var(--cash-flow-income))',
  'color-mix(in srgb, var(--brand-accent) 72%, var(--brand-solid))',
  'color-mix(in srgb, var(--text-secondary) 66%, var(--brand-solid))'
];

type TransferNode = { side: 'from'; name: string } | { side: 'to'; name: string; endpoint: TransferEndpoint };

const matchesNode = (route: TransferRoute, node: TransferNode) => (
  node.side === 'from' ? route.fromAccount === node.name :
    route.to.account === node.endpoint.account && route.to.currency === node.endpoint.currency
);

function buildSankeyData(routes: TransferRoute[]) {
  const nodes: TransferNode[] = [];
  const sourceNodes = new Map<string, number>();
  const targetNodes = new Map<string, number>();

  const nodeIndex = (node: TransferNode) => {
    const indices = node.side === 'from' ? sourceNodes : targetNodes;
    const key = node.side === 'from' ? node.name : JSON.stringify([node.endpoint.account, node.endpoint.currency]);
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
  const count = connected.reduce((sum, route) => sum + route.count, 0);
  const missingRateCount = outgoing ? connected.reduce((sum, route) => sum + route.missingRateCount, 0) : 0;
  const title = outgoing ? `From ${sourceLabel(node.name, connected.flatMap(route => [...route.sentByCurrency.keys()]))}` : `To ${node.name}`;

  return (
    <GraphTooltip
      title={title}
      titleValue={outgoing ? formatBaseAmount(total, baseCurrency, missingRateCount) : formatFullFlowAmount(total, node.endpoint.currency)}
      style={tooltipContentStyle}
      rows={connected.map(route => ({
        key: outgoing ? JSON.stringify([route.to.account, route.to.currency]) : route.fromAccount,
        label: outgoing ? endpointLabel(route.to) : route.fromAccount,
        value: outgoing ? formatSentAmounts(route) : formatFullFlowAmount(route.received, node.endpoint.currency),
        detail: transferCount(route.count)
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
  const amount = formatBaseAmount(route.value, baseCurrency, route.missingRateCount);
  const title = routeLabel(route, sourceLabel(route.fromAccount, route.sentByCurrency.keys()));

  return (
    <GraphTooltip title={title} titleValue={amount} style={tooltipContentStyle} rows={[
      { label: 'Sent', value: formatSentAmounts(route) },
      { label: 'Received', value: formatFullFlowAmount(route.received, route.to.currency) }
    ]}>
      <div className="graph-tooltip-note">{transferCount(route.count)}{route.missingRateCount > 0 && ` · ${route.missingRateCount} without rates`}</div>
    </GraphTooltip>
  );
}

function TransferRibbon({ index, sourceX, sourceY, sourceControlX, targetX, targetY, targetControlX, linkWidth, emphasis, onMouseMove }: SankeyLinkProps & {
  emphasis?: 'active' | 'muted';
}) {
  const topFrom = sourceY - linkWidth / 2;
  const topTo = targetY - linkWidth / 2;
  const bottomFrom = sourceY + linkWidth / 2;
  const bottomTo = targetY + linkWidth / 2;
  return (
    <path
      className="transfer-sankey-ribbon"
      data-emphasis={emphasis}
      fill={ribbonColors[index % ribbonColors.length]}
      stroke="transparent"
      strokeWidth={Math.max(0, 10 - linkWidth)}
      strokeLinejoin="round"
      pointerEvents="all"
      onMouseMove={onMouseMove}
      d={`M ${sourceX},${topFrom} C ${sourceControlX},${topFrom} ${targetControlX},${topTo} ${targetX},${topTo}
          L ${targetX},${bottomTo} C ${targetControlX},${bottomTo} ${sourceControlX},${bottomFrom} ${sourceX},${bottomFrom} Z`}
    />
  );
}

export function TransferSankey({ routes, baseCurrency }: { routes: TransferRoute[]; baseCurrency: string }) {
  const { data, columnSize } = useMemo(() => buildSankeyData(routes), [routes]);
  const chartRef = useRef<HTMLDivElement>(null);
  const [labelSpace, setLabelSpace] = useState(0);
  const [hoveredItem, setHoveredItem] = useState<TransferNode | TransferRoute | null>(null);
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
    const x = cursorX + (openRight ? 10 : -10);
    const y = event.clientY - bounds.top;
    const availableWidth = openRight ? bounds.width - x : x;
    // Move the tooltip without recalculating the diagram on every mouse event.
    chart.style.setProperty('--transfer-tooltip-x', openRight ? `${x}px` : `calc(${x}px - 100%)`);
    chart.style.setProperty('--transfer-tooltip-y', `${y}px`);
    chart.style.setProperty('--transfer-tooltip-width', `${availableWidth}px`);
  };

  return (
    <>
      {data.links.length > 0 && (
        <ResponsiveContainer ref={chartRef} width="100%" height={chartHeight} onResize={width => setLabelSpace(Math.min(180, Math.round(width * 0.3)))}>
          <Sankey
            role="img"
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
              return (
                <g onMouseMove={event => moveTooltip(event, from)}>
                  <rect x={from ? x - labelSpace : x} y={y + height / 2 - 10} width={labelSpace} height={20} fill="transparent" />
                  <Text x={x + (from ? -8 : 8)} y={y + height / 2} width={Math.max(1, labelSpace - 10)}
                    maxLines={1} verticalAnchor="middle" textAnchor={from ? 'end' : 'start'}
                    fill="var(--text-primary)" fontSize={12} pointerEvents="none">
                    {node.name}
                  </Text>
                </g>
              );
            }}
            link={props => {
              const { route } = data.links[props.index];
              const active = hover && ('side' in hover ? matchesNode(route, hover) : route === hover);
              const emphasis = hover ? (active ? 'active' : 'muted') : undefined;
              return <TransferRibbon {...props} emphasis={emphasis} onMouseMove={moveTooltip} />;
            }}
          >
            <Tooltip
              isAnimationActive={false}
              wrapperStyle={{
                transform: `translate(var(--transfer-tooltip-x, 0px), clamp(6px, calc(var(--transfer-tooltip-y, 0px) - 50%), calc(${chartHeight}px - 100% - 6px)))`,
                width: 'max-content',
                maxWidth: 'min(320px, var(--transfer-tooltip-width, 100%))'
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
            <li key={JSON.stringify([route.fromAccount, route.to])}>
              {routeLabel(route)} · {formatSentAmounts(route)} → {formatFullFlowAmount(route.received, route.to.currency)} · {transferCount(route.count)}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
