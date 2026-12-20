package main

import (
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
	private := []string{"private bank", "legacy wallet", "closed bank", "historical only"}
	prepare := func(row mcpFlowInputRow) mcpFlowPreview {
		t.Helper()
		return callMCPDemoTool[mcpFlowPreview](t, session, "prepare_cash_flow", mcpPrepareInput{Entries: []mcpFlowInputRow{row}}, private...)
	}
	snapshot := callMCPDemoTool[mcpSnapshot](t, session, "get_snapshot", mcpSnapshotInput{}, private...)
	if len(snapshot.Balances) != 3 || snapshot.Balances[0].Organization != "Main Bank" || snapshot.Balances[0].Amount != 300 {
		t.Fatalf("unexpected balances: %+v", snapshot)
	}
	automatic := snapshot.Balances[1].Organization
	if automatic == "" || automatic == snapshot.Balances[2].Organization {
		t.Fatal("missing or ambiguous automatic aliases")
	}
	old := callMCPDemoTool[mcpSnapshot](t, session, "get_snapshot", mcpSnapshotInput{Month: "2026-07"}, private...)
	if old.Balances[0].Organization != "Old" {
		t.Fatalf("lost archived alias: %+v", old)
	}
	list := callMCPDemoTool[mcpAccountList](t, session, "list_accounts", mcpListAccountsInput{Currency: "eur"}, private...)
	if len(list.Accounts) != 1 || list.Accounts[0].Name != automatic {
		t.Fatalf("inconsistent account list: %+v", list)
	}

	row := mcpFlowInputRow{mcpFlowFields: mcpFlowFields{Month: "2026-08", EntryType: "exchange", Account: " main BANK ",
		Currency: "USD", Amount: 100, ToAccount: automatic, ToCurrency: "EUR", ToAmount: 90}}
	preview := prepare(row)
	if !preview.Ready || preview.Entries[0].Account != "Main Bank" || preview.Entries[0].ToAccount != automatic {
		t.Fatalf("bad alias preview: %+v", preview)
	}
	add := mcpCashFlowAddInput{DraftID: preview.DraftID}
	saved := callMCPDemoTool[mcpCashFlowAddResult](t, session, "add_cash_flow", add, private...)
	rows, err := readFlowEntries(t.Context(), db, "")
	if err != nil || len(rows) != 1 || rows[0].Account != "Private Bank" || rows[0].ToAccount != "Legacy Wallet" {
		t.Fatalf("wrong stored transfer: %+v, %v", rows, err)
	}
	journal := callMCPDemoTool[mcpCashFlow](t, session, "get_cash_flow", map[string]any{"includeEntries": true}, private...)
	if journal.Entries[0].Account != "Main Bank" || journal.Entries[0].ToAccount != automatic {
		t.Fatalf("inconsistent journal: %+v", journal)
	}
	repeat := prepare(row)
	if repeat.Status != "duplicate" || repeat.Entries[0].Match.EntryID != saved.EntryIDs[0] {
		t.Fatalf("duplicate check bypassed: %+v", repeat)
	}
	for _, name := range []string{"unknown", "Private Bank"} {
		invalid := row
		invalid.Account = name
		p := prepare(invalid)
		if p.Status != "needs_clarification" || p.DraftID != "" {
			t.Fatalf("accepted unknown alias: %+v", p)
		}
	}
	reconnected := openMCPTestSession(t, newMCPServer(db, opts))
	callMCPDemoTool[mcpCashFlowAddResult](t, reconnected, "add_cash_flow", add, private...)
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

func TestMCPCashFlowAliasesAndComments(t *testing.T) {
	db := newMigratedTestDB(t, ":memory:")
	if _, err := db.Exec(`INSERT OR REPLACE INTO settings VALUES ('master_data',
		'{"organizations":["Private shop"],"cashFlow":{"sources":[" Private employer ","Private shop"],
		"taxRates":{"Private employer":6},"mcpAliases":{"Private employer":"Work"},
		"categories":["Private A","Private B"],"mcpCategoryAliases":{"Private A":"Food"}}}');
		INSERT INTO flow_entries(month, direction, counterparty, account, currency, amount, comment, category, tag) VALUES
		('2026-07','out','PRIVATE SHOP','Private shop','USD',14,'Private note','PRIVATE A','Cash'),
		('2026-07','out','Private historical','','USD',15,'Private note','Private old category','')`); err != nil {
		t.Fatal(err)
	}
	opts := mcpOptions{anonymizeAccountNames: true, write: true}
	server := newMCPServer(db, opts)
	session := openMCPTestSession(t, server)
	categories := callMCPDemoTool[mcpCategoryList](t, session, "list_categories", struct{}{}, "private").Categories
	if len(categories) != 2 || !strings.HasPrefix(categories[0], "Category ") || categories[1] != "Food" {
		t.Fatalf("unexpected category aliases: %v", categories)
	}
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
	if flow.Entries[0].Category != "Food" || flow.Entries[0].Tag != "Cash" || flow.Entries[1].Category == "" {
		t.Fatalf("unexpected journal labels: %+v", flow)
	}
	prepare := func(rows ...mcpFlowInputRow) mcpFlowPreview {
		t.Helper()
		return callMCPDemoTool[mcpFlowPreview](t, session, "prepare_cash_flow", mcpPrepareInput{Entries: rows}, "private", "comment")
	}
	existing := mcpFlowInputRow{mcpFlowFields: flow.Entries[0].mcpFlowFields}
	existing.Comment = "Private note"
	if p := prepare(existing); p.Status != "duplicate" {
		t.Fatalf("case changes bypassed duplicate detection: %+v", p)
	}
	row := mcpFlowInputRow{mcpFlowFields: mcpFlowFields{Month: "2026-07", Direction: "in", Counterparty: " work ",
		Currency: "USD", Amount: 100, Comment: "Private note", Category: " food ", Tag: "Cash"}}
	shop, historical := row, row
	shop.Counterparty, historical.Counterparty = automatic, flow.Entries[1].Counterparty
	shop.Category, historical.Category = categories[0], flow.Entries[1].Category
	preview := prepare(row, shop, historical)
	if !preview.Ready || preview.Entries[0].Counterparty != "Work" || preview.Entries[0].TaxRate != 6 ||
		preview.Entries[0].Category != "Food" || preview.Entries[0].Tag != "Cash" {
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
	expectedCategories := []string{"Private A", "Private B", "Private old category"}
	for i, name := range []string{"Private employer", "Private shop", "Private historical"} {
		if entry := original.Entries[2+i]; entry.Counterparty != name || entry.Comment != row.Comment || entry.Category != expectedCategories[i] {
			t.Fatalf("wrong journal entry: %+v", entry)
		}
	}

	badName, badAccount, badAmount, badCategory := row, row, row, row
	badCategory.Category = "Private A"
	badName.Counterparty, badName.Account = "Private employer", "Private shop"
	badAccount.Account, badAmount.Amount = "Private shop", -1
	if p := prepare(badName, badAccount, badAmount, badCategory); p.Ready || len(p.Issues) != 4 || p.Status != "needs_clarification" {
		t.Fatalf("invalid rows accepted: %+v", p)
	}
	other := openMCPTestSession(t, server)
	sourceOnly, categoryOnly := row, row
	sourceOnly.Counterparty, categoryOnly.Category = automatic, categories[0]
	if p := prepareRows(t, other, sourceOnly, categoryOnly); len(p.Issues) != 2 {
		t.Fatal("temporary aliases shared between clients")
	}

	shop.Amount++
	removed := prepare(shop)
	if _, err := db.Exec(`UPDATE settings SET value=json_remove(value,'$.cashFlow.categories[1]') WHERE key='master_data'`); err != nil {
		t.Fatal(err)
	}
	requireMCPDemoToolError(t, session, "add_cash_flow", mcpCashFlowAddInput{DraftID: removed.DraftID}, "aliases changed")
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

func TestMCPAnonymizedErrors(t *testing.T) {
	db := newMigratedTestDB(t, ":memory:")
	if _, err := db.Exec(`INSERT OR REPLACE INTO settings VALUES ('master_data',
		'{"cashFlow":{"sources":["Private shop"],"mcpAliases":{"Private shop":"Store"}}}');
		INSERT INTO snapshots(month,data) VALUES ('2026-07',
		'{"organizations":[{"name":"Private bank","balances":[{"currency":"Private text","amount":15}]}]}');
		CREATE TRIGGER reject_save BEFORE INSERT ON flow_entries BEGIN SELECT RAISE(ABORT, 'Private shop'); END`); err != nil {
		t.Fatal(err)
	}
	session := openMCPTestSession(t, newMCPServer(db, mcpOptions{anonymizeAccountNames: true, write: true}))
	for _, tool := range []string{"get_snapshot", "list_accounts", "net_worth_history"} {
		requireMCPDemoToolError(t, session, tool, struct{}{}, "currency code", "private")
	}
	requireMCPDemoToolError(t, session, "get_cash_flow", map[string]any{"Private value": true}, "could not complete", "private")
	requireMCPDemoToolError(t, session, "add_cash_flow", mcpCashFlowAddInput{DraftID: "Private value"}, "Nothing written", "private")
	row := mcpFlowInputRow{mcpFlowFields: mcpFlowFields{Month: "2026-07", Counterparty: "Store",
		Direction: "out", Currency: "USD", Amount: 1, Comment: "Private note"}}
	p := prepareRows(t, session, row)
	requireMCPDemoToolError(t, session, "add_cash_flow", mcpCashFlowAddInput{DraftID: p.DraftID}, "could not verify", "private")
	row.Currency = "Private text"
	p = callMCPDemoTool[mcpFlowPreview](t, session, "prepare_cash_flow", mcpPrepareInput{Entries: []mcpFlowInputRow{row}}, "private")
	if p.Ready || len(p.Issues) != 1 || p.Issues[0].Entry != nil {
		t.Fatalf("echoed invalid input: %+v", p)
	}
	if _, err := db.Exec(`DROP TRIGGER reject_save;
		INSERT INTO flow_entries(month, direction, counterparty, currency, amount)
		VALUES ('2026-07','out','Private shop','Private text',1);
		UPDATE snapshots SET month='Private month'`); err != nil {
		t.Fatal(err)
	}
	requireMCPDemoToolError(t, session, "get_cash_flow", struct{}{}, "currency code", "private")
	requireMCPDemoToolError(t, session, "get_snapshot", struct{}{}, "stored month", "private")
}
