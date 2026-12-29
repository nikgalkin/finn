package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ncruces/go-sqlite3"
	"github.com/ncruces/go-sqlite3/vfs"
)

func backupFileIn(t *testing.T, dir string) string {
	t.Helper()

	files, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(files) != 1 {
		t.Fatalf("target holds %d files, want 1", len(files))
	}
	return filepath.Join(dir, files[0].Name())
}

func TestRestoreBringsBackTheDatabaseCapturedByTheBackupJob(t *testing.T) {
	for _, tt := range []struct {
		name      string
		cipherKey string
		extension string
	}{
		{name: "encrypted", cipherKey: "correct horse battery staple", extension: "." + extEncrypted},
		{name: "plain", cipherKey: "", extension: "." + extRaw},
	} {
		t.Run(tt.name, func(t *testing.T) {
			home := useTestHome(t)

			targetDir := t.TempDir()
			cfg := &Config{
				Database: DBConfig{Filename: "finn_test.db"},
				Backup: BackupConfig{
					Enabled:   true,
					CipherKey: tt.cipherKey,
					Targets:   []BackupTarget{{Name: "test", Path: targetDir, Retention: 10}},
				},
			}

			db := initDB(cfg, false)
			originalScope, err := databaseScope(db, false)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := db.Exec(
				"INSERT INTO snapshots (month, data, duration_seconds) VALUES ('2026-01', '{\"kept\":true}', 7)",
			); err != nil {
				t.Fatal(err)
			}

			if report := RunBackupJob(cfg, db); report.Status != backupStatusSuccess {
				t.Fatalf("backup status = %q, want success: %+v", report.Status, report)
			}

			backupPath := backupFileIn(t, targetDir)
			if filepath.Ext(backupPath) != tt.extension {
				t.Fatalf("backup extension = %q, want %q", filepath.Ext(backupPath), tt.extension)
			}

			if _, err := db.Exec("DELETE FROM snapshots WHERE month = '2026-01'"); err != nil {
				t.Fatal(err)
			}
			if _, err := db.Exec(
				"INSERT INTO snapshots (month, data, duration_seconds) VALUES ('2026-02', '{\"lost\":true}', 9)",
			); err != nil {
				t.Fatal(err)
			}
			if err := RunRestoreJob(cfg, backupPath); err == nil || !strings.Contains(err.Error(), "database is in use") {
				t.Fatalf("restore with an open WAL connection = %v, want database in use", err)
			}
			var monthBeforeRestore string
			if err := db.QueryRow("SELECT month FROM snapshots").Scan(&monthBeforeRestore); err != nil || monthBeforeRestore != "2026-02" {
				t.Fatalf("failed restore changed the online database: month=%q, err=%v", monthBeforeRestore, err)
			}
			if scope, err := databaseScope(db, false); err != nil || scope != originalScope {
				t.Fatalf("failed restore changed the active draft scope: %v", err)
			}
			if err := db.Close(); err != nil {
				t.Fatal(err)
			}

			if err := RunRestoreJob(cfg, backupPath); err != nil {
				t.Fatal(err)
			}

			restored := initDB(cfg, false)
			t.Cleanup(func() { restored.Close() })
			assertQueryCount(t, restored, "SELECT count(*) FROM settings WHERE key='database_id'", 1)
			if scope, err := databaseScope(restored, false); err != nil || scope == originalScope {
				t.Fatalf("restore reused the original draft scope: %v", err)
			}
			verified := verifyBackupArtifact(cfg, "test", filepath.Base(backupPath))
			if verified.Status != "verified" || !verified.MatchesName {
				t.Fatalf("restore invalidated the source backup: %+v", verified)
			}
			cfg.Backup.OnlyIfChanged = true
			if report := RunBackupJob(cfg, restored); report.Status != backupStatusSuccess || report.Fingerprint == verified.Fingerprint {
				t.Fatalf("new database ID did not trigger a backup: %+v", report)
			}
			if report := RunBackupJob(cfg, restored); report.Status != backupStatusSkipped {
				t.Fatalf("unchanged restored database backed up twice: %+v", report)
			}

			var data string
			var duration int
			if err := restored.QueryRow(
				"SELECT data, duration_seconds FROM snapshots WHERE month = '2026-01'",
			).Scan(&data, &duration); err != nil {
				t.Fatalf("row captured by the backup is missing after restore: %v", err)
			}
			if duration != 7 || !strings.Contains(data, "kept") {
				t.Fatalf("restored row = %q / %d, want the backed up values", data, duration)
			}

			var afterBackupRows int
			if err := restored.QueryRow(
				"SELECT COUNT(*) FROM snapshots WHERE month = '2026-02'",
			).Scan(&afterBackupRows); err != nil {
				t.Fatal(err)
			}
			if afterBackupRows != 0 {
				t.Fatal("a row written after the backup survived the restore")
			}

			copies, err := filepath.Glob(filepath.Join(home, ".finn", cfg.Database.Filename+".bak_*"))
			if err != nil || len(copies) != 1 {
				t.Fatalf("expected one emergency copy, got %v (%v)", copies, err)
			}
			replaced := openTestSQLite(t, copies[0])
			if err := replaced.QueryRow("SELECT data FROM snapshots WHERE month = '2026-02'").Scan(&data); err != nil || data != `{"lost":true}` {
				t.Fatalf("pre-restore snapshot missing from emergency copy: %q (%v)", data, err)
			}
		})
	}
}

func TestRestoreRejectsInvalidBackupBeforeChangingDatabase(t *testing.T) {
	dir := t.TempDir()
	cfg := &Config{Database: DBConfig{Filename: filepath.Join(dir, "target.db")}}
	db := initDB(cfg, false)
	if _, err := db.Exec("INSERT INTO snapshots (month, data) VALUES ('2026-01', '{}')"); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	for fileName, payload := range map[string][]byte{"invalid.db": []byte("not a SQLite database"), "empty.db": nil} {
		bad := filepath.Join(dir, fileName)
		if err := os.WriteFile(bad, payload, 0600); err != nil {
			t.Fatal(err)
		}
		if err := RunRestoreJob(cfg, bad); err == nil || !strings.Contains(err.Error(), "backup integrity check") {
			t.Fatalf("%s error = %v, want backup integrity failure", fileName, err)
		}
	}
	db = initDB(cfg, false)
	t.Cleanup(func() { db.Close() })
	var rows int
	if err := db.QueryRow("SELECT count(*) FROM snapshots").Scan(&rows); err != nil || rows != 1 {
		t.Fatalf("invalid restore changed the database: rows=%d, err=%v", rows, err)
	}
}

func TestRestorePreservesDamagedDatabaseAndRecoversFromValidBackup(t *testing.T) {
	dir := t.TempDir()
	source := filepath.Join(dir, "good.db")
	db := newMigratedTestDB(t, source)
	if _, err := db.Exec("INSERT INTO snapshots(month,data) VALUES ('2026-07','{}')"); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "broken.db")
	damaged := strings.Repeat("broken header", 100)
	if err := os.WriteFile(path, []byte(damaged), 0600); err != nil {
		t.Fatal(err)
	}
	reader, err := sqlite3.OpenFlags(path, sqlite3.OPEN_READONLY)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	handle, err := reader.FileControl("main", sqlite3.FCNTL_FILE_POINTER)
	if err != nil {
		t.Fatal(err)
	}
	file := handle.(vfs.File)
	if err := file.Lock(vfs.LOCK_SHARED); err != nil {
		t.Fatal(err)
	}
	if err := RunRestoreJob(&Config{Database: DBConfig{Filename: path}}, source); err == nil || !strings.Contains(err.Error(), "in use") {
		t.Fatalf("restore with an active reader: %v", err)
	}
	if err := file.Unlock(vfs.LOCK_NONE); err != nil {
		t.Fatal(err)
	}
	if err := reader.Close(); err != nil {
		t.Fatal(err)
	}
	if err := RunRestoreJob(&Config{Database: DBConfig{Filename: path}}, source); err != nil {
		t.Fatal(err)
	}
	kept, err := filepath.Glob(path + ".bak_damaged_*/broken.db")
	if err != nil || len(kept) != 1 {
		t.Fatalf("missing original: %v %v", kept, err)
	}
	if b, err := os.ReadFile(kept[0]); err != nil || string(b) != damaged {
		t.Fatalf("incorrect emergency copy: %v", err)
	}
	restored := openTestSQLite(t, path)
	assertQueryCount(t, restored, "SELECT count(*) FROM settings WHERE key='database_id'", 1)
	assertQueryCount(t, openTestSQLite(t, source), "SELECT count(*) FROM settings WHERE key='database_id'", 0)
	var month string
	if err := restored.QueryRow("SELECT month FROM snapshots").Scan(&month); err != nil || month != "2026-07" {
		t.Fatalf("restore failed: %s %v", month, err)
	}
}
