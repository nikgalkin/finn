import type { FlowEntry } from '../types';
import { flowEntryToPeriodDraft, normalizeFlowMovement, serializeFlowPeriodEntry, type FlowPeriodDraft, type FlowPeriodSeed } from './cashFlow.ts';

type MovementField = keyof FlowPeriodSeed;

const movementFields: readonly MovementField[] = [
  'entryType', 'direction', 'counterparty', 'taxRate', 'account', 'tag', 'currency', 'amount',
  'toAccount', 'toTag', 'toCurrency', 'toAmount'
];
const allFields: readonly MovementField[] = [...movementFields, 'category', 'comment'];
const unchangedTypeGroups: readonly (readonly MovementField[])[] = [movementFields, ['category'], ['comment']];
// Changing the type can enable or clear a category.
const changedTypeGroups: readonly (readonly MovementField[])[] = [
  [...movementFields, 'category'],
  ['comment']
];

const comparable = (draft: FlowPeriodDraft) => normalizeFlowMovement(serializeFlowPeriodEntry(draft));

const equalFields = (left: FlowPeriodSeed, right: FlowPeriodSeed, fields: readonly MovementField[]) =>
  fields.every(field => left[field] === right[field]);

const copyFields = (target: FlowPeriodDraft, source: FlowPeriodDraft, fields: readonly MovementField[]) => {
  const copyField = <K extends MovementField>(key: K) => { target[key] = source[key]; };
  fields.forEach(copyField);
};

function mergeMovement(before: FlowPeriodDraft, mine: FlowPeriodDraft, saved: FlowPeriodDraft) {
  const baseline = comparable(before);
  const localValues = comparable(mine);
  const savedValues = comparable(saved);
  const localChoice = { ...saved };
  const savedChoice = { ...localChoice };
  const fieldGroups = mine.entryType === before.entryType && saved.entryType === before.entryType
    ? unchangedTypeGroups
    : changedTypeGroups;
  let conflict = false;
  for (const group of fieldGroups) {
    if (equalFields(baseline, localValues, group)) continue;
    copyFields(localChoice, mine, group);
    if (equalFields(baseline, savedValues, group) || equalFields(localValues, savedValues, group)) {
      copyFields(savedChoice, mine, group);
    } else {
      conflict = true;
    }
  }
  return { localChoice, savedChoice, conflict };
}

type SavedMovement = FlowPeriodDraft & { id: number };

export type FlowPeriodMergeConflict = {
  id: number | string;
  mine?: FlowPeriodDraft;
  saved?: FlowPeriodDraft;
  matchingNew?: FlowPeriodDraft;
  unconfirmed?: {
    submitted: FlowPeriodDraft;
    candidates: SavedMovement[];
    moved?: FlowEntry;
  };
};

type MergeItem = { draft: FlowPeriodDraft } | { conflict: FlowPeriodMergeConflict };
export type FlowPeriodMergeChoice = 'mine' | 'saved' | number;
export type FlowPeriodMergeChoices = Partial<Record<string, FlowPeriodMergeChoice>>;

export function mergeFlowPeriodDrafts(
  original: readonly FlowEntry[], drafts: readonly FlowPeriodDraft[], latest: readonly FlowEntry[],
  submitted: readonly FlowPeriodDraft[] = [], otherMonths: readonly FlowEntry[] = []
): MergeItem[] {
  const originalByID = new Map(original.map(entry => [entry.id, flowEntryToPeriodDraft(entry)]));
  const latestByID = new Map(latest.map(entry => [entry.id, flowEntryToPeriodDraft(entry)]));
  const movedByID = new Map(otherMonths.map(entry => [entry.id, entry]));
  const newInOtherMonths = otherMonths.filter(entry => !originalByID.has(entry.id));
  const mineByID = new Map(drafts.map(draft => [draft.id, draft]));
  const ids = new Set([...latestByID.keys(), ...originalByID.keys()]);
  const newDrafts = new Map(drafts.filter(draft => draft.id === undefined).map(draft => [draft.clientID, draft]));
  const submittedVersions = submitted.filter(draft => draft.id === undefined)
    .map(draft => ({ draft, values: comparable(draft) }));
  const submittedIDs = new Set(submittedVersions.map(({ draft }) => draft.clientID));
  const unmatchedSubmitted = new Set(submittedIDs);
  const movedMatches = new Map<string, FlowEntry>();
  for (const { draft, values } of submittedVersions) {
    const moved = newInOtherMonths.find(entry => equalFields(normalizeFlowMovement(entry), values, allFields));
    if (moved) movedMatches.set(draft.clientID, moved);
  }
  const items: MergeItem[] = [];
  const candidates: SavedMovement[] = [];
  const duplicateChoices = new Map<string, FlowPeriodMergeConflict>();

  for (const id of ids) {
    const before = originalByID.get(id);
    const mine = mineByID.get(id);
    const saved = latestByID.get(id);
    if (!before) {
      if (saved) {
        const savedValues = comparable(saved);
        const submittedMatch = submittedVersions.find(({ draft, values }) =>
          unmatchedSubmitted.has(draft.clientID) && !movedMatches.has(draft.clientID) &&
          equalFields(savedValues, values, allFields))?.draft;
        if (!submittedMatch) candidates.push({ ...saved, id });
        // Reserve submitted drafts for matches against what was sent, even if they were edited later.
        const match = submittedMatch
          ? newDrafts.get(submittedMatch.clientID)
          : [...newDrafts.values()].find(draft => !submittedIDs.has(draft.clientID)
            && equalFields(savedValues, comparable(draft), allFields));
        if (match) newDrafts.delete(match.clientID);
        if (submittedMatch) unmatchedSubmitted.delete(submittedMatch.clientID);

        if (submittedMatch && (!match || !equalFields(savedValues, comparable(match), allFields))) {
          items.push({ conflict: {
            id,
            mine: match && { ...match, id },
            saved
          } });
        } else {
          items.push({ draft: saved });
          if (match) duplicateChoices.set(match.clientID, { id, saved, matchingNew: match });
        }
      }
      continue;
    }

    if (!mine || !saved) {
      const remaining = mine ?? saved;
      if (remaining && !equalFields(comparable(before), comparable(remaining), allFields)) {
        const moved = movedByID.get(id);
        items.push({ conflict: {
          id, mine: mine && { ...mine, id: undefined }, saved,
          unconfirmed: moved ? { submitted: before, candidates: [], moved } : undefined
        } });
      }
      continue;
    }

    const { localChoice, savedChoice, conflict } = mergeMovement(before, mine, saved);
    items.push(conflict ? { conflict: { id, mine: localChoice, saved: savedChoice } } : { draft: localChoice });
  }

  // Resolve "Keep both" in creation order so each source precedes its copies.
  for (const draft of drafts) {
    const duplicate = duplicateChoices.get(draft.clientID);
    if (duplicate) items.push({ conflict: duplicate });
    if (!newDrafts.has(draft.clientID)) continue;
    const first = submittedVersions.find(version => version.draft.clientID === draft.clientID);
    if (first && (candidates.length || newInOtherMonths.length)) {
      items.push({ conflict: {
        id: draft.clientID, mine: draft,
        unconfirmed: { submitted: first.draft, candidates, moved: movedMatches.get(draft.clientID) }
      } });
    } else {
      items.push({ draft });
    }
  }
  return items;
}

export function resolveFlowPeriodMerge(items: readonly MergeItem[], choices: FlowPeriodMergeChoices) {
  const drafts: FlowPeriodDraft[] = [];
  const linked = new Map<number, FlowPeriodDraft>();
  for (const item of items) {
    if ('draft' in item) {
      drafts.push(item.draft);
      continue;
    }
    const choice = choices[item.conflict.id];
    if (!choice) return null;
    const { matchingNew, mine, saved, unconfirmed } = item.conflict;
    if (typeof choice === 'number') {
      if (!unconfirmed || !mine || linked.has(choice)) return null;
      const target = unconfirmed.candidates.find(candidate => candidate.id === choice);
      if (!target) return null;
      const { localChoice } = mergeMovement(unconfirmed.submitted, mine, target);
      linked.set(choice, localChoice);
    } else if (matchingNew && saved) {
      if (choice === 'mine') drafts.push(matchingNew);
    } else {
      const selected = item.conflict[choice];
      if (selected) drafts.push(selected);
    }
  }
  return drafts.map(draft => draft.id === undefined ? draft : linked.get(draft.id) ?? draft);
}
