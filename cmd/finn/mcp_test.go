package main

import (
	"encoding/json"
	"maps"
	"math"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func openMCPTestSession(t *testing.T, server *mcp.Server) *mcp.ClientSession {
	t.Helper()
	serverTransport, clientTransport := mcp.NewInMemoryTransports()
	serverSession, err := server.Connect(t.Context(), serverTransport, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { serverSession.Close() })
	client := mcp.NewClient(&mcp.Implementation{Name: "finn-test", Version: "1"}, nil)
	session, err := client.Connect(t.Context(), clientTransport, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { session.Close() })
	return session
}

// Inspect text and structured content before decoding can drop unexpected fields.
func checkMCPResponse(t *testing.T, result *mcp.CallToolResult, forbidden ...string) {
	t.Helper()
	if len(forbidden) == 0 {
		return
	}
	wire, err := json.Marshal(result)
	if err != nil {
		t.Fatal(err)
	}
	body := strings.ToLower(string(wire))
	for _, value := range forbidden {
		if strings.Contains(body, strings.ToLower(value)) {
			t.Fatalf("MCP exposed %q in %s", value, wire)
		}
	}
}

func callMCPDemoTool[T any](t *testing.T, session *mcp.ClientSession, name string, input any, forbidden ...string) T {
	t.Helper()
	result, err := session.CallTool(t.Context(), &mcp.CallToolParams{Name: name, Arguments: input})
	if err != nil {
		t.Fatal(err)
	}
	if result.IsError {
		t.Fatalf("%s: %+v", name, result.Content)
	}
	checkMCPResponse(t, result, forbidden...)
	raw, err := json.Marshal(result.StructuredContent)
	if err != nil {
		t.Fatal(err)
	}
	var out T
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func requireMCPDemoToolError(t *testing.T, session *mcp.ClientSession, name string, input any, contains string, forbidden ...string) *mcp.CallToolResult {
	t.Helper()
	result, err := session.CallTool(t.Context(), &mcp.CallToolParams{Name: name, Arguments: input})
	if err != nil || !result.IsError || len(result.Content) != 1 {
		t.Fatalf("expected %q from %s, got %+v, %v", contains, name, result, err)
	}
	checkMCPResponse(t, result, forbidden...)
	message, ok := result.Content[0].(*mcp.TextContent)
	if !ok || !strings.Contains(message.Text, contains) {
		t.Fatalf("expected %q, got %+v", contains, result.Content[0])
	}
	return result
}

func TestMCPReceiptSchemaMigration(t *testing.T) {
	for _, key := range []string{"draft_id", "transaction_id"} {
		t.Run(key, func(t *testing.T) {
			db := newMigratedTestDB(t, ":memory:")
			if _, err := db.Exec(`DELETE FROM schema_migrations WHERE version = 8;
                DROP TABLE mcp_cash_flow_receipts;
                CREATE TABLE mcp_cash_flow_snapshot_transactions (` + key + ` TEXT PRIMARY KEY, snapshot_id INTEGER NOT NULL, result TEXT NOT NULL);
                INSERT INTO mcp_cash_flow_snapshot_transactions VALUES
                    ('journal', 0, '{"status":"saved_to_journal","entryIds":[120]}'),
                    ('combined', 42, '{"status":"applied","applications":[{"entryId":121}]}');`); err != nil {
				t.Fatal(err)
			}
			if _, err := databaseFingerprint(db); err != nil {
				t.Fatal(err)
			}
			if _, err := runMigrations(db); err != nil {
				t.Fatal(err)
			}
			var target, entry int
			if err := db.QueryRow(`SELECT json_extract(result, '$.legacySnapshotId'), json_extract(result, '$.applications[0].entryId')
                FROM mcp_cash_flow_receipts WHERE draft_id = 'combined'`).Scan(&target, &entry); err != nil || target != 42 || entry != 121 {
				t.Fatalf("lost legacy receipt: target=%d, entry=%d (%v)", target, entry, err)
			}
			session := openMCPTestSession(t, newMCPServer(db, mcpOptions{write: true}))
			replay := callMCPDemoTool[mcpCashFlowAddResult](t, session, "add_cash_flow", mcpCashFlowAddInput{DraftID: "journal"})
			if replay.Added != 1 || !slices.Equal(replay.EntryIDs, []int64{120}) {
				t.Fatalf("lost journal receipt: %+v", replay)
			}
			requireMCPDemoToolError(t, session, "add_cash_flow", mcpCashFlowAddInput{DraftID: "combined"}, "Nothing written")
		})
	}
}

func TestMCPDemoReadsAndWrites(t *testing.T) {
	directory := t.TempDir()
	config := &Config{Database: DBConfig{
		Filename: filepath.Join(directory, "primary.db"), DemoFilename: filepath.Join(directory, "demo # data.db"),
	}}
	db, err := openMCPDatabase(t.Context(), config, true, true)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	session := openMCPTestSession(t, newMCPServer(db, mcpOptions{demo: true, write: true}))
	const month = "2026-07"

	t.Run("read net worth and preceding month", func(t *testing.T) {
		history := callMCPDemoTool[mcpNetWorthHistory](t, session, "net_worth_history", mcpMonthRange{FromMonth: month, ToMonth: month})
		if history.Base != "USD" || history.Secondary != "RUB" || len(history.Snapshots) != 1 {
			t.Fatalf("unexpected history: %+v", history)
		}
		point := history.Snapshots[0]
		if point.Month != month || point.Total <= 0 || point.PreviousMonth != "2026-06" || point.BalanceChange == nil || point.FXChange == nil {
			t.Fatalf("incomplete change history: %+v", point)
		}
		latest := callMCPDemoTool[mcpNetWorthHistory](t, session, "net_worth_history", mcpMonthRange{})
		previous := latest.Snapshots[len(latest.Snapshots)-2]
		if math.Abs(point.Total-previous.Total-*point.BalanceChange-*point.FXChange) > 0.0003 {
			t.Fatalf("change does not reconcile with net worth: %+v", point)
		}
	})

	t.Run("read filtered Cash Flow across months", func(t *testing.T) {
		input := mcpCashFlowInput{
			mcpCashFlowPeriod: mcpCashFlowPeriod{FromMonth: "2026-03", ToMonth: "2026-06"},
			Kind:              "expense", Sort: "amount_desc", Limit: 2,
		}
		first := callMCPDemoTool[mcpCashFlow](t, session, "get_cash_flow", input)
		if first.FromMonth != "2026-03" || first.ToMonth != "2026-06" ||
			first.EarliestMonth != "2025-07" || first.LatestMonth != "2026-07" {
			t.Fatalf("unexpected period or journal bounds: %+v", first)
		}
		if len(first.Entries) != 2 || first.Entries[0].Category != "car" || first.Entries[1].Category != "travel" ||
			first.Count <= len(first.Entries) || first.TransferCount != 0 || first.NextAfterID != first.Entries[1].ID {
			t.Fatalf("unexpected sorted expense page: %+v", first)
		}

		input.AfterID = first.NextAfterID
		next := callMCPDemoTool[mcpCashFlow](t, session, "get_cash_flow", input)
		if len(next.Entries) != 2 || next.Entries[0].Category != "rent" || next.Entries[0].ID >= input.AfterID ||
			next.Count != first.Count || next.ByCurrency["RUB"] != first.ByCurrency["RUB"] {
			t.Fatalf("unexpected next page in amount order: %+v", next)
		}

		empty := callMCPDemoTool[mcpCashFlow](t, session, "get_cash_flow", map[string]any{"month": "2026-08"})
		if empty.Count != 0 || empty.EarliestMonth != first.EarliestMonth || empty.LatestMonth != first.LatestMonth {
			t.Fatalf("empty period lost the journal bounds: %+v", empty)
		}
		all := callMCPDemoTool[mcpCashFlow](t, session, "get_cash_flow", map[string]any{"allMonths": true, "kind": "expense", "limit": 1})
		fullPage := callMCPDemoTool[mcpCashFlow](t, session, "get_cash_flow", map[string]any{"allMonths": true, "kind": "expense"})
		if !all.AllMonths || all.Count <= first.Count || len(all.Entries) != 1 || len(fullPage.Entries) != min(all.Count, 25) ||
			all.Count != fullPage.Count || !maps.Equal(all.ByCurrency, fullPage.ByCurrency) {
			t.Fatalf("changing the page size changed totals or counts: %+v", all)
		}
	})

	t.Run("preview, save and deduplicate Cash Flow", func(t *testing.T) {
		read := func() mcpCashFlow {
			return callMCPDemoTool[mcpCashFlow](t, session, "get_cash_flow", map[string]any{"month": month})
		}
		before := read()
		batch := mcpPrepareInput{Entries: []mcpFlowInputRow{
			{mcpFlowFields: mcpFlowFields{Month: month, Direction: "out", Counterparty: "Demo Market", Account: "Honey Pot Bank", Currency: "rub", Amount: 1250}},
			{mcpFlowFields: mcpFlowFields{Month: month, Direction: "in", Counterparty: "Demo Refund", Currency: "USD", Amount: 45.75}},
		}}
		preview := callMCPDemoTool[mcpFlowPreview](t, session, "prepare_cash_flow", batch)
		if !preview.Ready || preview.WouldAdd != 2 || preview.Entries[0].Currency != "RUB" || read().Count != before.Count {
			t.Fatalf("bad preview: %+v", preview)
		}
		save := mcpCashFlowAddInput{DraftID: preview.DraftID}
		saved := callMCPDemoTool[mcpCashFlowAddResult](t, session, "add_cash_flow", save)
		retry := callMCPDemoTool[mcpCashFlowAddResult](t, session, "add_cash_flow", save)
		duplicate := callMCPDemoTool[mcpFlowPreview](t, session, "prepare_cash_flow", batch)
		if duplicate.Status != "duplicate" || duplicate.Ready || duplicate.WouldAdd != 0 || !strings.Contains(duplicate.Message, "Nothing saved") {
			t.Fatalf("duplicate presented as a saveable preview: %+v", duplicate)
		}
		requireMCPDemoToolError(t, session, "add_cash_flow", mcpCashFlowAddInput{DraftID: duplicate.DraftID}, `"status":"not_applied"`)
		after := read()
		if saved.Added != 2 || !slices.Equal(retry.EntryIDs, saved.EntryIDs) || duplicate.Skipped != 2 || after.Count != before.Count+2 {
			t.Fatalf("unexpected import results: saved=%+v retry=%+v count=%d", saved, retry, after.Count)
		}
		if after.ByCurrency["RUB"].Spending-before.ByCurrency["RUB"].Spending != 1250 ||
			after.ByCurrency["USD"].Income-before.ByCurrency["USD"].Income != 45.75 {
			t.Fatalf("unexpected currency totals after import: %+v", after.ByCurrency)
		}
	})

	t.Run("exchange by rate and by amount match the same transfer", func(t *testing.T) {
		snapshot := func() string {
			var raw string
			if err := db.QueryRow("SELECT data FROM snapshots WHERE month = ?", month).Scan(&raw); err != nil {
				t.Fatal(err)
			}
			return raw
		}
		before := snapshot()
		rate := 92.1
		row := mcpFlowInputRow{mcpFlowFields: mcpFlowFields{Month: month, EntryType: "exchange", Account: "Cash", Currency: "EUR",
			Amount: 7, ToAccount: "Acorn Vault", ToCurrency: "RUB"}}
		row.ExchangeRate = &rate
		preview := prepareRows(t, session, row)
		if !preview.Ready || preview.Entries[0].ToAmount != 644.7 || preview.Entries[0].ToTag != "" || preview.Entries[0].EntryType != "transfer" {
			t.Fatalf("bad exchange preview: %+v", preview)
		}
		requireMCPDemoToolError(t, session, "add_cash_flow", map[string]any{"entries": []mcpFlowInputRow{row}}, "")
		saved := callMCPDemoTool[mcpCashFlowAddResult](t, session, "add_cash_flow", mcpCashFlowAddInput{DraftID: preview.DraftID})
		row.ExchangeRate, row.ToAmount = nil, 644.7
		checkDuplicate := func() {
			t.Helper()
			dup := prepareRows(t, session, row)
			if dup.Status != "duplicate" || len(saved.TransferIDs) != 1 || dup.Entries[0].Match.EntryID != saved.TransferIDs[0] {
				t.Fatalf("exchange duplicated: %+v", dup)
			}
		}
		checkDuplicate()
		if _, err := db.Exec("UPDATE flow_entries SET to_amount = ? WHERE id = ?", 7*rate, saved.TransferIDs[0]); err != nil {
			t.Fatal(err)
		}
		checkDuplicate()
		if snapshot() != before {
			t.Fatal("exchange changed the snapshot")
		}
	})

	t.Run("default income tax and intentional zero", func(t *testing.T) {
		row := mcpFlowInputRow{mcpFlowFields: mcpFlowFields{Month: "2027-01", Direction: " In ", Counterparty: " Moonlight Gigs ", Currency: "rub", Amount: 1000}}
		exempt, expense := row, row
		zero := 0.0
		exempt.TaxRate, expense.Direction = &zero, "out"
		preview := prepareRows(t, session, row, exempt, expense)
		if !preview.Ready || preview.WouldAdd != 3 || preview.Entries[0].TaxRate != 6 || *preview.Entries[0].IncomeTax != 60 ||
			preview.Entries[1].TaxRate != 0 || *preview.Entries[1].IncomeTax != 0 || preview.Entries[2].IncomeTax != nil {
			t.Fatalf("bad tax preview: %+v", preview)
		}
		callMCPDemoTool[mcpCashFlowAddResult](t, session, "add_cash_flow", mcpCashFlowAddInput{DraftID: preview.DraftID})
		journal := callMCPDemoTool[mcpCashFlow](t, session, "get_cash_flow", map[string]any{"month": row.Month})
		if journal.ByCurrency["RUB"].Tax != 60 {
			t.Fatalf("bad tax after confirmation: %+v", journal)
		}
	})

	t.Run("list exact names and tags independently", func(t *testing.T) {
		accounts := callMCPDemoTool[mcpAccountList](t, session, "list_accounts", mcpListAccountsInput{Currency: "rub"})
		acorn := slices.IndexFunc(accounts.Accounts, func(option mcpAccountOption) bool { return option.Name == "Acorn Vault" })
		if acorn < 0 || len(accounts.Accounts[acorn].Balances) != 1 ||
			accounts.Accounts[acorn].Balances[0].Currency != "RUB" || !slices.Contains(accounts.Accounts[acorn].Balances[0].Tags, "deposit") {
			t.Fatalf("missing exact receiving account: %+v", accounts)
		}
	})

	t.Run("describe a missing snapshot", func(t *testing.T) {
		const requested = "2026-08"
		result := requireMCPDemoToolError(t, session, "get_snapshot", mcpSnapshotInput{Month: requested}, "No snapshot is saved")
		notice, ok := result.StructuredContent.(map[string]any)
		if !ok || notice["status"] != "snapshot_not_found" || notice["month"] != requested || notice["latestSnapshotMonth"] != month {
			t.Fatalf("unexpected missing snapshot response: %+v", result.StructuredContent)
		}
		requireMCPDemoToolError(t, session, "get_snapshot", mcpSnapshotInput{Month: "08-2026"}, "month must use YYYY-MM format")
	})

	t.Run("only journal additions can write", func(t *testing.T) {
		list, err := session.ListTools(t.Context(), nil)
		if err != nil {
			t.Fatal(err)
		}
		var names []string
		for _, tool := range list.Tools {
			names = append(names, tool.Name)
			if tool.Name != "add_cash_flow" && (tool.Annotations == nil || !tool.Annotations.ReadOnlyHint) {
				t.Fatalf("unexpected writable tool %s", tool.Name)
			}
		}
		slices.Sort(names)
		if !slices.Equal(names, []string{"add_cash_flow", "get_cash_flow", "get_snapshot", "list_accounts", "net_worth_history", "prepare_cash_flow"}) {
			t.Fatalf("unexpected tools: %v", names)
		}
		latest := callMCPDemoTool[mcpSnapshot](t, session, "get_snapshot", mcpSnapshotInput{})
		if latest.Month != month || latest.LatestSnapshotMonth != month || len(latest.Balances) == 0 {
			t.Fatalf("unexpected snapshot: %+v", latest)
		}
	})

	t.Run("write tools require opt in", func(t *testing.T) {
		readOnly, err := openMCPDatabase(t.Context(), config, true, false)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { readOnly.Close() })
		client := openMCPTestSession(t, newMCPServer(readOnly, mcpOptions{demo: true}))
		tools, err := client.ListTools(t.Context(), nil)
		if err != nil {
			t.Fatal(err)
		}
		var names []string
		for _, tool := range tools.Tools {
			names = append(names, tool.Name)
		}
		slices.Sort(names)
		if !slices.Equal(names, []string{"get_cash_flow", "get_snapshot", "list_accounts", "net_worth_history"}) {
			t.Fatalf("unexpected read-only tools: %v", names)
		}
		if _, err := readOnly.ExecContext(t.Context(), "DELETE FROM flow_entries WHERE 0"); err == nil {
			t.Fatal("expected a read-only SQLite connection")
		}
	})
}

func TestJournalConfirmationAndReplay(t *testing.T) {
	db := newMigratedTestDB(t, filepath.Join(t.TempDir(), "journal.db"))
	session := openMCPTestSession(t, newMCPServer(db, mcpOptions{write: true}))
	row := func(name string) mcpFlowInputRow {
		return mcpFlowInputRow{mcpFlowFields: mcpFlowFields{Month: "2026-07", Direction: "out", Counterparty: name, Currency: "BTC", Amount: 0.00001}}
	}
	prepare := func(names ...string) mcpFlowPreview {
		var entries []mcpFlowInputRow
		for _, name := range names {
			entries = append(entries, row(name))
		}
		return callMCPDemoTool[mcpFlowPreview](t, session, "prepare_cash_flow", mcpPrepareInput{Entries: entries})
	}
	a := prepare("A")
	add := mcpCashFlowAddInput{DraftID: a.DraftID}
	saved := callMCPDemoTool[mcpCashFlowAddResult](t, session, "add_cash_flow", add)
	other := openMCPTestSession(t, newMCPServer(db, mcpOptions{write: true}))
	repeated := callMCPDemoTool[mcpCashFlowAddResult](t, other, "add_cash_flow", add)
	if repeated.Status != "saved_to_journal" || !slices.Equal(repeated.EntryIDs, saved.EntryIDs) {
		t.Fatalf("lost receipt: %+v", repeated)
	}
	p := prepare("A", "B")
	if !p.Ready || p.WouldAdd != 1 || p.Skipped != 1 {
		t.Fatalf("bad mixed preview: %+v", p)
	}
	if _, err := db.Exec("UPDATE flow_entries SET counterparty='B' WHERE id=?", saved.EntryIDs[0]); err != nil {
		t.Fatal(err)
	}
	// The number of duplicates stayed the same, but the identities changed.
	requireMCPDemoToolError(t, session, "add_cash_flow", mcpCashFlowAddInput{DraftID: p.DraftID}, "matching journal entries changed")
	out := callMCPDemoTool[mcpCashFlow](t, session, "get_cash_flow", map[string]any{"allMonths": true})
	if out.Count != 1 || out.ByCurrency["BTC"].Spending != 0.00001 {
		t.Fatalf("wrong entries or precision: %+v", out)
	}
}

func TestHistoryRequiresQuoteForNewBase(t *testing.T) {
	db := newMigratedTestDB(t, ":memory:")
	if _, err := db.Exec(`INSERT OR REPLACE INTO settings VALUES ('master_data','{"baseCurrency":"EUR"}');
        INSERT INTO snapshots(month,data) VALUES ('2026-07','{"rates":{"USD":1,"RUB":0.01},"organizations":[{"name":"Bank","balances":[{"currency":"USD","amount":100}]}]}')`); err != nil {
		t.Fatal(err)
	}
	session := openMCPTestSession(t, newMCPServer(db, mcpOptions{}))
	requireMCPDemoToolError(t, session, "net_worth_history", mcpMonthRange{}, "missing or zero USD to EUR exchange rate")
}

func prepareRows(t *testing.T, session *mcp.ClientSession, entries ...mcpFlowInputRow) mcpFlowPreview {
	t.Helper()
	return callMCPDemoTool[mcpFlowPreview](t, session, "prepare_cash_flow", mcpPrepareInput{Entries: entries})
}

func TestMCPCompleteBatchesOnly(t *testing.T) {
	db := newMigratedTestDB(t, ":memory:")
	server := newMCPServer(db, mcpOptions{write: true})
	session := openMCPTestSession(t, server)
	other := openMCPTestSession(t, server)
	row := mcpFlowInputRow{mcpFlowFields: mcpFlowFields{Month: "2026-07", Direction: "in", Counterparty: "Company", Amount: 100, Currency: "USD"}}
	ready := prepareRows(t, session, row)
	stale := mcpCashFlowAddInput{DraftID: ready.DraftID}
	requireMCPDemoToolError(t, other, "add_cash_flow", stale, "Nothing written")
	rate := 6.0
	conflict := row
	conflict.ToAccount, conflict.ToCurrency, conflict.ToAmount, conflict.TaxRate = "Bank", "RUB", 9000, &rate
	for _, kind := range []string{"", "external", "transfer", "exchange"} {
		conflict.EntryType = kind
		p := prepareRows(t, session, row, conflict)
		if p.Status != "needs_clarification" || p.Ready || p.DraftID != "" || len(p.Issues) != 1 ||
			p.Issues[0].Row != 2 || p.Issues[0].Entry.Counterparty != row.Counterparty || *p.Issues[0].Entry.TaxRate != 6 {
			t.Fatalf("ambiguous movement: %+v", p)
		}
	}
	requireMCPDemoToolError(t, session, "add_cash_flow", stale, "Nothing written")
	invalid := row
	invalid.Amount = 0
	if p := prepareRows(t, session, invalid); p.DraftID != "" || p.Ready {
		t.Fatalf("invalid preview allocated a draft: %+v", p)
	}
	batch := slices.Repeat([]mcpFlowInputRow{row}, 51)
	requireMCPDemoToolError(t, session, "prepare_cash_flow", mcpPrepareInput{Entries: batch}, "1 to 50")
	first := prepareRows(t, session, batch[:50]...)
	if !first.Ready || first.WouldAdd != 1 || first.Skipped != 49 {
		t.Fatalf("maximum batch did not preview correctly: %+v", first)
	}
	second := prepareRows(t, session, row)
	parallel := prepareRows(t, other, row)
	requireMCPDemoToolError(t, session, "add_cash_flow", mcpCashFlowAddInput{DraftID: first.DraftID}, "Nothing written")
	callMCPDemoTool[mcpCashFlowAddResult](t, session, "add_cash_flow", mcpCashFlowAddInput{DraftID: second.DraftID})
	requireMCPDemoToolError(t, other, "add_cash_flow", mcpCashFlowAddInput{DraftID: parallel.DraftID}, "matching journal entries changed")
}

func TestMCPJournalMatches(t *testing.T) {
	db := newMigratedTestDB(t, ":memory:")
	session := openMCPTestSession(t, newMCPServer(db, mcpOptions{write: true}))
	if _, err := db.Exec(`INSERT INTO snapshots(month,data) VALUES ('2026-07','broken')`); err != nil {
		t.Fatal(err)
	}
	row := mcpFlowInputRow{mcpFlowFields: mcpFlowFields{Month: "2026-07", Account: "Bank", Direction: "out", Counterparty: "Shop", Currency: "USD", Amount: 40}}
	existing, err := insertFlowEntry(t.Context(), db, FlowEntryRequest{Month: row.Month, Account: row.Account, EntryType: "external", Direction: "out", Counterparty: "Shop", Currency: "USD", Amount: 40})
	if err != nil {
		t.Fatal(err)
	}
	id, _ := existing.LastInsertId()
	tagged, different := row, row
	tagged.Tag, different.Account = "cash", "Other"
	p := prepareRows(t, session, tagged, row, different, different)
	if !p.Ready || p.Skipped != 2 || p.Entries[0].Action != "add" || !p.Entries[0].Match.DifferentTags ||
		p.Entries[0].Match.EntryID != id || p.Entries[1].Action != "skip" || p.Entries[1].Match.EntryID != id ||
		p.Entries[2].Match != nil || p.Entries[3].Match.PreviousRow != 3 {
		t.Fatalf("unexpected row decisions: %+v", p)
	}
	repeat := row
	repeat.AllowDuplicate = true
	p = prepareRows(t, session, row, repeat)
	if p.WouldAdd != 1 || p.Entries[1].Action != "add" || p.Entries[1].Match.EntryID != id {
		t.Fatalf("intentional repeat was lost: %+v", p)
	}
	add := mcpCashFlowAddInput{DraftID: p.DraftID}
	for range 2 {
		callMCPDemoTool[mcpCashFlowAddResult](t, session, "add_cash_flow", add)
	}
	flow := callMCPDemoTool[mcpCashFlow](t, session, "get_cash_flow", map[string]any{"month": row.Month})
	if flow.Count != 2 || flow.ByCurrency["USD"].Spending != 80 {
		t.Fatalf("wrong expense after replay: %+v", flow)
	}
}

func TestMCPLinkedTradesWithoutAccountsOrSnapshots(t *testing.T) {
	db := newMigratedTestDB(t, ":memory:")
	session := openMCPTestSession(t, newMCPServer(db, mcpOptions{write: true}))
	buy := mcpFlowInputRow{mcpFlowFields: mcpFlowFields{Month: "2027-01", EntryType: "exchange", Account: "Bank", Currency: "RUB", Amount: 91, ToAccount: "Wallet", ToCurrency: "USDT", ToAmount: 1}}
	trade := mcpFlowInputRow{mcpFlowFields: mcpFlowFields{Month: "2027-01", EntryType: "exchange", Account: "Wallet", Currency: "USDT", Amount: 1, ToAccount: "Wallet", ToCurrency: "BTC", ToAmount: 0.00000001}}
	p := prepareRows(t, session, buy, trade)
	if !p.Ready || p.WouldAdd != 2 {
		t.Fatalf("unexpected linked preview: %+v", p)
	}
	result := callMCPDemoTool[mcpCashFlowAddResult](t, session, "add_cash_flow", mcpCashFlowAddInput{DraftID: p.DraftID})
	trade.ToAmount = 0.00000002
	next := prepareRows(t, session, buy, trade)
	if len(result.TransferIDs) != 2 || next.WouldAdd != 1 || next.Entries[1].ToAmount != trade.ToAmount {
		t.Fatalf("lost crypto precision: %+v", next)
	}
	requireMCPDemoToolError(t, session, "get_snapshot", mcpSnapshotInput{Month: trade.Month}, "no saved snapshots")
}

func TestMCPHistoryClosedCurrency(t *testing.T) {
	db := newMigratedTestDB(t, ":memory:")
	if _, err := db.Exec(`INSERT OR REPLACE INTO settings VALUES ('master_data','{"baseCurrency":"RUB","secondaryCurrency":"EUR"}');
	INSERT INTO snapshots(month,data) VALUES
	('2028-01','{"rates":{"USD":90,"RUB":1},"organizations":[{"name":"Bank","balances":[{"currency":"USD","amount":100}]}]}'),
	('2028-02','{"rates":{"RUB":1,"EUR":100},"organizations":[{"name":"Bank","balances":[{"currency":"RUB","amount":9000}]}]}')`); err != nil {
		t.Fatal(err)
	}
	session := openMCPTestSession(t, newMCPServer(db, mcpOptions{}))
	all := callMCPDemoTool[mcpNetWorthHistory](t, session, "net_worth_history", mcpMonthRange{})
	jan, feb := all.Snapshots[0], all.Snapshots[1]
	if jan.Total != 9000 || jan.Secondary != nil || !strings.Contains(jan.SecondaryUnavailable, "EUR") ||
		feb.Total != 9000 || *feb.Secondary != 90 || feb.FXChange != nil || feb.BalanceChange != nil || !strings.Contains(feb.ChangeUnavailable, "USD") {
		t.Fatalf("incorrect missing quotes: %+v", all)
	}
	if _, err := db.Exec(`UPDATE snapshots SET data = json_set(data, '$.rates.USD',90) WHERE month='2028-02'`); err != nil {
		t.Fatal(err)
	}
	readFeb := func() mcpNetWorthPoint {
		return callMCPDemoTool[mcpNetWorthHistory](t, session, "net_worth_history", mcpMonthRange{FromMonth: "2028-02", ToMonth: "2028-02"}).Snapshots[0]
	}
	feb = readFeb()
	if feb.PreviousMonth != "2028-01" || *feb.BalanceChange != 0 || *feb.FXChange != 0 || *feb.Secondary != 90 || feb.ChangeUnavailable != "" {
		t.Fatalf("unnecessary Jan EUR rate: %+v", feb)
	}
	if _, err := db.Exec(`UPDATE snapshots SET data = json_remove(data, '$.rates.USD') WHERE month='2028-01'`); err != nil {
		t.Fatal(err)
	}
	if feb = readFeb(); feb.Total != 9000 || feb.BalanceChange != nil || feb.FXChange != nil || !strings.Contains(feb.ChangeUnavailable, "USD") {
		t.Fatalf("missing previous USD rate: %+v", feb)
	}
}

func TestMCPReceiptFailureRollsBackBatch(t *testing.T) {
	db := newMigratedTestDB(t, ":memory:")
	session := openMCPTestSession(t, newMCPServer(db, mcpOptions{write: true}))
	if _, err := db.Exec(`CREATE TRIGGER fail_receipt BEFORE INSERT ON mcp_cash_flow_receipts
		BEGIN SELECT RAISE(ABORT, 'receipt failed'); END`); err != nil {
		t.Fatal(err)
	}
	a := mcpFlowInputRow{mcpFlowFields: mcpFlowFields{Month: "2026-07", Direction: "out", Counterparty: "Shop", Amount: 40, Currency: "USD"}}
	b := a
	b.Month = "2026-08"
	preview := prepareRows(t, session, a, b)
	add := mcpCashFlowAddInput{DraftID: preview.DraftID}
	requireMCPDemoToolError(t, session, "add_cash_flow", add, "receipt failed")
	read := func() int {
		return callMCPDemoTool[mcpCashFlow](t, session, "get_cash_flow", map[string]any{"allMonths": true}).Count
	}
	if read() != 0 {
		t.Fatal("journal entries committed without a receipt")
	}
	if _, err := db.Exec("DROP TRIGGER fail_receipt"); err != nil {
		t.Fatal(err)
	}
	saved := callMCPDemoTool[mcpCashFlowAddResult](t, session, "add_cash_flow", add)
	if saved.Added != 2 || read() != 2 {
		t.Fatalf("could not retry failed transaction: %+v", saved)
	}
}
