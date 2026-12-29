package main

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	appassets "finn"
	"github.com/ncruces/go-sqlite3"
	_ "github.com/ncruces/go-sqlite3/driver"
)

func resolveDatabasePath(filename string) string {
	if filepath.IsAbs(filename) {
		return filename
	}
	homeDir, err := os.UserHomeDir()
	if err != nil {
		log.Printf("⚠️  DB: Failed to detect home directory: %v\n", err)
		homeDir = "."
	}

	searchPaths := []string{
		filepath.Join(homeDir, ".finn", filename),
		filepath.Join(".", filename),
	}

	for _, path := range searchPaths {
		if _, err := os.Stat(path); err == nil {
			return path
		}
	}

	defaultPath := searchPaths[0]
	dir := filepath.Dir(defaultPath)
	if err := os.MkdirAll(dir, 0755); err != nil {
		log.Printf("⚠️  DB: Failed to create directory %s: %v. Using fallback.\n", dir, err)
		return filename
	}

	return defaultPath
}

// activeDatabasePath resolves the database file the app is currently using, so
// that other components can attach their own handle to the same file.
func activeDatabasePath(cfg *Config, isDemo bool) string {
	if isDemo {
		return resolveDatabasePath(cfg.Database.DemoFilename)
	}
	return resolveDatabasePath(cfg.Database.Filename)
}

func isolatedDemoDatabasePath(cfg *Config) (string, error) {
	path, err := filepath.Abs(activeDatabasePath(cfg, true))
	if err != nil {
		return "", err
	}
	primary, err := filepath.Abs(activeDatabasePath(cfg, false))
	if err != nil {
		return "", err
	}
	demoFile, demoErr := os.Stat(path)
	primaryFile, primaryErr := os.Stat(primary)
	if path == primary || (demoErr == nil && primaryErr == nil && os.SameFile(demoFile, primaryFile)) {
		return "", errors.New("the demo and primary database paths must refer to different files")
	}
	return path, nil
}

const insertDatabaseIDSQL = `INSERT INTO settings(key, value)
	VALUES ('database_id', json_quote(lower(hex(randomblob(16)))))`

// Persist one random ID per database. Include the file path in the browser
// scope so even a copy of the same database has separate local drafts.
func databaseScope(db *sql.DB, demo bool) (string, error) {
	if _, err := db.Exec(insertDatabaseIDSQL + " ON CONFLICT(key) DO NOTHING"); err != nil {
		return "", err
	}
	var id, path string
	if err := db.QueryRow(`SELECT value, file FROM settings, pragma_database_list
		WHERE key='database_id' AND name='main'`).Scan(&id, &path); err != nil {
		return "", err
	}
	scope := fmt.Sprintf("%x", sha256.Sum256([]byte(id+"\x00"+path)))
	if demo {
		scope = "demo-" + scope
	}
	return scope, nil
}

func initDB(cfg *Config, isDemo bool) *sql.DB {
	dbPath := activeDatabasePath(cfg, isDemo)
	log.Printf("ℹ️  DB: Connecting to SQLite storage: %s\n", dbPath)
	return initDatabaseAt(dbPath, isDemo)
}

func initDatabaseAt(dbPath string, isDemo bool) *sql.DB {
	if isDemo {
		log.Println("ℹ️  DB: Running in isolated DEMO environment.")
	}

	db, err := sql.Open("sqlite3", dbPath)
	if err != nil {
		log.Fatalf("❌ DB CRITICAL: Failed to open attachment point: %v\n", err)
	}

	db.SetMaxOpenConns(1)

	// Enable WAL mode and set a busy timeout to prevent 'database is locked' errors
	if _, err := db.Exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;"); err != nil {
		log.Printf("⚠️  DB: Failed to set PRAGMAs (WAL/busy_timeout): %v\n", err)
	}

	appliedMigrations, err := runMigrations(db)
	if err != nil {
		log.Fatalf("❌ DB CRITICAL: Migration failed: %v\n", err)
	}
	for _, migration := range appliedMigrations {
		log.Printf("✅ DB: Applied migration %03d (%s).\n", migration.version, migration.name)
	}

	if !isDemo {
		// Only the application seeds a new workspace. An explicitly empty list stays empty.
		if _, err := db.Exec(`INSERT INTO organizations(name,sort_order)
			SELECT name, position FROM (
				SELECT 'AlfaBank' name, 0 position UNION ALL SELECT 'KapitalBank', 1 UNION ALL SELECT 'Cash', 2)
			WHERE NOT EXISTS(SELECT 1 FROM settings WHERE key='master_data')
			  AND NOT EXISTS(SELECT 1 FROM organizations) AND NOT EXISTS(SELECT 1 FROM snapshots)`); err != nil {
			log.Fatalf("initialize organization defaults: %v", err)
		}
	}
	if isDemo {
		var count int
		err := db.QueryRow("SELECT COUNT(*) FROM snapshots").Scan(&count)
		if err == nil && count == 0 {
			log.Println("🌱 DB: Populating fresh demo workspace from demo/demo.sql...")
			err = seedDemo(db)
			if err != nil {
				log.Printf("⚠️  DB: Population failed: %v\n", err)
			} else {
				log.Println("✅ DB: Demo seed injector finalized!")
			}
		}
	}

	return db
}

func seedDemo(db *sql.DB) error {
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	for index, statement := range splitSQLStatements(appassets.DemoSQL) {
		statement = strings.TrimSpace(statement)
		if statement == "" {
			continue
		}
		if _, err := tx.Exec(statement); err != nil {
			_ = tx.Rollback()
			return fmt.Errorf("execute demo statement %d: %w", index+1, err)
		}
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit demo seed: %w", err)
	}
	return nil
}

func splitSQLStatements(script string) []string {
	statements := make([]string, 0)
	start := 0
	inQuote := false
	inLineComment := false
	inBlockComment := false
	for index := 0; index < len(script); index++ {
		current := script[index]
		if inLineComment {
			if current == '\n' {
				inLineComment = false
			}
			continue
		}
		if inBlockComment {
			if current == '*' && index+1 < len(script) && script[index+1] == '/' {
				inBlockComment = false
				index++
			}
			continue
		}
		if inQuote {
			if current == '\'' {
				if index+1 < len(script) && script[index+1] == '\'' {
					index++
					continue
				}
				inQuote = false
			}
			continue
		}
		if current == '-' && index+1 < len(script) && script[index+1] == '-' {
			inLineComment = true
			index++
			continue
		}
		if current == '/' && index+1 < len(script) && script[index+1] == '*' {
			inBlockComment = true
			index++
			continue
		}
		if current == '\'' {
			inQuote = true
			continue
		}
		if current == ';' {
			statements = append(statements, script[start:index])
			start = index + 1
		}
	}
	statements = append(statements, script[start:])
	return statements
}

type appliedMigration struct {
	version int
	name    string
}

func createDatabaseBaseSchema(db *sql.DB) error {
	_, err := db.Exec(`
		CREATE TABLE IF NOT EXISTS snapshots (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			month TEXT UNIQUE NOT NULL,
			data TEXT NOT NULL,
			duration_seconds INTEGER DEFAULT 0
		);
		CREATE TABLE IF NOT EXISTS settings (
			key TEXT PRIMARY KEY,
			value TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS schema_migrations (
			version INTEGER PRIMARY KEY,
			name TEXT NOT NULL,
			applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
		);
	`)
	return err
}

func migrationVersion(name string) (int, error) {
	separator := strings.IndexByte(name, '_')
	if separator <= 0 {
		return 0, fmt.Errorf("migration filename %q must start with a numeric version", name)
	}
	version, err := strconv.Atoi(name[:separator])
	if err != nil || version <= 0 {
		return 0, fmt.Errorf("migration filename %q has an invalid version", name)
	}
	return version, nil
}

func runMigrations(db *sql.DB) ([]appliedMigration, error) {
	if err := createDatabaseBaseSchema(db); err != nil {
		return nil, err
	}

	// Databases predating the numbered migrations may lack this column.
	_, _ = db.Exec("ALTER TABLE snapshots ADD COLUMN duration_seconds INTEGER DEFAULT 0")

	entries, err := appassets.MigrationFiles.ReadDir("migrations")
	if err != nil {
		return nil, err
	}

	seenVersions := make(map[int]string)
	var applied []appliedMigration
	for _, entry := range entries {
		if entry.IsDir() || filepath.Ext(entry.Name()) != ".sql" {
			continue
		}
		version, err := migrationVersion(entry.Name())
		if err != nil {
			return nil, err
		}
		if existing, duplicate := seenVersions[version]; duplicate {
			return nil, fmt.Errorf("migrations %q and %q use the same version", existing, entry.Name())
		}
		seenVersions[version] = entry.Name()

		var alreadyApplied int
		if err := db.QueryRow("SELECT COUNT(*) FROM schema_migrations WHERE version = ?", version).Scan(&alreadyApplied); err != nil {
			return nil, err
		}
		if alreadyApplied > 0 {
			continue
		}

		migrationSQL, err := appassets.MigrationFiles.ReadFile("migrations/" + entry.Name())
		if err != nil {
			return nil, err
		}
		tx, err := db.BeginTx(context.Background(), &sql.TxOptions{Isolation: sql.LevelSerializable})
		if err != nil {
			return nil, err
		}
		if err := tx.QueryRow("SELECT COUNT(*) FROM schema_migrations WHERE version = ?", version).Scan(&alreadyApplied); err != nil {
			tx.Rollback()
			return nil, err
		}
		if alreadyApplied > 0 {
			tx.Rollback()
			continue
		}
		// TODO: Retire migrateOrganizations in the first release after 2027-03-21.
		// Keep 009_organizations.sql for new databases. Reject older populated
		// databases (including restores) before marking 009 applied.
		if version == 9 {
			err = migrateOrganizations(tx, string(migrationSQL))
		} else {
			_, err = tx.Exec(string(migrationSQL))
		}
		if err != nil {
			_ = tx.Rollback()
			return nil, fmt.Errorf("apply %s: %w", entry.Name(), err)
		}
		if _, err := tx.Exec("INSERT INTO schema_migrations (version, name) VALUES (?, ?)", version, entry.Name()); err != nil {
			_ = tx.Rollback()
			return nil, fmt.Errorf("record %s: %w", entry.Name(), err)
		}
		if err := tx.Commit(); err != nil {
			return nil, fmt.Errorf("commit %s: %w", entry.Name(), err)
		}
		applied = append(applied, appliedMigration{version: version, name: entry.Name()})
	}
	return applied, nil
}

func resetDemoDatabase(cfg *Config) error {
	path, err := isolatedDemoDatabasePath(cfg)
	if err != nil {
		return err
	}
	if _, err := os.Stat(path); errors.Is(err, os.ErrNotExist) {
		// The usual demo initialization seeds a new database.
		return nil
	} else if err != nil {
		return fmt.Errorf("inspect demo database: %w", err)
	}

	dir, err := os.MkdirTemp("", "finn-demo-reset-")
	if err != nil {
		return fmt.Errorf("stage fresh demo database: %w", err)
	}
	defer os.RemoveAll(dir)
	freshPath := filepath.Join(dir, "demo.db")
	fresh, err := sql.Open("sqlite3", freshPath)
	if err != nil {
		return fmt.Errorf("open fresh demo database: %w", err)
	}
	defer fresh.Close()
	fresh.SetMaxOpenConns(1)
	if _, err := runMigrations(fresh); err != nil {
		return fmt.Errorf("prepare fresh demo schema: %w", err)
	}
	if err := seedDemo(fresh); err != nil {
		return fmt.Errorf("seed fresh demo data: %w", err)
	}
	if err := fresh.Close(); err != nil {
		return fmt.Errorf("close fresh demo database: %w", err)
	}

	if err := replaceSQLiteDatabase(path, freshPath, sqlite3.OPEN_READWRITE, nil); err != nil {
		return fmt.Errorf("reset demo database: %w", err)
	}
	log.Printf("✅ Demo database reset from sample data: %s\n", path)
	return nil
}
