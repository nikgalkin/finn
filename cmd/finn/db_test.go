package main

import (
	"database/sql"
	"testing"
)

func openTestSQLite(t *testing.T, path string) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite3", path)
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	t.Cleanup(func() { db.Close() })
	return db
}

func newMigratedTestDB(t *testing.T, path string) *sql.DB {
	t.Helper()
	db := openTestSQLite(t, path)
	if _, err := runMigrations(db); err != nil {
		t.Fatalf("migrate test database: %v", err)
	}
	return db
}

func assertQueryCount(t *testing.T, db *sql.DB, query string, want int) {
	t.Helper()
	var got int
	if err := db.QueryRow(query).Scan(&got); err != nil {
		t.Fatalf("%s: %v", query, err)
	}
	if got != want {
		t.Fatalf("%s: got %d, want %d", query, got, want)
	}
}
