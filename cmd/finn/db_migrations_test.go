package main

import (
	"encoding/json"
	"math"
	"testing"
)

func TestSQLMigrationsBootstrapDemoData(t *testing.T) {
	db := newMigratedTestDB(t, ":memory:")
	if err := seedDemo(db); err != nil {
		t.Fatal(err)
	}

	assertQueryCount(t, db, "SELECT COUNT(*) FROM snapshots", 14)
	assertQueryCount(t, db, "SELECT COUNT(*) FROM flow_entries", 71)
	assertQueryCount(t, db, "SELECT COUNT(*) FROM flow_entries WHERE entry_type = 'external' AND direction = 'in' AND currency = 'USD' AND amount = 3000 AND category = 'salary'", 13)
	assertQueryCount(t, db, "SELECT COUNT(*) FROM flow_entries WHERE entry_type = 'external' AND direction = 'out' AND currency = 'RUB' AND amount = 90000 AND category = 'rent'", 13)
	assertQueryCount(t, db, "SELECT COUNT(*) FROM flow_entries WHERE entry_type = 'transfer' AND currency = 'USD' AND to_currency = 'RUB'", 13)
	assertQueryCount(t, db, "SELECT COUNT(*) FROM flow_entries WHERE month = '2026-03' AND direction = 'out' AND currency = 'RUB' AND amount = 600000 AND category = 'car'", 1)
	assertQueryCount(t, db, "SELECT COUNT(*) FROM flow_entries WHERE month = '2026-05' AND direction = 'in' AND currency = 'USD' AND amount = 5000 AND category = 'bonus'", 1)
	assertQueryCount(t, db, "SELECT COUNT(*) FROM flow_entries WHERE tag = '' OR (entry_type = 'transfer' AND to_tag = '')", 0)

	var balanceTags, nonYieldingTags string
	if err := db.QueryRow("SELECT json_extract(value, '$.tags'), json_extract(value, '$.nonYieldingTags') FROM settings WHERE key = 'master_data'").Scan(&balanceTags, &nonYieldingTags); err != nil {
		t.Fatal(err)
	}
	if balanceTags != `["deposit","cash","stocks","checking","debt","crypto"]` {
		t.Fatalf("demo balance tags = %s, want the default tags plus crypto", balanceTags)
	}
	if nonYieldingTags != `["checking","cash"]` {
		t.Fatalf("demo non-yielding tags = %s, want checking and cash", nonYieldingTags)
	}

	catalog, err := loadDirectory(t.Context(), db)
	if err != nil {
		t.Fatal(err)
	}
	if catalog.names()[2] != "Acorn Vault" {
		t.Fatal("demo organization 2 should be Acorn Vault")
	}
	rows, err := db.Query("SELECT data FROM snapshots ORDER BY month")
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var previousDeposit float64
	for snapshotIndex := 0; rows.Next(); snapshotIndex++ {
		var snapshotJSON string
		if err := rows.Scan(&snapshotJSON); err != nil {
			t.Fatal(err)
		}
		var snapshot financialSnapshotData
		if err := json.Unmarshal([]byte(snapshotJSON), &snapshot); err != nil {
			t.Fatal(err)
		}
		var deposit float64
		for _, organization := range snapshot.Organizations {
			if organization.ID != float64(2) || organization.Name != "" || len(organization.Balances) == 0 {
				continue
			}
			deposit = numberValue(organization.Balances[0].Amount)
		}
		if deposit == 0 {
			t.Fatalf("snapshot %d has no Acorn Vault deposit", snapshotIndex)
		}
		if snapshotIndex > 0 {
			monthlyReturn := deposit/previousDeposit - 1
			const expectedMonthlyReturn = 0.12 / 12
			if math.Abs(monthlyReturn-expectedMonthlyReturn) > 0.0000001 {
				t.Fatalf("snapshot %d deposit return = %.8f, want 12%% annual rate accrued monthly", snapshotIndex, monthlyReturn)
			}
		}
		previousDeposit = deposit
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
}

func TestSQLMigrationsBackfillCountriesAndAddDebtTagOnce(t *testing.T) {
	db := openTestSQLite(t, ":memory:")
	if err := createDatabaseBaseSchema(db); err != nil {
		t.Fatal(err)
	}

	if _, err := db.Exec(`
		INSERT INTO settings (key, value) VALUES ('master_data', '{"organizations":[{"name":"Bank","country":"RUS"},{"name":"Broker","country":"USA","archivedAt":"2026-07-01T00:00:00Z"}],"tags":["cash","custom"]}');
		INSERT INTO snapshots (month, data) VALUES ('2026-01', '{"comment":"keep me","rates":{"RUB":1},"organizations":[{"id":"bank-id","name":"Bank","balances":[]},{"id":"broker-id","name":"Broker","country":"GBR","balances":[]},{"id":"unknown-id","name":"Unknown","balances":[]}]}');
	`); err != nil {
		t.Fatal(err)
	}

	if _, err := runMigrations(db); err != nil {
		t.Fatal(err)
	}
	var balanceTags string
	if err := db.QueryRow("SELECT json_extract(value, '$.tags') FROM settings WHERE key = 'master_data'").Scan(&balanceTags); err != nil {
		t.Fatal(err)
	}
	if balanceTags != `["cash","custom","debt"]` {
		t.Fatalf("migrated balance tags = %s, want cash, custom, and debt", balanceTags)
	}

	var snapshotJSON string
	if err := db.QueryRow("SELECT data FROM snapshots WHERE month = '2026-01'").Scan(&snapshotJSON); err != nil {
		t.Fatal(err)
	}
	var snapshot financialSnapshotData
	if err := json.Unmarshal([]byte(snapshotJSON), &snapshot); err != nil {
		t.Fatal(err)
	}
	if snapshot.Comment != "keep me" {
		t.Fatalf("comment = %q, want preserved value", snapshot.Comment)
	}
	if got := snapshot.Organizations[0].Country; got != "RUS" {
		t.Fatalf("backfilled country = %q, want RUS", got)
	}
	if got := snapshot.Organizations[1].Country; got != "GBR" {
		t.Fatalf("existing country = %q, want GBR", got)
	}
	if got := snapshot.Organizations[2].Country; got != "" {
		t.Fatalf("unknown country = %q, want empty", got)
	}

	assertQueryCount(t, db, "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'flow_entries'", 1)
	assertQueryCount(t, db, "SELECT COUNT(*) FROM pragma_table_info('flow_entries') WHERE name IN ('tax_rate', 'entry_type')", 2)

	applied, err := runMigrations(db)
	if err != nil {
		t.Fatal(err)
	}
	if len(applied) != 0 {
		t.Fatalf("second pass applied migrations = %+v, want none", applied)
	}

	assertQueryCount(t, db, "SELECT COUNT(*) FROM schema_migrations WHERE version = 1", 1)
}
