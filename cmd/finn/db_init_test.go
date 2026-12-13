package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestInitDBOpensAFileDatabaseInWALMode(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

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
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	cfg := &Config{Database: DBConfig{Filename: "finn_test.db"}}

	db := initDB(cfg, false)
	if _, err := db.Exec(
		"INSERT INTO snapshots (month, data, duration_seconds) VALUES ('2026-01', '{\"organizations\":[]}', 42)",
	); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	reopened := initDB(cfg, false)
	t.Cleanup(func() { reopened.Close() })

	var data string
	var duration int
	if err := reopened.QueryRow("SELECT data, duration_seconds FROM snapshots WHERE month = '2026-01'").Scan(&data, &duration); err != nil {
		t.Fatalf("row written in WAL mode did not survive reopen: %v", err)
	}
	if duration != 42 {
		t.Fatalf("duration_seconds = %d, want 42", duration)
	}
}

func TestInitDBSeedsTheDemoWorkspaceOnce(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	cfg := &Config{Database: DBConfig{Filename: "finn_test.db", DemoFilename: "finn_demo_test.db"}}

	db := initDB(cfg, true)
	var seeded int
	if err := db.QueryRow("SELECT COUNT(*) FROM snapshots").Scan(&seeded); err != nil {
		t.Fatal(err)
	}
	if seeded == 0 {
		t.Fatal("demo workspace has no snapshots after seeding")
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	reopened := initDB(cfg, true)
	t.Cleanup(func() { reopened.Close() })

	var afterReopen int
	if err := reopened.QueryRow("SELECT COUNT(*) FROM snapshots").Scan(&afterReopen); err != nil {
		t.Fatal(err)
	}
	if afterReopen != seeded {
		t.Fatalf("snapshot count = %d after reopen, want %d", afterReopen, seeded)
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
