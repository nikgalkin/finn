package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestInitDBOpensAFileDatabaseInWALMode(t *testing.T) {
	home := useTestHome(t)

	cfg := &Config{Database: DBConfig{Filename: "finn_test.db"}}
	db := initDB(cfg, false)
	t.Cleanup(func() { db.Close() })

	var journalMode string
	if err := db.QueryRow("PRAGMA journal_mode").Scan(&journalMode); err != nil {
		t.Fatal(err)
	}
	if !strings.EqualFold(journalMode, "wal") {
		t.Fatalf("journal_mode = %q, want wal", journalMode)
	}

	var busyTimeout int
	if err := db.QueryRow("PRAGMA busy_timeout").Scan(&busyTimeout); err != nil {
		t.Fatal(err)
	}
	if busyTimeout != 5000 {
		t.Fatalf("busy_timeout = %d, want 5000", busyTimeout)
	}

	dbPath := filepath.Join(home, ".finn", "finn_test.db")
	if _, err := os.Stat(dbPath); err != nil {
		t.Fatalf("database file missing at %s: %v", dbPath, err)
	}

	var migrationCount int
	if err := db.QueryRow("SELECT COUNT(*) FROM schema_migrations").Scan(&migrationCount); err != nil {
		t.Fatal(err)
	}
	if migrationCount == 0 {
		t.Fatal("no migrations recorded on a fresh database")
	}
}

func TestInitDBKeepsWrittenRowsAcrossReopen(t *testing.T) {
	for _, tc := range []struct {
		name string
		demo bool
	}{
		{"empty workspace", false},
		{"seeded demo", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			useTestHome(t)
			cfg := &Config{Database: DBConfig{Filename: "finn_test.db", DemoFilename: "finn_demo_test.db"}}
			db := initDB(cfg, tc.demo)
			var initial int
			if err := db.QueryRow("SELECT COUNT(*) FROM snapshots").Scan(&initial); err != nil || (initial > 0) != tc.demo {
				t.Fatalf("unexpected initial snapshot count: %d (%v)", initial, err)
			}
			const data = `{"organizations":[]}`
			if _, err := db.Exec("INSERT INTO snapshots (month, data, duration_seconds) VALUES ('2099-12', ?, 42)", data); err != nil {
				t.Fatal(err)
			}
			if err := db.Close(); err != nil {
				t.Fatal(err)
			}

			reopened := initDB(cfg, tc.demo)
			t.Cleanup(func() { reopened.Close() })
			assertQueryCount(t, reopened, "SELECT COUNT(*) FROM snapshots", initial+1)
			var saved string
			var duration int
			err := reopened.QueryRow("SELECT data, duration_seconds FROM snapshots WHERE month = '2099-12'").Scan(&saved, &duration)
			if err != nil || saved != data || duration != 42 {
				t.Fatalf("snapshot after reopen = %q / %d (%v)", saved, duration, err)
			}
		})
	}
}

func TestResetDemoDatabaseWaitsForFinnAndMCPToClose(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "custom-demo.db")
	cfg := &Config{Database: DBConfig{Filename: filepath.Join(dir, "main.db"), DemoFilename: path}}
	db := initDB(cfg, true)
	t.Cleanup(func() { db.Close() })

	var seeded int
	if err := db.QueryRow("SELECT COUNT(*) FROM snapshots").Scan(&seeded); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec("INSERT INTO snapshots (month, data) VALUES ('2099-12', '{}')"); err != nil {
		t.Fatal(err)
	}
	originalFile, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}

	assertBusy := func(client string) {
		t.Helper()
		err := resetDemoDatabase(cfg)
		if err == nil || !strings.Contains(err.Error(), "database is in use") || !strings.Contains(err.Error(), path) {
			t.Fatalf("reset with %s connected: %v, want an error identifying the busy demo database", client, err)
		}
	}
	assertBusy("Finn")
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	mcpDB, err := openMCPDatabase(t.Context(), cfg, true, false)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { mcpDB.Close() })
	var month string
	if err := mcpDB.QueryRow("SELECT month FROM snapshots WHERE month = '2099-12'").Scan(&month); err != nil {
		t.Fatal(err)
	}
	assertBusy("read-only MCP")
	if err := mcpDB.QueryRow("SELECT month FROM snapshots WHERE month = '2099-12'").Scan(&month); err != nil {
		t.Fatalf("rejected reset affected the demo data: %v", err)
	}
	if err := mcpDB.Close(); err != nil {
		t.Fatal(err)
	}

	if err := resetDemoDatabase(cfg); err != nil {
		t.Fatal(err)
	}
	resetFile, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if !os.SameFile(originalFile, resetFile) {
		t.Fatal("reset replaced the SQLite file instead of updating it in place")
	}
	reopened := initDB(cfg, true)
	t.Cleanup(func() { reopened.Close() })
	var count, markers int
	if err := reopened.QueryRow("SELECT COUNT(*), COUNT(CASE WHEN month = '2099-12' THEN 1 END) FROM snapshots").Scan(&count, &markers); err != nil {
		t.Fatal(err)
	}
	if count != seeded || markers != 0 {
		t.Fatalf("reset kept %d snapshots and %d markers, want %d snapshots and no markers", count, markers, seeded)
	}
}
