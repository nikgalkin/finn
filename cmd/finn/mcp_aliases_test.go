package main

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestMCPAccountAliases(t *testing.T) {
	db := newMigratedTestDB(t, ":memory:")
	if _, err := db.Exec(`INSERT OR REPLACE INTO settings(key,value) VALUES ('master_data',
		'{"organizations":[{"name":"Private Bank","mcpAlias":"Main Bank"},"Legacy Wallet",{"name":"Closed Bank","mcpAlias":"Old","archivedAt":"2026"}]}');
		INSERT INTO snapshots(month,data) VALUES ('2026-08','{"organizations":[
			{"name":"PRIVATE BANK","balances":[{"currency":"USD","amount":300}]},
			{"name":"LEGACY WALLET","balances":[{"currency":"EUR","amount":150}]},
			{"name":"Historical Only","balances":[{"currency":"USD","amount":100}]}
		]}'), ('2026-07','{"organizations":[{"name":"Closed Bank","balances":[{"currency":"USD","amount":200}]}]}')`); err != nil {
		t.Fatal(err)
	}
	opts := mcpOptions{write: true, anonymizeAccountNames: true}
	session := openMCPTestSession(t, newMCPServer(db, opts))
	checkMasked := func(value any) {
		t.Helper()
		raw, err := json.Marshal(value)
		if err != nil {
			t.Fatal(err)
		}
		for _, name := range []string{"private bank", "legacy wallet", "closed bank", "historical only"} {
			if strings.Contains(strings.ToLower(string(raw)), name) {
				t.Fatalf("exposed account name in %s", raw)
			}
		}
	}
	snapshot := callMCPDemoTool[mcpSnapshot](t, session, "get_snapshot", mcpSnapshotInput{})
	checkMasked(snapshot)
	if len(snapshot.Balances) != 3 || snapshot.Balances[0].Organization != "Main Bank" || snapshot.Balances[0].Amount != 300 {
		t.Fatalf("unexpected balances: %+v", snapshot)
	}
	automatic := snapshot.Balances[1].Organization
	if automatic == "" || automatic == snapshot.Balances[2].Organization {
		t.Fatal("missing or ambiguous automatic aliases")
	}
	old := callMCPDemoTool[mcpSnapshot](t, session, "get_snapshot", mcpSnapshotInput{Month: "2026-07"})
	checkMasked(old)
	if old.Balances[0].Organization != "Old" {
		t.Fatalf("lost archived alias: %+v", old)
	}
	list := callMCPDemoTool[mcpAccountList](t, session, "list_accounts", mcpListAccountsInput{Currency: "eur"})
	checkMasked(list)
	if len(list.Accounts) != 1 || list.Accounts[0].Name != automatic {
		t.Fatalf("inconsistent account list: %+v", list)
	}

	row := mcpFlowInputRow{mcpFlowFields: mcpFlowFields{Month: "2026-08", EntryType: "exchange", Account: " main BANK ",
		Currency: "USD", Amount: 100, ToAccount: automatic, ToCurrency: "EUR", ToAmount: 90}}
	preview := prepareRows(t, session, row)
	checkMasked(preview)
	if !preview.Ready || preview.Entries[0].Account != "Main Bank" || preview.Entries[0].ToAccount != automatic {
		t.Fatalf("bad alias preview: %+v", preview)
	}
	add := mcpCashFlowAddInput{DraftID: preview.DraftID}
	saved := callMCPDemoTool[mcpCashFlowAddResult](t, session, "add_cash_flow", add)
	checkMasked(saved)
	rows, err := readFlowEntries(t.Context(), db, "")
	if err != nil || len(rows) != 1 || rows[0].Account != "Private Bank" || rows[0].ToAccount != "Legacy Wallet" {
		t.Fatalf("wrong stored transfer: %+v, %v", rows, err)
	}
	journal := callMCPDemoTool[mcpCashFlow](t, session, "get_cash_flow", map[string]any{"includeEntries": true})
	checkMasked(journal)
	if journal.Entries[0].Account != "Main Bank" || journal.Entries[0].ToAccount != automatic {
		t.Fatalf("inconsistent journal: %+v", journal)
	}
	repeat := prepareRows(t, session, row)
	checkMasked(repeat)
	if repeat.Status != "duplicate" || repeat.Entries[0].Match.EntryID != saved.EntryIDs[0] {
		t.Fatalf("duplicate check bypassed: %+v", repeat)
	}
	for _, name := range []string{"unknown", "Private Bank"} {
		invalid := row
		invalid.Account = name
		p := prepareRows(t, session, invalid)
		checkMasked(p)
		if p.Status != "needs_clarification" || p.DraftID != "" {
			t.Fatalf("accepted unknown alias: %+v", p)
		}
	}
	invalid := row
	invalid.Amount = -1
	checkMasked(prepareRows(t, session, invalid))

	reconnected := openMCPTestSession(t, newMCPServer(db, opts))
	checkMasked(callMCPDemoTool[mcpCashFlowAddResult](t, reconnected, "add_cash_flow", add))
	if prepareRows(t, reconnected, row).Ready {
		t.Fatal("accepted automatic alias from another connection")
	}
	plain := openMCPTestSession(t, newMCPServer(db, mcpOptions{}))
	original := callMCPDemoTool[mcpSnapshot](t, plain, "get_snapshot", mcpSnapshotInput{})
	if original.Balances[0].Organization != "PRIVATE BANK" {
		t.Fatal("normal connection or snapshot was changed")
	}
}

func TestMCPAliasRemappingInvalidatesConfirmation(t *testing.T) {
	db := newMigratedTestDB(t, ":memory:")
	update := func(name string) {
		t.Helper()
		if _, err := db.Exec(`INSERT OR REPLACE INTO settings(key,value) VALUES ('master_data',
			json_object('organizations',json_array(json_object('name',?,'mcpAlias','Wallet')),
				'cashFlow',json('{"sources":["Jobs"],"mcpAliases":{"Jobs":"Work"},"taxRates":{"Jobs":6}}')))`, name); err != nil {
			t.Fatal(err)
		}
	}
	update("First")
	session := openMCPTestSession(t, newMCPServer(db, mcpOptions{write: true, anonymizeAccountNames: true}))
	row := mcpFlowInputRow{mcpFlowFields: mcpFlowFields{Month: "2026-08", Direction: "in", Counterparty: "Work", Account: "Wallet", Currency: "USD", Amount: 100}}
	p := prepareRows(t, session, row)
	if !p.Ready || p.Entries[0].IncomeTax == nil || *p.Entries[0].IncomeTax != 6 {
		t.Fatalf("bad income preview: %+v", p)
	}
	update("Second")
	stale := mcpCashFlowAddInput{DraftID: p.DraftID}
	requireMCPDemoToolError(t, session, "add_cash_flow", stale, "aliases changed")
	p = prepareRows(t, session, row)
	callMCPDemoTool[mcpCashFlowAddResult](t, session, "add_cash_flow", mcpCashFlowAddInput{DraftID: p.DraftID})
	rows, err := readFlowEntries(t.Context(), db, "")
	if err != nil || len(rows) != 1 || rows[0].Account != "Second" {
		t.Fatalf("stale approval used: %+v, %v", rows, err)
	}
}

func TestMCPAnonymizedCashFlowPeriods(t *testing.T) {
	db := newMigratedTestDB(t, ":memory:")
	if _, err := db.Exec(`INSERT INTO flow_entries(month, direction, counterparty, currency, amount, comment) VALUES
		('2026-06','in','Private source','USD',200,'Private note'),
		('2026-07','out','Private shop','USD',12,'Private note'),
		('2026-07','out','Private shop','USD',35,'Private note')`); err != nil {
		t.Fatal(err)
	}
	session := openMCPTestSession(t, newMCPServer(db, mcpOptions{anonymizeAccountNames: true}))
	for _, test := range []struct {
		input  map[string]any
		count  int
		income float64
	}{
		{map[string]any{"allMonths": true}, 3, 200},
		{map[string]any{"allMonths": true, "limit": 1}, 3, 200},
		{map[string]any{"fromMonth": "2026-06", "toMonth": "2026-07", "kind": "expense", "sort": "amount_desc"}, 2, 0},
		{map[string]any{"month": "2026-07", "limit": 1}, 2, 0},
		{map[string]any{}, 2, 0},
	} {
		out := callMCPDemoTool[mcpCashFlow](t, session, "get_cash_flow", test.input, "entries", "nextAfterId", "private", "counterparty", "comment")
		if out.Count != test.count || out.ByCurrency["USD"] != (mcpCashFlowTotals{Income: test.income, Spending: 47}) {
			t.Fatalf("wrong totals for %v: %+v", test.input, out)
		}
	}
	for _, args := range []map[string]any{
		{"allMonths": true, "includeEntries": true},
		{"fromMonth": "2026-06", "toMonth": "2026-07", "includeEntries": true, "limit": 1, "afterId": 1},
	} {
		requireMCPDemoToolError(t, session, "get_cash_flow", args, "one month only")
	}
	requireMCPDemoToolError(t, session, "get_cash_flow", map[string]any{"allMonths": true, "afterId": 1}, "includeEntries")
	args := map[string]any{"includeEntries": true, "limit": 1, "sort": "amount_desc"}
	first := callMCPDemoTool[mcpCashFlow](t, session, "get_cash_flow", args, "private", "comment")
	if first.Month != "2026-07" || len(first.Entries) != 1 || first.Entries[0].Amount != 35 || first.NextAfterID == 0 {
		t.Fatalf("unexpected detail page: %+v", first)
	}
	args["fromMonth"], args["toMonth"], args["afterId"] = first.Month, first.Month, first.NextAfterID
	next := callMCPDemoTool[mcpCashFlow](t, session, "get_cash_flow", args, "private", "comment")
	if len(next.Entries) != 1 || next.Entries[0].Amount != 12 || next.NextAfterID != 0 ||
		next.Entries[0].Counterparty == "" || next.Entries[0].Counterparty != first.Entries[0].Counterparty {
		t.Fatalf("unexpected second page: %+v", next)
	}
	plain := openMCPTestSession(t, newMCPServer(db, mcpOptions{}))
	summary := callMCPDemoTool[mcpCashFlow](t, plain, "get_cash_flow", map[string]any{"allMonths": true, "includeEntries": false}, "entries", "nextAfterId")
	if summary.Count != 3 {
		t.Fatalf("unexpected plain summary: %+v", summary)
	}
}

func TestMCPCounterpartyAliasesAndComments(t *testing.T) {
	db := newMigratedTestDB(t, ":memory:")
	if _, err := db.Exec(`INSERT OR REPLACE INTO settings VALUES ('master_data',
		'{"organizations":["Private shop"],"cashFlow":{"sources":[" Private employer ","Private shop"],
		"taxRates":{"Private employer":6},"mcpAliases":{"Private employer":"Work"}}}');
		INSERT INTO flow_entries(month, direction, counterparty, account, currency, amount, comment) VALUES
		('2026-07','out','PRIVATE SHOP','Private shop','USD',14,'Private note'),
		('2026-07','out','Private historical','','USD',15,'Private note')`); err != nil {
		t.Fatal(err)
	}
	opts := mcpOptions{anonymizeAccountNames: true, write: true}
	session := openMCPTestSession(t, newMCPServer(db, opts))
	list := callMCPDemoTool[mcpCounterpartyList](t, session, "list_counterparties", struct{}{}, "private")
	if len(list.Counterparties) != 2 || list.Counterparties[1] != "Work" {
		t.Fatalf("unexpected configured aliases: %+v", list)
	}
	read := func() mcpCashFlow {
		t.Helper()
		return callMCPDemoTool[mcpCashFlow](t, session, "get_cash_flow", map[string]any{"includeEntries": true}, "private", "comment")
	}
	flow := read()
	automatic := list.Counterparties[0]
	if len(flow.Entries) != 2 || automatic == "" || automatic != flow.Entries[0].Counterparty || automatic == flow.Entries[0].Account ||
		flow.Entries[1].Counterparty == "" || flow.Entries[1].Counterparty == automatic {
		t.Fatalf("wrong automatic aliases: %+v", flow)
	}
	prepare := func(rows ...mcpFlowInputRow) mcpFlowPreview {
		t.Helper()
		return callMCPDemoTool[mcpFlowPreview](t, session, "prepare_cash_flow", mcpPrepareInput{Entries: rows}, "private", "comment")
	}
	row := mcpFlowInputRow{mcpFlowFields: mcpFlowFields{Month: "2026-07", Direction: "in", Counterparty: " work ", Currency: "USD", Amount: 100, Comment: "Private note"}}
	shop, historical := row, row
	shop.Counterparty, historical.Counterparty = automatic, flow.Entries[1].Counterparty
	preview := prepare(row, shop, historical)
	if !preview.Ready || preview.Entries[0].Counterparty != "Work" || preview.Entries[0].TaxRate != 6 {
		t.Fatalf("bad preview: %+v", preview)
	}
	callMCPDemoTool[mcpCashFlowAddResult](t, session, "add_cash_flow", mcpCashFlowAddInput{DraftID: preview.DraftID}, "private", "comment")
	repeat := prepare(row, shop, historical)
	if repeat.Status != "duplicate" || repeat.Skipped != 3 {
		t.Fatalf("alias or comment disrupted duplicate check: %+v", repeat)
	}
	if out := read(); len(out.Entries) != 5 || out.Entries[2].Counterparty != "Work" {
		t.Fatalf("bad journal: %+v", out)
	}
	plain := openMCPTestSession(t, newMCPServer(db, mcpOptions{}))
	original := callMCPDemoTool[mcpCashFlow](t, plain, "get_cash_flow", mcpCashFlowInput{})
	for i, name := range []string{"Private employer", "Private shop", "Private historical"} {
		if entry := original.Entries[2+i]; entry.Counterparty != name || entry.Comment != row.Comment {
			t.Fatalf("wrong journal entry: %+v", entry)
		}
	}

	badName, badAccount, badAmount := row, row, row
	badName.Counterparty, badName.Account = "Private employer", "Private shop"
	badAccount.Account, badAmount.Amount = "Private shop", -1
	if p := prepare(badName, badAccount, badAmount); p.Ready || len(p.Issues) != 3 || p.Status != "needs_clarification" {
		t.Fatalf("invalid rows accepted: %+v", p)
	}
	reconnected := openMCPTestSession(t, newMCPServer(db, opts))
	if p := prepareRows(t, reconnected, shop); p.Status != "needs_clarification" {
		t.Fatal("automatic counterparty alias survived reconnect")
	}

	row.Amount++
	stale := prepare(row)
	if _, err := db.Exec(`UPDATE settings SET value=json_set(value,'$.cashFlow.mcpAliases',json('{"Private shop":"Work"}')) WHERE key='master_data'`); err != nil {
		t.Fatal(err)
	}
	requireMCPDemoToolError(t, session, "add_cash_flow", mcpCashFlowAddInput{DraftID: stale.DraftID}, "aliases changed")
	if after := read(); after.Count != 5 || after.Entries[0].Counterparty != "Work" || after.Entries[2].Counterparty == "Work" {
		t.Fatalf("stale draft saved or aliases did not refresh: %+v", after)
	}
}
