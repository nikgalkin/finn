-- One receipt per confirmed operation. The primary key is the table's only B-tree.
CREATE TABLE IF NOT EXISTS mcp_cash_flow_snapshot_transactions (
    transaction_id TEXT PRIMARY KEY,
    snapshot_id INTEGER NOT NULL,
    result TEXT NOT NULL
) WITHOUT ROWID;
