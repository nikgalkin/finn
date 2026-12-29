package main

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
)

const maxOrganizationID = 1<<53 - 1 // Number.MAX_SAFE_INTEGER in the web editor.

type configuredOrganization struct {
	extra      map[string]json.RawMessage
	ID         int64  `json:"id,omitempty"`
	Country    string `json:"country,omitempty"`
	Color      string `json:"color,omitempty"`
	Name       string `json:"name"`
	ArchivedAt string `json:"archivedAt,omitempty"`
	MCPAlias   string `json:"mcpAlias,omitempty"`
}

// Old settings stored names as strings.
func (org *configuredOrganization) UnmarshalJSON(raw []byte) error {
	if len(raw) > 0 && raw[0] == '"' {
		return json.Unmarshal(raw, &org.Name)
	}
	type fields configuredOrganization
	if err := json.Unmarshal(raw, (*fields)(org)); err != nil {
		return err
	}
	if err := json.Unmarshal(raw, &org.extra); err != nil {
		return err
	}
	for _, key := range []string{"id", "country", "color", "name", "archivedAt", "mcpAlias"} {
		delete(org.extra, key)
	}
	return nil
}

// Preserve metadata written by other versions, even when the settings UI only
// submits the fields that it knows about.
func (org configuredOrganization) MarshalJSON() ([]byte, error) {
	type fields configuredOrganization
	data, err := json.Marshal(fields(org))
	if err != nil || len(org.extra) == 0 {
		return data, err
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(data, &obj); err != nil {
		return nil, err
	}
	for k, v := range org.extra {
		obj[k] = v
	}
	return json.Marshal(obj)
}

type settingsReader interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

type directory []configuredOrganization

func (d directory) names() map[int64]string {
	result := make(map[int64]string, len(d))
	for _, o := range d {
		result[o.ID] = o.Name
	}
	return result
}

func loadDirectory(ctx context.Context, db settingsReader) (directory, error) {
	rows, err := db.QueryContext(ctx, `SELECT id,name,country,color,mcp_alias,archived_at,extra FROM organizations ORDER BY sort_order,id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := directory{}
	for rows.Next() {
		var o configuredOrganization
		var extra string
		if err := rows.Scan(&o.ID, &o.Name, &o.Country, &o.Color, &o.MCPAlias, &o.ArchivedAt, &extra); err != nil {
			return nil, err
		}
		if err := json.Unmarshal([]byte(extra), &o.extra); err != nil {
			return nil, err
		}
		result = append(result, o)
	}
	return result, rows.Err()
}

func insertOrganization(tx *sql.Tx, o configuredOrganization, order int) (int64, error) {
	if o.extra == nil {
		o.extra = map[string]json.RawMessage{}
	}
	extra, err := json.Marshal(o.extra)
	if err != nil {
		return 0, err
	}
	r, err := tx.Exec(`INSERT INTO organizations(name,country,color,mcp_alias,archived_at,sort_order,extra) VALUES(?,?,?,?,?,?,?)`,
		o.Name, o.Country, o.Color, o.MCPAlias, o.ArchivedAt, order, string(extra))
	if err != nil {
		return 0, err
	}
	id, err := r.LastInsertId()
	if id > maxOrganizationID {
		return 0, errors.New("organization ID exceeds the safe integer range")
	}
	return id, err
}

// Keep the directory out of master_data on disk. The web API and portable
// exports still expose the list next to the other settings.
func withDirectory(raw string, orgs directory) (string, error) {
	var obj map[string]json.RawMessage
	if err := json.Unmarshal([]byte(raw), &obj); err != nil || obj == nil {
		return "", errors.New("invalid master settings")
	}
	if orgs == nil {
		delete(obj, "organizations")
	} else {
		b, err := json.Marshal(orgs)
		if err != nil {
			return "", err
		}
		obj["organizations"] = b
	}
	result, err := json.Marshal(obj)
	return string(result), err
}

func snapshotOrganizations(root map[string]any) ([]map[string]any, error) {
	value, present := root["organizations"]
	if !present {
		return nil, nil
	}
	list, ok := value.([]any)
	if !ok {
		return nil, errors.New("invalid organizations array")
	}
	orgs := make([]map[string]any, len(list))
	for i, item := range list {
		org, ok := item.(map[string]any)
		if !ok {
			return nil, fmt.Errorf("invalid organizations[%d]", i)
		}
		orgs[i] = org
	}
	return orgs, nil
}

func directoryID(value any) int64 {
	n, ok := value.(json.Number)
	if !ok {
		return 0
	}
	id, err := n.Int64()
	if err != nil || id < 1 || id > maxOrganizationID {
		return 0
	}
	return id
}

func snapshotData(raw string, names map[int64]string, writing bool) (map[string]any, error) {
	root, err := decodeJSONObject(raw)
	if err != nil {
		return nil, err
	}
	orgs, err := snapshotOrganizations(root)
	if err != nil {
		return nil, err
	}
	seen := map[int64]bool{}
	for i, org := range orgs {
		id := directoryID(org["id"])
		name, ok := names[id]
		if !ok {
			return nil, fmt.Errorf("organizations[%d]: unknown organization ID, reload the directory", i)
		}
		if seen[id] {
			return nil, fmt.Errorf("duplicate organization ID %d", id)
		}
		seen[id] = true
		if writing {
			if supplied, present := org["name"]; present && supplied != name {
				return nil, fmt.Errorf("organization %d changed, reload settings", id)
			}
			delete(org, "name")
		} else {
			org["name"] = name
		}
	}
	return root, nil
}

// Snapshot revisions always use the stored JSON, before display names are added.
func snapshotJSON(raw string, names map[int64]string, writing bool) (string, error) {
	root, err := snapshotData(raw, names, writing)
	if err != nil {
		return "", err
	}
	if orgs, _ := root["organizations"].([]any); len(orgs) == 0 {
		return raw, nil
	}
	data, err := json.Marshal(root)
	return string(data), err
}

type flowRename struct {
	ID                                           int64
	Account, ToAccount, NewAccount, NewToAccount string
}

// Match exact journal values only. A transfer can have both names changed.
func planFlowRenames(tx *sql.Tx, renames map[string]string) ([]flowRename, error) {
	if len(renames) == 0 {
		return nil, nil
	}
	rows, err := tx.Query("SELECT id,account,to_account FROM flow_entries ORDER BY id")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	targets := map[string]bool{}
	for _, name := range renames {
		targets[aliasKey(name)] = true
	}
	var changes []flowRename
	for rows.Next() {
		var entry flowRename
		if err := rows.Scan(&entry.ID, &entry.Account, &entry.ToAccount); err != nil {
			return nil, err
		}
		entry.NewAccount = entry.Account
		entry.NewToAccount = entry.ToAccount
		for _, field := range []*string{&entry.NewAccount, &entry.NewToAccount} {
			if to, ok := renames[*field]; ok {
				*field = to
			} else if targets[aliasKey(*field)] {
				return nil, fmt.Errorf("Cash Flow already uses %q. Resolve the name collision before renaming", *field)
			}
		}
		if entry.NewAccount != entry.Account || entry.NewToAccount != entry.ToAccount {
			changes = append(changes, entry)
		}
	}
	return changes, rows.Err()
}

func applyFlowRenames(tx *sql.Tx, changes []flowRename) error {
	for _, c := range changes {
		if _, err := tx.Exec("UPDATE flow_entries SET account=?, to_account=? WHERE id=?", c.NewAccount, c.NewToAccount, c.ID); err != nil {
			return err
		}
	}
	return nil
}

func directoryRevision(orgs directory) string {
	b, _ := json.Marshal(orgs)
	return fmt.Sprintf("%x", sha256.Sum256(b))
}

func saveSettings(c *gin.Context, db *sql.DB) {
	var req struct {
		Value             string `json:"value" binding:"required"`
		DirectoryRevision string `json:"directoryRevision"`
		ConfirmRename     string `json:"confirmRename"`
	}
	bad := func(err error) { c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()}) }
	fail := func(err error) { c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()}) }
	if err := c.ShouldBindJSON(&req); err != nil {
		bad(err)
		return
	}
	var settings mcpSettings
	if err := json.Unmarshal([]byte(req.Value), &settings); err != nil {
		bad(errors.New("Invalid organization or Cash Flow settings"))
		return
	}
	if _, err := settings.flowNames(&mcpAliases{}); err != nil {
		bad(err)
		return
	}
	stripped, err := withDirectory(req.Value, nil)
	if err != nil {
		bad(err)
		return
	}
	ctx := c.Request.Context()
	tx, err := db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelSerializable})
	if err != nil {
		fail(err)
		return
	}
	defer tx.Rollback()
	current, err := loadDirectory(ctx, tx)
	if err != nil {
		fail(err)
		return
	}
	if req.DirectoryRevision != "" && directoryRevision(current) != req.DirectoryRevision {
		c.JSON(409, gin.H{"error": "Organizations have changed. Reload settings before saving."})
		return
	}
	next := settings.Organizations
	if next == nil {
		next = current
	}
	previous := current.names()
	keys := map[string]bool{}
	renames := map[string]string{}
	for i := range next {
		o := &next[i]
		o.Name = strings.TrimSpace(o.Name)
		key := aliasKey(o.Name)
		if key == "" || keys[key] {
			bad(errors.New("Each organization must have a unique, nonempty name."))
			return
		}
		keys[key] = true
		if o.ID != 0 {
			name, ok := previous[o.ID]
			if !ok {
				bad(errors.New("Unknown or duplicate organization ID."))
				return
			}
			if name != o.Name {
				renames[name] = o.Name
			}
			delete(previous, o.ID)
		}
	}
	if len(previous) > 0 {
		c.JSON(409, gin.H{"error": "Organizations cannot be removed. Reload settings and archive them instead."})
		return
	}
	changes, err := planFlowRenames(tx, renames)
	if err != nil {
		bad(err)
		return
	}
	if len(changes) > 0 {
		b, _ := json.Marshal(changes)
		token := fmt.Sprintf("%x", sha256.Sum256(b))
		if token != req.ConfirmRename {
			c.JSON(409, gin.H{"code": "confirm_rename", "token": token, "count": len(changes)})
			return
		}
	}
	if err := applyFlowRenames(tx, changes); err != nil {
		fail(err)
		return
	}
	// Free names for swaps. The leading space keeps temporary names distinct
	// from every trimmed name accepted above, including numeric names.
	for oldName := range renames {
		if _, err := tx.Exec("UPDATE organizations SET name=' '||id WHERE name=?", oldName); err != nil {
			fail(err)
			return
		}
	}
	for i := range next {
		o := &next[i]
		if o.ID == 0 {
			o.ID, err = insertOrganization(tx, *o, i)
		} else {
			_, err = tx.Exec(`UPDATE organizations SET name=?, country=?, color=?, mcp_alias=?, archived_at=?,sort_order=? WHERE id=?`, o.Name, o.Country, o.Color, o.MCPAlias, o.ArchivedAt, i, o.ID)
		}
		if err != nil {
			fail(err)
			return
		}
	}
	_, err = tx.Exec("INSERT INTO settings (key, value) VALUES ('master_data', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", stripped)
	if err != nil {
		fail(err)
		return
	}
	next, err = loadDirectory(ctx, tx)
	if err != nil {
		fail(err)
		return
	}
	value, err := withDirectory(stripped, next)
	if err != nil {
		fail(err)
		return
	}
	if err := tx.Commit(); err != nil {
		fail(err)
		return
	}
	c.JSON(200, gin.H{"status": "ok", "value": value, "directoryRevision": directoryRevision(next)})
}
