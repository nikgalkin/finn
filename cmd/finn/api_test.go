package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/gin-gonic/gin"
)

func TestCashFlowSaveLeavesSnapshotUnchanged(t *testing.T) {
	router, _ := newSnapshotTestRouter(t)
	const path = "/api/snapshots/2026-08"
	before := toolsRequest(t, router, http.MethodGet, path, nil)
	saved := toolsRequest(t, router, http.MethodPut, "/api/flows/months/2026-08", gin.H{
		"expectedEntries": []FlowEntry{},
		"entries":         []gin.H{{"account": "Bank", "tag": "cash", "direction": "in", "counterparty": "Employer", "currency": "USD", "amount": 25}},
	})
	if saved.Code != http.StatusOK || strings.Contains(saved.Body.String(), "snapshotDelta") {
		t.Fatalf("unexpected journal response: %d %s", saved.Code, saved.Body)
	}
	after := toolsRequest(t, router, http.MethodGet, path, nil)
	if before.Code != http.StatusOK || after.Code != http.StatusOK || after.Body.String() != before.Body.String() {
		t.Fatalf("snapshot changed: %s -> %s", before.Body, after.Body)
	}
}

func TestSnapshotSaveRejectsStaleDraft(t *testing.T) {
	router, _ := newSnapshotTestRouter(t)
	path := "/api/snapshots/2026-08"

	read := func() (data, revision string) {
		t.Helper()
		response := toolsRequest(t, router, http.MethodGet, path, nil)
		var snapshot struct {
			Data     string `json:"data"`
			Revision string `json:"revision"`
		}
		if err := json.Unmarshal(response.Body.Bytes(), &snapshot); err != nil || response.Code != http.StatusOK || snapshot.Revision == "" {
			t.Fatalf("could not load snapshot revision: %d %s (%v)", response.Code, response.Body, err)
		}
		return snapshot.Data, snapshot.Revision
	}

	before, revision := read()
	updated := toolsRequest(t, router, http.MethodPut, path, gin.H{
		"month": "2026-08", "expectedRevision": revision,
		"data": strings.Replace(before, `"amount":100`, `"amount":125`, 1),
	})
	if updated.Code != http.StatusOK {
		t.Fatalf("concurrent edit = %d: %s", updated.Code, updated.Body)
	}

	body := gin.H{
		"month": "2026-08", "data": strings.Replace(before, "Month note", "Edited note", 1),
		"duration_seconds": 124, "expectedRevision": revision,
	}
	stale := toolsRequest(t, router, http.MethodPut, path, body)
	if stale.Code != http.StatusConflict || !strings.Contains(stale.Body.String(), "snapshot_changed") {
		t.Fatalf("stale save = %d: %s", stale.Code, stale.Body)
	}
	latest, latestRevision := read()
	if latestRevision == revision || !strings.Contains(latest, `"amount":125`) || strings.Contains(latest, "Edited note") {
		t.Fatalf("balance update was lost: %s", latest)
	}

	body["expectedRevision"] = latestRevision
	body["data"] = strings.Replace(latest, "Month note", "Edited note", 1)
	fresh := toolsRequest(t, router, http.MethodPut, path, body)
	if fresh.Code != http.StatusOK {
		t.Fatalf("fresh save = %d: %s", fresh.Code, fresh.Body)
	}
	saved, _ := read()
	if saved != body["data"] {
		t.Fatalf("saved snapshot = %s, want %s", saved, body["data"])
	}
}

func TestSnapshotRecoveryCreatesASeparateSnapshotWithoutOverwriting(t *testing.T) {
	router, db := newSnapshotTestRouter(t)

	source := "/api/snapshots/2026-08"
	opened := toolsRequest(t, router, http.MethodGet, source, nil)
	var snapshot struct {
		ID       int64
		Data     string
		Revision string
	}
	if err := json.Unmarshal(opened.Body.Bytes(), &snapshot); err != nil || opened.Code != http.StatusOK {
		t.Fatalf("load original = %d %s (%v)", opened.Code, opened.Body, err)
	}
	existing := SnapshotRequest{Month: "2026-09", Data: `{"comment":"existing"}`}
	if setup := toolsRequest(t, router, http.MethodPost, "/api/snapshots", existing); setup.Code != http.StatusOK {
		t.Fatalf("setup occupied month = %d: %s", setup.Code, setup.Body)
	}
	if deleted := toolsRequest(t, router, http.MethodDelete, source, nil); deleted.Code != http.StatusOK {
		t.Fatalf("delete original = %d: %s", deleted.Code, deleted.Body)
	}

	draft := SnapshotRequest{Month: "2026-09", Data: strings.Replace(snapshot.Data, "Month note", "Recovered note", 1), DurationSeconds: 124}
	response := toolsRequest(t, router, http.MethodPut, source, struct {
		SnapshotRequest
		ExpectedRevision string `json:"expectedRevision"`
	}{draft, snapshot.Revision})
	if response.Code != http.StatusConflict || !strings.Contains(response.Body.String(), "snapshot_missing") {
		t.Fatalf("update a deleted source = %d: %s", response.Code, response.Body)
	}
	if response := toolsRequest(t, router, http.MethodPost, "/api/snapshots", draft); response.Code != http.StatusConflict {
		t.Fatalf("create in an occupied month = %d: %s", response.Code, response.Body)
	}
	var savedData string
	if err := db.QueryRow("SELECT data FROM snapshots WHERE month = ?", existing.Month).Scan(&savedData); err != nil || savedData != existing.Data {
		t.Fatalf("occupied month data = %s (%v)", savedData, err)
	}

	draft.Month = "2026-10"
	if response := toolsRequest(t, router, http.MethodPost, "/api/snapshots", draft); response.Code != http.StatusOK {
		t.Fatalf("recover in a free month = %d: %s", response.Code, response.Body)
	}
	storedDraft, err := snapshotJSON(draft.Data, map[int64]string{1: "Bank"}, true)
	if err != nil {
		t.Fatal(err)
	}
	var id int64
	var duration int
	err = db.QueryRow("SELECT id, data, duration_seconds FROM snapshots WHERE month = ?", draft.Month).Scan(&id, &savedData, &duration)
	if err != nil || savedData != storedDraft || duration != draft.DurationSeconds || id == snapshot.ID {
		t.Fatalf("recovered snapshot = id %d, data %s, duration %d (%v)", id, savedData, duration, err)
	}
}

func TestIsLocalRequest(t *testing.T) {
	tests := []struct {
		name       string
		remoteAddr string
		origin     string
		want       bool
	}{
		{name: "local request without origin", remoteAddr: "127.0.0.1:41000", want: true},
		{name: "localhost origin", remoteAddr: "127.0.0.1:41000", origin: "http://localhost:8080", want: true},
		{name: "loopback origin", remoteAddr: "127.0.0.1:41000", origin: "http://127.0.0.1:5173", want: true},
		{name: "external origin", remoteAddr: "127.0.0.1:41000", origin: "https://example.com", want: false},
		{name: "external client", remoteAddr: "192.0.2.10:41000", origin: "http://localhost:8080", want: false},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			request := httptest.NewRequest("POST", "http://localhost/api/shutdown", nil)
			request.RemoteAddr = tt.remoteAddr
			if tt.origin != "" {
				request.Header.Set("Origin", tt.origin)
			}

			if got := isLocalRequest(request); got != tt.want {
				t.Fatalf("isLocalRequest() = %v, want %v", got, tt.want)
			}
		})
	}
}

func TestIsLoopbackOrigin(t *testing.T) {
	tests := []struct {
		origin string
		want   bool
	}{
		{origin: "http://localhost:8080", want: true},
		{origin: "http://127.0.0.1:5173", want: true},
		{origin: "http://[::1]:8080", want: true},
		{origin: "https://example.com", want: false},
		{origin: "http://localhost.evil.com", want: false},
		{origin: "null", want: false},
		{origin: "", want: false},
	}

	for _, tt := range tests {
		t.Run(tt.origin, func(t *testing.T) {
			if got := isLoopbackOrigin(tt.origin); got != tt.want {
				t.Fatalf("isLoopbackOrigin(%q) = %v, want %v", tt.origin, got, tt.want)
			}
		})
	}
}

func TestCORSOnlyAnswersLoopbackOrigins(t *testing.T) {
	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.Use(newCORSMiddleware())
	router.GET("/api/version", func(c *gin.Context) { c.JSON(http.StatusOK, gin.H{"version": "test"}) })

	local := httptest.NewRequest(http.MethodGet, "/api/version", nil)
	local.RemoteAddr = "127.0.0.1:41000"
	local.Header.Set("Origin", "http://localhost:5173")
	localResponse := httptest.NewRecorder()
	router.ServeHTTP(localResponse, local)

	if allowed := localResponse.Header().Get("Access-Control-Allow-Origin"); allowed != "http://localhost:5173" {
		t.Fatalf("loopback origin was not allowed: %q", allowed)
	}

	foreign := httptest.NewRequest(http.MethodGet, "/api/version", nil)
	foreign.RemoteAddr = "127.0.0.1:41000"
	foreign.Header.Set("Origin", "https://example.com")
	foreignResponse := httptest.NewRecorder()
	router.ServeHTTP(foreignResponse, foreign)

	if allowed := foreignResponse.Header().Get("Access-Control-Allow-Origin"); allowed != "" {
		t.Fatalf("foreign origin received CORS approval: %q", allowed)
	}
}

func TestAPIRejectsForeignOrigins(t *testing.T) {
	gin.SetMode(gin.TestMode)
	router := gin.New()
	setupAPI(router, nil, "test", func() {}, func() BackupReport {
		return BackupReport{Status: backupStatusSkipped}
	})

	paths := []struct {
		method string
		path   string
	}{
		{method: http.MethodGet, path: "/api/snapshots"},
		{method: http.MethodGet, path: "/api/snapshots/2026-07"},
		{method: http.MethodPatch, path: "/api/snapshots/2026-07/comment"},
		{method: http.MethodDelete, path: "/api/snapshots/2026-07"},
		{method: http.MethodGet, path: "/api/settings"},
		{method: http.MethodGet, path: "/api/rates"},
		{method: http.MethodGet, path: "/api/flows"},
		{method: http.MethodGet, path: "/api/version"},
	}

	for _, endpoint := range paths {
		t.Run(endpoint.method+" "+endpoint.path, func(t *testing.T) {
			request := httptest.NewRequest(endpoint.method, endpoint.path, nil)
			request.RemoteAddr = "127.0.0.1:41000"
			request.Header.Set("Origin", "https://example.com")
			response := httptest.NewRecorder()
			router.ServeHTTP(response, request)

			if response.Code != http.StatusForbidden {
				t.Fatalf("%s %s status = %d, want %d; body: %s", endpoint.method, endpoint.path, response.Code, http.StatusForbidden, response.Body.String())
			}
		})
	}
}

func TestShutdownBackup(t *testing.T) {
	gin.SetMode(gin.TestMode)
	for _, tc := range []struct {
		status string
		code   int
	}{
		{backupStatusSuccess, http.StatusAccepted},
		{backupStatusSkipped, http.StatusAccepted},
		{backupStatusPartial, http.StatusAccepted},
		{backupStatusFailed, http.StatusServiceUnavailable},
		{"bypassed", http.StatusAccepted},
	} {
		t.Run(tc.status, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				var backupRan, shutdownRequested bool
				router := gin.New()
				setupAPI(router, nil, "test", func() { shutdownRequested = true }, func() BackupReport {
					backupRan = true
					return BackupReport{Status: tc.status}
				})
				path := "/api/shutdown"
				if tc.status == "bypassed" {
					path += "?skip_backup=true"
				}
				response := toolsRequest(t, router, http.MethodPost, path, nil)
				var result struct{ Backup BackupReport }
				if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil ||
					response.Code != tc.code || result.Backup.Status != tc.status {
					t.Fatalf("shutdown = %d %s, want %d with backup %q (%v)", response.Code, response.Body, tc.code, tc.status, err)
				}
				// Advance the virtual clock past the delayed shutdown.
				time.Sleep(time.Second)
				synctest.Wait()
				if backupRan != (tc.status != "bypassed") || shutdownRequested != (tc.code == http.StatusAccepted) {
					t.Fatalf("backup ran = %t, shutdown requested = %t", backupRan, shutdownRequested)
				}
			})
		})
	}
}

func TestDatabaseScope(t *testing.T) {
	path := filepath.Join(t.TempDir(), "personal.db")
	db := newMigratedTestDB(t, path)
	scope, err := databaseScope(db, false)
	if err != nil || scope == "" || strings.Contains(scope, path) {
		t.Fatalf("scope %q: %v", scope, err)
	}
	before, err := databaseFingerprint(db)
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	db = newMigratedTestDB(t, path)
	if again, err := databaseScope(db, false); err != nil || again != scope {
		t.Fatalf("scope changed on restart: %q, %v", again, err)
	}
	if after, err := databaseFingerprint(db); err != nil || before != after {
		t.Fatalf("fingerprint changed on restart: %v", err)
	}
	if settings, err := loadPortableSettings(db); err != nil || len(settings) != 0 {
		t.Fatalf("database ID leaked to export: %v, %v", settings, err)
	}
	demo, err := databaseScope(db, true)
	if err != nil || !strings.HasPrefix(demo, "demo-") || demo == scope {
		t.Fatalf("demo scope: %q, %v", demo, err)
	}
	other := newMigratedTestDB(t, ":memory:")
	var id string
	if err := db.QueryRow("SELECT value FROM settings WHERE key='database_id'").Scan(&id); err != nil {
		t.Fatal(err)
	}
	if _, err := other.Exec("INSERT INTO settings VALUES ('database_id', ?)", id); err != nil {
		t.Fatal(err)
	}
	if clone, err := databaseScope(other, false); err != nil || clone == scope {
		t.Fatalf("copy shares scope: %q, %v", clone, err)
	}

	router := gin.New()
	setupAPI(router, db, scope, nil, nil)
	response := toolsRequest(t, router, "GET", "/api/settings", nil)
	var result struct{ DatabaseScope string }
	if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil || result.DatabaseScope != scope {
		t.Fatalf("wrong scope: %s", response.Body)
	}
	if _, err := db.Exec("INSERT INTO settings VALUES ('master_data', 'invalid')"); err != nil {
		t.Fatal(err)
	}
	result.DatabaseScope = ""
	response = toolsRequest(t, router, "GET", "/api/settings", nil)
	if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil || response.Code != 500 || result.DatabaseScope != scope {
		t.Fatalf("missing scope for repair tools: %d %s", response.Code, response.Body)
	}
}

func TestDatabaseScopeRequiredAcrossAPI(t *testing.T) {
	console := newTestSQLConsole(t)
	router := gin.New()
	router.Use(newCORSMiddleware())
	api := setupAPI(router, console.appDB, "test", nil, nil)
	setupToolsAPI(api, &Config{}, console.appDB, false)
	console.registerRoutes(api)

	for _, route := range router.Routes() {
		for _, scope := range []string{"", "old-database"} {
			if route.Method == http.MethodGet && scope == "" {
				continue // GET /settings bootstraps the tab.
			}
			request := httptest.NewRequest(route.Method, route.Path, nil)
			request.RemoteAddr = "127.0.0.1:41000"
			if scope != "" {
				request.Header.Set(databaseHeader, scope)
			}
			recorder := httptest.NewRecorder()
			router.ServeHTTP(recorder, request)
			if recorder.Code != http.StatusPreconditionFailed {
				t.Errorf("%s %s scope %q: got %d", route.Method, route.Path, scope, recorder.Code)
			}
		}
	}
	assertQueryCount(t, console.appDB, "SELECT count(*) FROM snapshots", 2)

	preflight := httptest.NewRequest(http.MethodOptions, "/api/snapshots/2026-01", nil)
	preflight.Header.Set("Origin", "http://localhost:5173")
	preflight.Header.Set("Access-Control-Request-Method", "DELETE")
	preflight.Header.Set("Access-Control-Request-Headers", databaseHeader)
	response := httptest.NewRecorder()
	router.ServeHTTP(response, preflight)
	if response.Code != http.StatusNoContent || !strings.Contains(response.Header().Get("Access-Control-Allow-Headers"), databaseHeader) {
		t.Fatalf("database header not allowed by CORS: %d %v", response.Code, response.Header())
	}
	deleted := toolsRequest(t, router, "DELETE", "/api/snapshots/2026-01", nil)
	if deleted.Code != http.StatusOK {
		t.Fatalf("current tab delete: %d %s", deleted.Code, deleted.Body)
	}
	assertQueryCount(t, console.appDB, "SELECT count(*) FROM snapshots", 1)
}
