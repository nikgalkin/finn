import type { CashFlowSettings } from '../types';

export type FlowSourceRow = { name: string; mcpAlias: string; taxRate: number };

// Keep the alias and tax rate on the row while editing. Two names can
// temporarily coincide during a rename, before the form is validated.
export function flowSourceRows(settings?: CashFlowSettings): FlowSourceRow[] {
  return (settings?.sources ?? []).map(name => {
    const alias = settings?.mcpAliases?.[name.trim()];
    const rate = Number(settings?.taxRates?.[name.trim()] ?? settings?.taxRates?.[name]);
    return {
      name,
      mcpAlias: typeof alias === 'string' ? alias : '',
      taxRate: Number.isFinite(rate) ? Math.max(0, Math.min(100, rate)) : 0
    };
  });
}

export function serializeFlowSources(rows: readonly FlowSourceRow[]) {
  const sources = rows.filter(row => row.name.trim());
  return {
    sources: sources.map(row => row.name.trim()),
    taxRates: Object.fromEntries(sources.map(row => [row.name.trim(), row.taxRate])),
    mcpAliases: Object.fromEntries(sources.flatMap(row =>
      row.mcpAlias.trim() ? [[row.name.trim(), row.mcpAlias.trim()]] : []
    ))
  };
}
