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
	journal := callMCPDemoTool[mcpCashFlow](t, session, "get_cash_flow", mcpCashFlowInput{})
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
			json_object('organizations',json_array(json_object('name',?,'mcpAlias','Wallet')),'cashFlow',json_object('taxRates',json_object('Jobs',6))))`, name); err != nil {
			t.Fatal(err)
		}
	}
	update("First")
	session := openMCPTestSession(t, newMCPServer(db, mcpOptions{write: true, anonymizeAccountNames: true}))
	row := mcpFlowInputRow{mcpFlowFields: mcpFlowFields{Month: "2026-08", Direction: "in", Counterparty: "Jobs", Account: "Wallet", Currency: "USD", Amount: 100}}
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
