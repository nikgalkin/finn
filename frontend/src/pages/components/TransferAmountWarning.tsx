import { AlertTriangle } from 'lucide-react';
import { hasSameCurrencyTransferMismatch } from '../../lib/cashFlow';

export function TransferAmountWarning({ entry, announce = false }: {
  entry: Parameters<typeof hasSameCurrencyTransferMismatch>[0];
  announce?: boolean;
}) {
  if (!hasSameCurrencyTransferMismatch(entry)) return null;

  return (
    <span
      className="cash-flow-transfer-warning"
      role={announce ? 'status' : undefined}
      title="Check sent and received amounts in the same currency."
    >
      <AlertTriangle size={12} aria-hidden="true" /> Amounts differ
    </span>
  );
}
