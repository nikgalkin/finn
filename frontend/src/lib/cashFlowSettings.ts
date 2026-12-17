import type { CashFlowSettings } from '../types';

export type AliasRow = { name: string; mcpAlias: string };
export type FlowSourceRow = AliasRow & { taxRate: number };

// Keep aliases on rows while editing. Names can coincide during a rename.
export function aliasRows(names: readonly string[] = [], aliases?: Record<string, string>): AliasRow[] {
  return names.map(name => {
    const alias = aliases?.[name.trim()];
    return { name, mcpAlias: typeof alias === 'string' ? alias : '' };
  });
}

export function serializeAliasRows(rows: readonly AliasRow[]) {
  const named = rows.filter(row => row.name.trim());
  return {
    names: named.map(row => row.name.trim()),
    aliases: Object.fromEntries(named.flatMap(row =>
      row.mcpAlias.trim() ? [[row.name.trim(), row.mcpAlias.trim()]] : []
    ))
  };
}

export function flowSourceRows(settings?: CashFlowSettings): FlowSourceRow[] {
  return aliasRows(settings?.sources, settings?.mcpAliases).map(row => {
    const rate = Number(settings?.taxRates?.[row.name.trim()] ?? settings?.taxRates?.[row.name]);
    return { ...row, taxRate: Number.isFinite(rate) ? Math.max(0, Math.min(100, rate)) : 0 };
  });
}

export function serializeFlowSources(rows: readonly FlowSourceRow[]) {
  const { names, aliases } = serializeAliasRows(rows);
  return {
    sources: names,
    taxRates: Object.fromEntries(rows.filter(row => row.name.trim()).map(row => [row.name.trim(), row.taxRate])),
    mcpAliases: aliases
  };
}
