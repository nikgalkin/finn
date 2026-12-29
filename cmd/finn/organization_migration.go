package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/ncruces/go-sqlite3"
)

type legacySnapshot struct {
	id    int64
	month string
	data  map[string]any
	orgs  []map[string]any
}

// Account names in Cash Flow are independent text fields. Only the directory
// and snapshot references change in 009.
func migrateOrganizations(tx *sql.Tx, ddl string) error {
	// Reserve the writer before inspecting data and taking the recovery copy.
	if _, err := tx.Exec("UPDATE schema_migrations SET version=version WHERE 0"); err != nil {
		return err
	}
	var raw string
	var settings organizationSettings
	err := tx.QueryRow("SELECT value FROM settings WHERE key='master_data'").Scan(&raw)
	if err == nil {
		if err := json.Unmarshal([]byte(raw), &settings); err != nil {
			return fmt.Errorf("master_data.organizations: %w", err)
		}
		raw, err = withDirectory(raw, nil)
		if err != nil {
			return err
		}
	} else if !errors.Is(err, sql.ErrNoRows) {
		return err
	}

	snapshots, err := collectLegacySnapshots(tx, &settings)
	if err != nil {
		return err
	}
	if _, err := settings.accountNames(&mcpAliases{}); err != nil {
		return err
	}
	if err := backupBeforeDirectory(tx); err != nil {
		return err
	}
	if _, err := tx.Exec(ddl); err != nil {
		return err
	}
	ids := make(map[string]int64, len(settings.Organizations))
	for i, org := range settings.Organizations {
		id, err := insertOrganization(tx, org, i)
		if err != nil {
			return err
		}
		ids[aliasKey(org.Name)] = id
	}
	if raw != "" {
		if _, err := tx.Exec("UPDATE settings SET value=? WHERE key='master_data'", raw); err != nil {
			return err
		}
	}

	catalog, err := loadDirectory(context.Background(), tx)
	if err != nil {
		return err
	}
	names := catalog.names()
	for _, s := range snapshots {
		for _, org := range s.orgs {
			name, _ := org["name"].(string)
			id := ids[aliasKey(name)]
			org["id"] = json.Number(strconv.FormatInt(id, 10))
			delete(org, "name")
		}
		data, err := json.Marshal(s.data)
		if err != nil {
			return err
		}
		if _, err := tx.Exec("UPDATE snapshots SET data=? WHERE id=?", string(data), s.id); err != nil {
			return err
		}
		// Read back through the same directory lookup used by the API.
		var stored string
		if err := tx.QueryRow("SELECT data FROM snapshots WHERE id=?", s.id).Scan(&stored); err != nil {
			return err
		}
		if stored != string(data) {
			return fmt.Errorf("snapshot verification failed for %s", s.month)
		}
		if _, err := snapshotData(stored, names, false); err != nil {
			return fmt.Errorf("%s: %w", s.month, err)
		}
	}
	return nil
}

func collectLegacySnapshots(tx *sql.Tx, settings *organizationSettings) ([]legacySnapshot, error) {
	// Keep Settings order and spelling. Organizations found only in history
	// follow in order of first appearance and start archived.
	known := map[string]bool{}
	for i, org := range settings.Organizations {
		key := aliasKey(org.Name)
		if known[key] || key == "" {
			return nil, fmt.Errorf("settings organization %d has an empty or duplicate name %q", i+1, org.Name)
		}
		settings.Organizations[i].Name = strings.TrimSpace(org.Name)
		known[key] = true
	}
	rows, err := tx.Query("SELECT id,month,data FROM snapshots ORDER BY month,id")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var snapshots []legacySnapshot
	oldNames := map[string]string{}
	archivedAt := time.Now().UTC().Format(time.RFC3339)
	for rows.Next() {
		var s legacySnapshot
		var data string
		if err := rows.Scan(&s.id, &s.month, &data); err != nil {
			return nil, err
		}
		s.data, err = decodeJSONObject(data)
		if err == nil {
			s.orgs, err = snapshotOrganizations(s.data)
		}
		if err != nil {
			return nil, fmt.Errorf("%s: %w", s.month, err)
		}
		seen := map[string]bool{}
		for i, org := range s.orgs {
			name, _ := org["name"].(string)
			key := aliasKey(name)
			if key == "" || seen[key] {
				return nil, fmt.Errorf("%s: organization %d has an empty or duplicate name %q", s.month, i+1, name)
			}
			seen[key] = true
			// Fill from Settings used to generate fresh UUIDs for the same name.
			// The reverse (one UUID shared by different names) is ambiguous.
			if oldID, _ := org["id"].(string); oldID != "" {
				if other, ok := oldNames[oldID]; ok && aliasKey(other) != key {
					return nil, fmt.Errorf("%s: organization ID %q is shared by %q and %q", s.month, oldID, other, name)
				}
				oldNames[oldID] = name
			}
			if !known[key] {
				country, _ := org["country"].(string)
				known[key] = true
				settings.Organizations = append(settings.Organizations, configuredOrganization{
					Name: strings.TrimSpace(name), Country: country, ArchivedAt: archivedAt,
				})
			}
		}
		if len(s.orgs) > 0 {
			snapshots = append(snapshots, s)
		}
	}
	return snapshots, rows.Err()
}

// The migration transaction already holds the writer lock. A separate read
// connection sees the last committed state including any uncheckpointed WAL.
func backupBeforeDirectory(tx *sql.Tx) error {
	var path string
	// Skip fresh workspaces and in-memory databases.
	if err := tx.QueryRow(`SELECT file FROM pragma_database_list WHERE name='main'
		AND (EXISTS(SELECT 1 FROM settings) OR EXISTS(SELECT 1 FROM snapshots) OR EXISTS(SELECT 1 FROM flow_entries))`).Scan(&path); errors.Is(err, sql.ErrNoRows) {
		return nil
	} else if err != nil {
		return err
	}
	if path == "" {
		return nil
	}
	src, err := sqlite3.OpenFlags(path, sqlite3.OPEN_READONLY)
	if err != nil {
		return err
	}
	defer src.Close()
	copyPath, err := saveSQLiteCopy(src, path, ".before-organizations-*.db")
	if err != nil {
		return err
	}
	copyDB, err := sqlite3.OpenFlags(copyPath, sqlite3.OPEN_READONLY)
	if err == nil {
		err = errors.Join(checkSQLiteIntegrity(copyDB), copyDB.Close())
	}
	if err != nil {
		os.Remove(copyPath)
		return err
	}
	log.Printf("Verified pre-migration backup: %s", copyPath)
	return nil
}
