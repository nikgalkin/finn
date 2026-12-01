package main

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

func TestSnapshotBalanceUpdateKeepsOtherRowsAndRejectsStalePreview(t *testing.T) {
	router, db := newSnapshotCommentTestRouter(t)
	setupSnapshotBalanceAPI(router.Group("/api"), db)
	path := "/api/snapshots/2026-08/balances"
	request := func(expectedData string, snapshotID int) string {
		t.Helper()
		body, err := json.Marshal(map[string]any{
			"snapshotID":   snapshotID,
			"expectedData": expectedData,
			"amounts":      []map[string]any{{"organizationIndex": 0, "balanceIndex": 1, "amount": 0}},
		})
		if err != nil {
			t.Fatal(err)
		}
		return string(body)
	}

	preview := request(commentSnapshotData, 1)
	for range 2 {
		response := performFlowRequest(router, http.MethodPatch, path, preview)
		if response.Code != http.StatusOK {
			t.Fatalf("apply: got %d, %s", response.Code, response.Body)
		}
	}
	var saved string
	var duration int
	if err := db.QueryRow("SELECT data, duration_seconds FROM snapshots WHERE id = 1").Scan(&saved, &duration); err != nil {
		t.Fatal(err)
	}
	if duration != 123 || !strings.Contains(saved, `"amount":100`) ||
		!strings.Contains(saved, `"amount":0,"comment":"Second note"`) || !strings.Contains(saved, `"custom":{"keep":true}`) {
		t.Fatalf("unexpected snapshot: %s, duration %d", saved, duration)
	}

	edited := strings.Replace(saved, "Second note", "Updated elsewhere", 1)
	if _, err := db.Exec("UPDATE snapshots SET data = ? WHERE id = 1", edited); err != nil {
		t.Fatal(err)
	}
	for _, body := range []string{preview, request(edited, 2)} {
		response := performFlowRequest(router, http.MethodPatch, path, body)
		if response.Code != http.StatusConflict {
			t.Fatalf("stale preview: got %d, %s", response.Code, response.Body)
		}
	}
	if err := db.QueryRow("SELECT data FROM snapshots WHERE id = 1").Scan(&saved); err != nil || saved != edited {
		t.Fatalf("concurrent edit was overwritten: %s, %v", saved, err)
	}
}
