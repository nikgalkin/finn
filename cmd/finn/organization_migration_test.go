package main

import (
	"database/sql"
	"encoding/json"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
)

func beforeDirectory(t *testing.T, path string) *sql.DB {
	t.Helper()
	db := newMigratedTestDB(t, path)
	if _, err := db.Exec("DROP TABLE organizations; DELETE FROM schema_migrations WHERE version=9"); err != nil {
		t.Fatal(err)
	}
	return db
}

func TestOrganizationUpgradeWALAndRecovery(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "upgrade.db")
	db := beforeDirectory(t, path)
	// Keep the pre-009 format independent of the current demo. The second
	// month reverses organization order and omits Cash's historical country.
	if _, err := db.Exec(`
		PRAGMA journal_mode=WAL;
		PRAGMA wal_autocheckpoint=0;
		INSERT INTO settings VALUES ('master_data','{
			"organizations":[{"name":"Bank","country":"USA"},{"name":"Cash","country":"GBR"}],
			"currencies":["USD","GBP"],"tags":["deposit"]
		}');
		INSERT INTO snapshots(month,duration_seconds,data) VALUES
		('2025-01',42,'{"comment":"January","rates":{"USD":1,"GBP":1.25},"organizations":[
			{"id":"f0a1c2d3-1111-4aaa-8b01-6d5e4f3a2b10","name":"Bank","country":"GBR","comment":"Old branch","balances":[
				{"amount":12.50,"currency":"GBP","tags":["deposit"],"comment":"Renewed"},
				{"amount":20,"currency":"USD"}]},
			{"id":"c4d5e6f7-2222-4bbb-8c02-7e6f5a4b3c21","name":"Cash","country":"GBR","balances":[]}
		]}'),
		('2025-02',17,'{"rates":{"USD":1,"GBP":1.26},"organizations":[
			{"id":"c4d5e6f7-2222-4bbb-8c02-7e6f5a4b3c21","name":"Cash","balances":[{"amount":5,"currency":"USD"}]},
			{"id":"f0a1c2d3-1111-4aaa-8b01-6d5e4f3a2b10","name":"Bank","country":"USA","balances":[{"amount":15,"currency":"USD"}]}
		]}');
		INSERT INTO flow_entries(month,entry_type,direction,counterparty,account,currency,amount,to_account,to_currency,to_amount)
		VALUES ('2025-02','transfer','out','','Bank','USD',5,'Cash','USD',5);
	`); err != nil {
		t.Fatal(err)
	}
	original, err := databaseFingerprint(db)
	if err != nil {
		t.Fatal(err)
	}
	if applied, err := runMigrations(db); err != nil || len(applied) != 1 {
		t.Fatalf("%+v %v", applied, err)
	}
	copies, err := filepath.Glob(path + ".before-organizations-*.db")
	if err != nil || len(copies) != 1 {
		t.Fatalf("recovery copies %v, %v", copies, err)
	}
	copyDB := openTestSQLite(t, copies[0])
	if got, err := databaseFingerprint(copyDB); err != nil || got != original {
		t.Fatalf("missing WAL contents: %s %v", got, err)
	}
	assertQueryCount(t, db, "SELECT count(*) FROM organizations", 2)
	assertQueryCount(t, db, "SELECT count(*) FROM flow_entries WHERE account='Bank' AND to_account='Cash'", 1)
	assertQueryCount(t, db, "SELECT count(*) FROM settings WHERE json_type(value,'$.organizations') IS NOT NULL", 0)
	assertQueryCount(t, db, `SELECT count(*) FROM snapshots, json_each(data,'$.organizations') o WHERE json_type(o.value,'$.id')='integer' AND json_type(o.value,'$.name') IS NULL`, 4)
	export, err := buildPortableExport(db, exportRequest{IncludeSnapshots: true})
	if err != nil {
		t.Fatal(err)
	}
	if len(export.Snapshots) != 2 || len(export.Settings) > 0 {
		t.Fatal("bad snapshot-only export")
	}
	// Only IDs should change in the portable snapshot. Compare all balances,
	// comments, rates and historical countries, including omitted fields.
	ids := map[string]json.Number{"Bank": "1", "Cash": "2"}
	for _, row := range export.Snapshots {
		var month, raw string
		var duration int64
		if err := copyDB.QueryRow("SELECT month,data,duration_seconds FROM snapshots WHERE id=?", row.ID).Scan(&month, &raw, &duration); err != nil {
			t.Fatal(err)
		}
		expected, err := decodeJSONObject(raw)
		if err != nil {
			t.Fatal(err)
		}
		orgs, err := snapshotOrganizations(expected)
		if err != nil {
			t.Fatal(err)
		}
		for _, org := range orgs {
			org["id"] = ids[org["name"].(string)]
		}
		if row.Month != month || row.DurationSeconds != duration || !reflect.DeepEqual(row.Data, expected) {
			t.Fatalf("round trip changed %s: %v", row.Month, row.Data)
		}
	}
	if err := copyDB.Close(); err != nil {
		t.Fatal(err)
	}
	health, err := runDataHealthCheck(db)
	if err != nil || health.Status != "healthy" {
		t.Fatalf("health: %+v %v", health, err)
	}
	if applied, err := runMigrations(db); err != nil || len(applied) != 0 {
		t.Fatalf("repeated migrations: %v %v", applied, err)
	}
	after, err := databaseFingerprint(db)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec("UPDATE organizations SET color='#123456' WHERE id=1"); err != nil {
		t.Fatal(err)
	}
	if got, err := databaseFingerprint(db); err != nil || got == after {
		t.Fatal("directory-only changes were skipped")
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	restoredPath := filepath.Join(dir, "restore.db")
	if err := RunRestoreJob(&Config{Database: DBConfig{Filename: restoredPath}}, copies[0]); err != nil {
		t.Fatal(err)
	}
	restored := newMigratedTestDB(t, restoredPath)
	// Compare all migrated data except the ID created on restore.
	assertQueryCount(t, restored, "SELECT count(*) FROM settings WHERE key='database_id'", 1)
	if _, err := restored.Exec("DELETE FROM settings WHERE key='database_id'"); err != nil {
		t.Fatal(err)
	}
	if got, err := databaseFingerprint(restored); err != nil || got != after {
		t.Fatalf("restored data changed: %v", err)
	}
}

func TestDirectoryMatchesNamesAcrossDifferentUUIDs(t *testing.T) {
	db := beforeDirectory(t, ":memory:")
	if _, err := db.Exec(`INSERT INTO settings VALUES ('master_data','{"organizations":["Банк",{"name":"Archive","archivedAt":"2023","mcpAlias":"Old","extension":9007199254740993}],"custom":123}');
 INSERT INTO snapshots(month,data) VALUES ('2020-01','{"organizations":[{"name":"Банк","id":"one","balances":[]},{"name":"Past","id":"p","balances":[]}]}'),
 ('2020-02','{"comment":"private","precise":9007199254740993,"organizations":[{"name":" БАНК ","id":"two","country":"GBR","balances":[{"amount":98765}]}]}')`); err != nil {
		t.Fatal(err)
	}
	if _, err := runMigrations(db); err != nil {
		t.Fatal(err)
	}
	assertQueryCount(t, db, "SELECT count(*) FROM organizations WHERE name='Банк' AND id=1", 1)
	assertQueryCount(t, db, "SELECT count(*) FROM organizations WHERE archived_at<>''", 2)
	assertQueryCount(t, db, "SELECT count(*) FROM organizations WHERE id=2 AND mcp_alias='Old' AND json_extract(extra,'$.extension')=9007199254740993", 1)
	assertQueryCount(t, db, `SELECT count(*) FROM snapshots WHERE json_extract(data,'$.organizations[0].id')=1`, 2)
	assertQueryCount(t, db, `SELECT count(*) FROM snapshots WHERE json_extract(data,'$.precise')=9007199254740993 AND json_extract(data,'$.organizations[0].country')='GBR'`, 1)
	assertQueryCount(t, db, `SELECT count(*) FROM settings WHERE json_extract(value,'$.custom')=123`, 1)
}

func TestDirectoryRollbackAndDuplicates(t *testing.T) {
	db := beforeDirectory(t, ":memory:")
	if _, err := db.Exec(`INSERT INTO snapshots(month,data) VALUES ('2025-01','{"organizations":[{"id":"a","name":"A","balances":[]}]}'),('2025-02','{"organizations":[{"id":"a","name":"A","balances":[]}]}');
 CREATE TRIGGER reject_second BEFORE UPDATE ON snapshots WHEN new.id=2 BEGIN SELECT RAISE(ABORT,'rollback test'); END;`); err != nil {
		t.Fatal(err)
	}
	if _, err := runMigrations(db); err == nil || !strings.Contains(err.Error(), "rollback test") {
		t.Fatalf("expected rollback: %v", err)
	}
	assertQueryCount(t, db, "SELECT count(*) FROM schema_migrations WHERE version=9", 0)
	assertQueryCount(t, db, `SELECT count(*) FROM snapshots WHERE json_extract(data,'$.organizations[0].id')='a'`, 2)
	if _, err := db.Exec("DROP TRIGGER reject_second"); err != nil {
		t.Fatal(err)
	}
	if _, err := runMigrations(db); err != nil {
		t.Fatal(err)
	}
	assertQueryCount(t, db, `SELECT count(*) FROM organizations WHERE name='A' AND archived_at<>''`, 1)
	for _, bad := range []string{`{"organizations":[{"id":1},{"id":1}]}`, `{"organizations":[{"id":"a"}]}`, `{"organizations":[{"id":2}]}`, `{"organizations":[{"id":1,"name":"Other"}]}`} {
		if _, err := snapshotJSON(bad, map[int64]string{1: "A"}, true); err == nil {
			t.Errorf("accepted %s", bad)
		}
	}
}

func TestDirectoryRenameConfirmedTransferAndReadModels(t *testing.T) {
	router, db := newSnapshotTestRouter(t)
	if _, err := db.Exec(`INSERT INTO organizations(name) VALUES('Wallet');
 INSERT INTO flow_entries (month,direction,counterparty,currency,amount,entry_type,account,to_account) VALUES
 ('2026-08','out','Bank','USD',100,'transfer','Bank','Wallet'),('2026-08','in','Bank','USD',25,'external','Unrelated','');`); err != nil {
		t.Fatal(err)
	}
	body := gin.H{"value": `{"organizations":[{"id":2,"name":"New Wallet","archivedAt":"2026"},{"id":1,"name":"New Bank","mcpAlias":"Main","color":"#888888","country":"USA"}]}`}
	post := func() int {
		res := toolsRequest(t, router, "POST", "/api/settings", body)
		var result struct {
			Token string
			Count int
		}
		if err := json.Unmarshal(res.Body.Bytes(), &result); err != nil {
			t.Fatal(err)
		}
		if result.Token != "" {
			if result.Count != 1 {
				t.Fatal(result.Count)
			}
			body["confirmRename"] = result.Token
		}
		return res.Code
	}
	if post() != 409 || body["confirmRename"] == nil {
		t.Fatal("missing rename preview")
	}
	assertQueryCount(t, db, "SELECT count(*) FROM flow_entries WHERE account='Bank'", 1)
	if post() != 200 {
		t.Fatal("failed to apply rename")
	}
	assertQueryCount(t, db, "SELECT count(*) FROM flow_entries WHERE account='New Bank' AND to_account='New Wallet' AND counterparty='Bank'", 1)
	assertQueryCount(t, db, "SELECT count(*) FROM flow_entries WHERE account='Unrelated'", 1)
	assertQueryCount(t, db, `SELECT count(*) FROM snapshots WHERE json_type(data,'$.organizations[0].name') IS NULL AND json_type(data,'$.organizations[0].country') IS NULL`, 1)
	body["directoryRevision"] = "stale"
	if post() != 409 {
		t.Fatal("accepted stale settings")
	}
	res := toolsRequest(t, router, "GET", "/api/snapshots", nil)
	if !strings.Contains(res.Body.String(), "New Bank") || strings.Contains(res.Body.String(), "USA") {
		t.Fatal(res.Body)
	}
	session := openMCPTestSession(t, newMCPServer(db, mcpOptions{anonymizeAccountNames: true}))
	snapshot := callMCPDemoTool[mcpSnapshot](t, session, "get_snapshot", mcpSnapshotInput{}, "New Bank", "Bank note")
	if len(snapshot.Balances) != 2 || snapshot.Balances[0].Organization != "Main" {
		t.Fatalf("missing mapped alias: %+v", snapshot)
	}
}

func TestDirectoryFreshSettingsArchiveAndBackup(t *testing.T) {
	dir := t.TempDir()
	db := initDatabaseAt(filepath.Join(dir, "fresh.db"), false)
	t.Cleanup(func() { db.Close() })
	initial, err := loadDirectory(t.Context(), db)
	if err != nil || len(initial) != 3 {
		t.Fatalf("starter directory: %+v %v", initial, err)
	}
	router := gin.New()
	setupAPI(router, db, "test", nil, nil)
	save := func(orgs directory) directory {
		t.Helper()
		value, err := withDirectory(`{"currencies":["USD"]}`, orgs)
		if err != nil {
			t.Fatal(err)
		}
		response := toolsRequest(t, router, "POST", "/api/settings", gin.H{"value": value})
		if response.Code != 200 {
			t.Fatal(response.Body)
		}
		var payload struct{ Value string }
		var settings organizationSettings
		if err = json.Unmarshal(response.Body.Bytes(), &payload); err != nil {
			t.Fatal(err)
		}
		if err = json.Unmarshal([]byte(payload.Value), &settings); err != nil {
			t.Fatal(err)
		}
		return settings.Organizations
	}
	current := save(append(initial, configuredOrganization{Name: "New", Country: "DEU"}))
	id := current[3].ID
	if id <= initial[2].ID {
		t.Fatalf("bad assigned ID %d", id)
	}
	current[3].ArchivedAt = "2026-07-01"
	current = save(current)
	if current[3].ID != id || current[3].ArchivedAt == "" {
		t.Fatal("archive changed identity")
	}
	current[3].ArchivedAt = ""
	current[3], current[0] = current[0], current[3]
	if next := save(current); next[0].ID != id || next[0].ArchivedAt != "" {
		t.Fatal("lost identity on restore or reorder")
	}
	config := &Config{Backup: BackupConfig{Enabled: true, Targets: []BackupTarget{{Name: "test", Path: t.TempDir(), Retention: 2}}}, Database: DBConfig{Filename: filepath.Join(dir, "restored.db")}}
	if report := RunBackupJob(config, db); report.Status != backupStatusSuccess {
		t.Fatalf("failed to back up directory: %+v", report)
	}
	if err := RunRestoreJob(config, backupFileIn(t, config.Backup.Targets[0].Path)); err != nil {
		t.Fatal(err)
	}
	restored := newMigratedTestDB(t, config.Database.Filename)
	got, err := loadDirectory(t.Context(), restored)
	if err != nil || directoryRevision(got) != directoryRevision(current) {
		t.Fatalf("restored directory: %+v %v", got, err)
	}
}

func TestDirectoryRejectsBrokenSnapshotsAndChecksReferences(t *testing.T) {
	db := beforeDirectory(t, ":memory:")
	if _, err := db.Exec(`INSERT INTO snapshots(month,data) VALUES('2026-04','{bad')`); err != nil {
		t.Fatal(err)
	}
	if _, err := runMigrations(db); err == nil || !strings.Contains(err.Error(), "2026-04") {
		t.Fatalf("missing month in error: %v", err)
	}
	assertQueryCount(t, db, "SELECT count(*) FROM snapshots WHERE data='{bad'", 1)
	if _, err := db.Exec(`UPDATE snapshots SET data='{"organizations":[{"name":"Bank","id":"b","balances":[]},{"name":"Bank","id":"b","balances":[]}]}'`); err != nil {
		t.Fatal(err)
	}
	if _, err := runMigrations(db); err == nil {
		t.Fatal("accepted duplicate names")
	}
	if _, err := db.Exec(`UPDATE snapshots SET data='{"organizations":[{"name":"Bank","id":"b"}]}';
		INSERT INTO snapshots(month,data) VALUES('2026-05','{"organizations":[{"name":"Broker","id":"b"}]}')`); err != nil {
		t.Fatal(err)
	}
	if _, err := runMigrations(db); err == nil || !strings.Contains(err.Error(), "2026-05") || !strings.Contains(err.Error(), "Bank") {
		t.Fatalf("expected ambiguous ID with month and name: %v", err)
	}
	assertQueryCount(t, db, "SELECT count(*) FROM sqlite_schema WHERE name='organizations'", 0)
	if _, err := db.Exec(`UPDATE snapshots SET data='{"organizations":[],"rates":{}}'`); err != nil {
		t.Fatal(err)
	}
	if _, err := runMigrations(db); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`UPDATE snapshots SET data='{"rates":{},"organizations":[{"id":123,"balances":[]}]}' WHERE month='2026-04'`); err != nil {
		t.Fatal(err)
	}
	report, err := runDataHealthCheck(db)
	if err != nil {
		t.Fatal(err)
	}
	if report.Summary.Critical != 1 || len(report.Issues) == 0 || report.Issues[0].Code != "snapshot_organization_unknown" {
		t.Fatalf("expected one unknown reference, got %+v", report.Issues)
	}
}

func TestDirectoryNameSwapAndUnicodeDuplicates(t *testing.T) {
	router, db := newSnapshotTestRouter(t)
	if _, err := db.Exec("INSERT INTO organizations(name) VALUES('Банк')"); err != nil {
		t.Fatal(err)
	}
	swap := gin.H{"value": `{"organizations":[{"id":1,"name":"Банк"},{"id":2,"name":"Bank"}]}`}
	if res := toolsRequest(t, router, "POST", "/api/settings", swap); res.Code != 200 {
		t.Fatalf("swap failed: %d %s", res.Code, res.Body)
	}
	duplicate := gin.H{"value": `{"organizations":[{"id":1,"name":"Банк"},{"id":2,"name":" БАНК "}]}`}
	if res := toolsRequest(t, router, "POST", "/api/settings", duplicate); res.Code != 400 {
		t.Fatalf("expected a duplicate name error, got %d %s", res.Code, res.Body)
	}
	assertQueryCount(t, db, "SELECT id FROM organizations WHERE name='Банк'", 1)
	assertQueryCount(t, db, "SELECT id FROM organizations WHERE name='Bank'", 2)
}
