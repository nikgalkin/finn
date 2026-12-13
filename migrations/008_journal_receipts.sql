-- Only the draft ID and saved result are needed to retry a journal write.
CREATE TABLE mcp_cash_flow_receipts (
    draft_id TEXT PRIMARY KEY,
    result TEXT NOT NULL
) WITHOUT ROWID;

-- Earlier builds called the first column either draft_id or transaction_id.
-- Preserve every receipt, including the target of past balance changes.
WITH previous(id, snapshot_id, result) AS (
    SELECT * FROM mcp_cash_flow_snapshot_transactions
)
INSERT INTO mcp_cash_flow_receipts (draft_id, result)
SELECT id, CASE WHEN snapshot_id = 0 THEN result
                ELSE json_set(result, '$.legacySnapshotId', snapshot_id) END
FROM previous;

DROP TABLE mcp_cash_flow_snapshot_transactions;
