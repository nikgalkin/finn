export function FlowEntryId({ id }: { id: number | undefined }) {
  if (id === undefined) return null;
  return <small className="cash-flow-entry-id" title="Cash Flow entry ID">{id}</small>;
}
