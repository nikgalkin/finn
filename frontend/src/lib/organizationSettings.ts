import type { ConfiguredOrganization } from '../types';
import { normalizeHexColor } from './hexColor.ts';

const organizationKey = (name: string) => name.trim().toLocaleLowerCase();

export function normalizeOrganizations(organizations: unknown): ConfiguredOrganization[] {
  if (!Array.isArray(organizations)) return [];
  return organizations.flatMap((item: unknown) => {
    if (typeof item === 'string') return [{ name: item }];
    if (!item || typeof item !== 'object') return [];
    const { name, country, archivedAt, color } = item as Record<string, unknown>;
    if (typeof name !== 'string') return [];
    return [{
      name,
      country: typeof country === 'string' ? country.trim().toUpperCase() || undefined : undefined,
      archivedAt: typeof archivedAt === 'string' && archivedAt ? archivedAt : undefined,
      color: normalizeHexColor(color)
    }];
  });
}

export function createOrganizationColorLookup(organizations: readonly ConfiguredOrganization[]) {
  const colors = new Map<string, string>();
  for (const { name, color } of organizations) {
    const key = organizationKey(name);
    if (key && color) colors.set(key, color);
  }
  return (name: string) => colors.get(organizationKey(name));
}
