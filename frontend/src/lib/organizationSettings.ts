import type { ConfiguredOrganization } from '../types';
import { normalizeHexColor } from './hexColor.ts';

const organizationKey = (name: string) => name.trim().toLocaleLowerCase();

export function normalizeOrganizations(organizations: unknown): ConfiguredOrganization[] {
  if (!Array.isArray(organizations)) return [];
  return organizations.flatMap((item: unknown) => {
    if (typeof item === 'string') return [{ name: item }];
    if (!item || typeof item !== 'object') return [];
    const { name, country, archivedAt, color, mcpAlias } = item as Record<string, unknown>;
    if (typeof name !== 'string') return [];
    return [{
      name,
      country: typeof country === 'string' ? country.trim().toUpperCase() || undefined : undefined,
      archivedAt: typeof archivedAt === 'string' && archivedAt ? archivedAt : undefined,
      color: normalizeHexColor(color),
      mcpAlias: typeof mcpAlias === 'string' ? mcpAlias.trim() || undefined : undefined
    }];
  });
}

export function mcpAliasErrors(rows: readonly Pick<ConfiguredOrganization, 'name' | 'mcpAlias'>[], kind: 'organization' | 'counterparty' | 'category') {
  const names = new Set(rows.map(row => organizationKey(row.name)));
  const used = new Map<string, number>();
  const errors = new Map<number, string>();
  rows.forEach(({ name, mcpAlias }, index) => {
    const alias = organizationKey(mcpAlias || '');
    if (!alias) return;
    const previous = used.get(alias);
    if (!name.trim()) errors.set(index, `Enter the ${kind} name first.`);
    else if (names.has(alias)) errors.set(index, `The anonymized name must differ from all ${kind} names.`);
    else if (previous !== undefined) {
      errors.set(previous, 'This anonymized name is already in use.');
      errors.set(index, 'This anonymized name is already in use.');
    }
    used.set(alias, index);
  });
  return errors;
}

export function createOrganizationColorLookup(organizations: readonly ConfiguredOrganization[]) {
  const colors = new Map<string, string>();
  for (const { name, color } of organizations) {
    const key = organizationKey(name);
    if (key && color) colors.set(key, color);
  }
  return (name: string) => colors.get(organizationKey(name));
}
