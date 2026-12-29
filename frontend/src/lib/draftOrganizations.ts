import type { ConfiguredOrganization, SnapshotDraftData } from '../types';

// Negative keys exist only in the editor until an unmatched row is resolved.
export function restoreDraftOrganizations(data: SnapshotDraftData, directory: ConfiguredOrganization[], unscoped = false): SnapshotDraftData {
  const matches = data.organizations.map(org => {
    if (!unscoped && typeof org.id === 'number') return directory.find(item => item.id === org.id);
    const candidates = directory.filter(item => item.name.trim().toLowerCase() === org.name?.trim().toLowerCase());
    return candidates.length === 1 ? candidates[0] : undefined;
  });
  const ids = matches.map(item => item?.id);
  return {
    ...data,
    organizations: data.organizations.map((org, index) => {
      const match = matches[index];
      if (!match?.id || ids.indexOf(match.id) !== ids.lastIndexOf(match.id)) return { ...org, id: -(index + 1) };
      return { ...org, id: match.id, name: match.name };
    })
  };
}

// Both copy paths inherit the directory ID and the current country. Historical
// snapshots keep exactly the country they had when saved.
export function copySnapshotOrganizations(data: SnapshotDraftData, directory: ConfiguredOrganization[]) {
  const byId = new Map(directory.map(org => [org.id, org]));
  return data.organizations.flatMap(org => {
    const configured = byId.get(org.id);
    if (configured?.archivedAt) return [];
    return [{
      ...org,
      name: configured?.name ?? org.name,
      country: configured ? configured.country : org.country,
      comment: '',
      balances: org.balances.map(balance => ({ ...balance, comment: '', tags: balance.tags ?? [] }))
    }];
  });
}
