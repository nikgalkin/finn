package main

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
)

func newFlowAPITestRouter(t *testing.T) (*gin.Engine, *sql.DB) {
	t.Helper()
	db := newMigratedTestDB(t, ":memory:")

	gin.SetMode(gin.TestMode)
	router := gin.New()
	setupFlowAPI(router.Group("/api"), db)
	return router, db
}

func performFlowRequest(router http.Handler, method, path, body string) *httptest.ResponseRecorder {
	request := httptest.NewRequest(method, path, strings.NewReader(body))
	request.Header.Set("Content-Type", "application/json")
	response := httptest.NewRecorder()
	router.ServeHTTP(response, request)
	return response
}

func TestFlowAPICRUD(t *testing.T) {
	router, _ := newFlowAPITestRouter(t)

	created := performFlowRequest(router, http.MethodPost, "/api/flows", `{
		"month":"2026-07", "direction":"in", "counterparty":" Acme ",
		"currency":"usd", "amount":1200.5, "taxRate":6, "category":"Salary", "comment":"July salary"
	}`)
	if created.Code != http.StatusCreated {
		t.Fatalf("create status = %d, want %d; body: %s", created.Code, http.StatusCreated, created.Body.String())
	}
	var entry FlowEntry
	if err := json.Unmarshal(created.Body.Bytes(), &entry); err != nil {
		t.Fatal(err)
	}
	if entry.ID == 0 || entry.EntryType != "external" || entry.Counterparty != "Acme" || entry.Currency != "USD" || entry.TaxRate != 6 {
		t.Fatalf("created entry = %+v, want normalized fields and id", entry)
	}

	listed := performFlowRequest(router, http.MethodGet, "/api/flows", "")
	if listed.Code != http.StatusOK {
		t.Fatalf("list status = %d, want %d", listed.Code, http.StatusOK)
	}
	var entries []FlowEntry
	if err := json.Unmarshal(listed.Body.Bytes(), &entries); err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || entries[0].ID != entry.ID {
		t.Fatalf("listed entries = %+v, want created entry", entries)
	}

	updated := performFlowRequest(router, http.MethodPut, "/api/flows/"+strconv.FormatInt(entry.ID, 10), `{
		"month":"2026-07", "direction":"out", "counterparty":"Landlord",
		"currency":"USD", "amount":800, "category":"Living expense", "comment":"Rent"
	}`)
	if updated.Code != http.StatusOK {
		t.Fatalf("update status = %d, want %d; body: %s", updated.Code, http.StatusOK, updated.Body.String())
	}
	if err := json.Unmarshal(updated.Body.Bytes(), &entry); err != nil {
		t.Fatal(err)
	}
	if entry.Direction != "out" || entry.Counterparty != "Landlord" {
		t.Fatalf("updated entry = %+v, want outgoing Landlord flow", entry)
	}

	deleted := performFlowRequest(router, http.MethodDelete, "/api/flows/"+strconv.FormatInt(entry.ID, 10), "")
	if deleted.Code != http.StatusOK {
		t.Fatalf("delete status = %d, want %d", deleted.Code, http.StatusOK)
	}
}

func TestFlowAPIListsNewestMonthAndIDFirst(t *testing.T) {
	router, db := newFlowAPITestRouter(t)
	first := insertFlowTestEntry(t, db, "2027-01", "out", "Shop", 1)
	older := insertFlowTestEntry(t, db, "2026-12", "out", "Shop", 2)
	second := insertFlowTestEntry(t, db, "2027-01", "out", "Shop", 3)
	list := performFlowRequest(router, http.MethodGet, "/api/flows", "")
	var entries []FlowEntry
	if err := json.Unmarshal(list.Body.Bytes(), &entries); err != nil {
		t.Fatal(err)
	}
	if len(entries) != 3 || entries[0].ID != second || entries[1].ID != first || entries[2].ID != older {
		t.Fatalf("unexpected journal order: %+v", entries)
	}
}

func TestFlowAPIStoresTransferAsCashFlowMovement(t *testing.T) {
	router, _ := newFlowAPITestRouter(t)
	created := performFlowRequest(router, http.MethodPost, "/api/flows", `{
		"month":"2026-07", "entryType":"transfer", "account":" Alfa ", "toAccount":"Broker",
		"currency":"rub", "toCurrency":"usd", "amount":100000, "toAmount":1100, "comment":" P2P "
	}`)
	if created.Code != http.StatusCreated {
		t.Fatalf("create transfer status = %d, want %d; body: %s", created.Code, http.StatusCreated, created.Body.String())
	}
	var transfer FlowEntry
	if err := json.Unmarshal(created.Body.Bytes(), &transfer); err != nil {
		t.Fatal(err)
	}
	if transfer.EntryType != "transfer" || transfer.Direction != "out" || transfer.Account != "Alfa" || transfer.ToAccount != "Broker" || transfer.Currency != "RUB" || transfer.ToCurrency != "USD" || transfer.ToAmount != 1100 {
		t.Fatalf("created transfer = %+v, want normalized transfer fields", transfer)
	}
}

func TestFlowAPIRejectsInvalidEntry(t *testing.T) {
	router, _ := newFlowAPITestRouter(t)
	response := performFlowRequest(router, http.MethodPost, "/api/flows", `{
		"month":"2026-13", "direction":"sideways", "counterparty":"", "currency":"", "amount":0
	}`)
	if response.Code != http.StatusBadRequest {
		t.Fatalf("invalid create status = %d, want %d", response.Code, http.StatusBadRequest)
	}
}

func TestFlowAPIRejectsInvalidTaxRate(t *testing.T) {
	router, _ := newFlowAPITestRouter(t)
	response := performFlowRequest(router, http.MethodPost, "/api/flows", `{
		"month":"2026-07", "direction":"in", "counterparty":"Acme", "currency":"USD", "amount":100, "taxRate":101
	}`)
	if response.Code != http.StatusBadRequest {
		t.Fatalf("invalid tax status = %d, want %d", response.Code, http.StatusBadRequest)
	}
}

func TestFlowAPIImportsEntriesAndSkipsExactDuplicates(t *testing.T) {
	router, db := newFlowAPITestRouter(t)
	insertFlowTestEntry(t, db, "2026-07", "in", "Acme", 100)

	response := performFlowRequest(router, http.MethodPost, "/api/flows/import", `{
		"entries":[
			{"month":"2026-07","direction":"in","counterparty":" Acme ","currency":"usd","amount":100,"taxRate":0,"category":"","comment":""},
			{"month":"2026-07","direction":"out","counterparty":"Landlord","currency":"rub","amount":80,"taxRate":0,"category":"Rent","comment":"July"},
			{"month":"2026-07","direction":"out","counterparty":"Landlord","currency":"RUB","amount":80,"taxRate":0,"category":"Rent","comment":"July"}
		]
	}`)
	if response.Code != http.StatusOK {
		t.Fatalf("import status = %d, want %d; body: %s", response.Code, http.StatusOK, response.Body.String())
	}

	var result FlowImportResult
	if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	if result.Imported != 1 || result.Skipped != 2 {
		t.Fatalf("import result = %+v, want 1 imported and 2 skipped", result)
	}

	var count int
	if err := db.QueryRow("SELECT COUNT(*) FROM flow_entries").Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 2 {
		t.Fatalf("flow entry count = %d, want 2", count)
	}
}

func TestFlowAPIImportsExactDuplicatesWhenRequested(t *testing.T) {
	router, db := newFlowAPITestRouter(t)
	insertFlowTestEntry(t, db, "2026-07", "in", "Acme", 100)

	response := performFlowRequest(router, http.MethodPost, "/api/flows/import", `{
		"allowDuplicates":true,
		"entries":[
			{"month":"2026-07","direction":"in","counterparty":"Acme","currency":"USD","amount":100},
			{"month":"2026-07","direction":"in","counterparty":"Acme","currency":"USD","amount":100}
		]
	}`)
	if response.Code != http.StatusOK {
		t.Fatalf("duplicate import status = %d, want %d; body: %s", response.Code, http.StatusOK, response.Body.String())
	}

	var result FlowImportResult
	if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	if result.Imported != 2 || result.Skipped != 0 {
		t.Fatalf("duplicate import result = %+v, want 2 imported and 0 skipped", result)
	}

	var count int
	if err := db.QueryRow("SELECT COUNT(*) FROM flow_entries").Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 3 {
		t.Fatalf("flow entry count = %d, want 3", count)
	}
}

func TestFlowAPIImportDistinguishesAccountsAndTags(t *testing.T) {
	router, _ := newFlowAPITestRouter(t)
	const body = `{"entries":[
		{"month":"2026-07","direction":"in","counterparty":"Acme","account":"Bank A","tag":"cash","currency":"USD","amount":100},
		{"month":"2026-07","direction":"in","counterparty":"Acme","account":"Bank B","tag":"cash","currency":"USD","amount":100},
		{"month":"2026-07","direction":"in","counterparty":"Acme","account":"Bank B","tag":"stocks","currency":"USD","amount":100},
		{"month":"2026-07","direction":"in","counterparty":" Acme ","account":" Bank B ","tag":"stocks","currency":"usd","amount":100},
		{"month":"2026-07","entryType":"transfer","account":"Bank A","tag":"cash","currency":"USD","amount":100,"toAccount":"Bank B","toTag":"cash","toCurrency":"USD","toAmount":100},
		{"month":"2026-07","entryType":"transfer","account":"Bank A","tag":"stocks","currency":"USD","amount":100,"toAccount":"Bank B","toTag":"cash","toCurrency":"USD","toAmount":100},
		{"month":"2026-07","entryType":"transfer","account":"Bank A","tag":"stocks","currency":"USD","amount":100,"toAccount":"Bank B","toTag":"checking","toCurrency":"USD","toAmount":100},
		{"month":"2026-07","entryType":"transfer","account":"Bank A","tag":"stocks","currency":"USD","amount":100,"toAccount":"Bank B","toTag":"checking","toCurrency":"USD","toAmount":100}
	]}`

	for _, want := range []FlowImportResult{{Imported: 6, Skipped: 2}, {Skipped: 8}} {
		response := performFlowRequest(router, http.MethodPost, "/api/flows/import", body)
		var result FlowImportResult
		if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil ||
			response.Code != http.StatusOK || result != want {
			t.Fatalf("import = %d %s, want %+v (%v)", response.Code, response.Body, want, err)
		}
	}
	entries := readFlowPeriodTest(t, router, "2026-07")
	if len(entries) != 6 {
		t.Fatalf("saved entries = %+v, want six distinct movements", entries)
	}
}

func TestFlowAPIImportRejectsInvalidFileWithoutPartialSave(t *testing.T) {
	router, db := newFlowAPITestRouter(t)

	response := performFlowRequest(router, http.MethodPost, "/api/flows/import", `{
		"entries":[
			{"month":"2026-07","direction":"in","counterparty":"Acme","currency":"USD","amount":100},
			{"month":"2026-13","direction":"in","counterparty":"Broken","currency":"USD","amount":50}
		]
	}`)
	if response.Code != http.StatusBadRequest {
		t.Fatalf("invalid import status = %d, want %d; body: %s", response.Code, http.StatusBadRequest, response.Body.String())
	}

	var count int
	if err := db.QueryRow("SELECT COUNT(*) FROM flow_entries").Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatalf("flow entry count after invalid import = %d, want 0", count)
	}
}

func TestFlowAPISavesWholeMonthAtomically(t *testing.T) {
	router, db := newFlowAPITestRouter(t)
	firstID := insertFlowTestEntry(t, db, "2026-07", "in", "Acme", 100)
	secondID := insertFlowTestEntry(t, db, "2026-07", "out", "Landlord", 50)
	otherMonthID := insertFlowTestEntry(t, db, "2026-06", "in", "Acme", 90)

	response := saveFlowPeriodTest(t, router, readFlowPeriodTest(t, router, "2026-07"), `[
			{"id":`+strconv.FormatInt(firstID, 10)+`,"direction":"in","counterparty":" Acme Inc ","currency":"usd","amount":125,"taxRate":6,"category":"Salary","comment":"Adjusted"},
			{"direction":"out","counterparty":"Tax office","currency":"rub","amount":15,"category":"Taxes","comment":""}
	]`)
	if response.Code != http.StatusOK {
		t.Fatalf("save period status = %d, want %d; body: %s", response.Code, http.StatusOK, response.Body.String())
	}

	var saved []FlowEntry
	if err := json.Unmarshal(response.Body.Bytes(), &saved); err != nil {
		t.Fatal(err)
	}
	if len(saved) != 2 || saved[0].ID != firstID || saved[0].Counterparty != "Acme Inc" || saved[0].Currency != "USD" || saved[0].TaxRate != 6 || saved[1].ID == 0 {
		t.Fatalf("saved entries = %+v, want updated and inserted normalized entries", saved)
	}

	var deletedCount int
	if err := db.QueryRow("SELECT COUNT(*) FROM flow_entries WHERE id = ?", secondID).Scan(&deletedCount); err != nil {
		t.Fatal(err)
	}
	if deletedCount != 0 {
		t.Fatalf("removed period entry count = %d, want 0", deletedCount)
	}
	var otherMonthCount int
	if err := db.QueryRow("SELECT COUNT(*) FROM flow_entries WHERE id = ?", otherMonthID).Scan(&otherMonthCount); err != nil {
		t.Fatal(err)
	}
	if otherMonthCount != 1 {
		t.Fatalf("other month entry count = %d, want 1", otherMonthCount)
	}
}

func TestFlowAPIPeriodRejectsForeignIDWithoutPartialSave(t *testing.T) {
	router, db := newFlowAPITestRouter(t)
	periodID := insertFlowTestEntry(t, db, "2026-07", "in", "Original", 100)
	foreignID := insertFlowTestEntry(t, db, "2026-06", "in", "Other", 90)

	response := saveFlowPeriodTest(t, router, readFlowPeriodTest(t, router, "2026-07"), `[
			{"id":`+strconv.FormatInt(periodID, 10)+`,"direction":"in","counterparty":"Changed","currency":"USD","amount":125},
			{"id":`+strconv.FormatInt(foreignID, 10)+`,"direction":"out","counterparty":"Foreign","currency":"USD","amount":15}
	]`)
	if response.Code != http.StatusBadRequest {
		t.Fatalf("foreign id status = %d, want %d; body: %s", response.Code, http.StatusBadRequest, response.Body.String())
	}

	var counterparty string
	if err := db.QueryRow("SELECT counterparty FROM flow_entries WHERE id = ?", periodID).Scan(&counterparty); err != nil {
		t.Fatal(err)
	}
	if counterparty != "Original" {
		t.Fatalf("counterparty after rolled back save = %q, want Original", counterparty)
	}
}

func TestFlowAPIPeriodRejectsStaleMonth(t *testing.T) {
	router, db := newFlowAPITestRouter(t)
	id := insertFlowTestEntry(t, db, "2026-07", "in", "Original", 100)
	const month = "2026-07"
	drafts := `[{"id":` + strconv.FormatInt(id, 10) + `,"direction":"in","counterparty":"Draft","currency":"USD","amount":125}]`

	before := readFlowPeriodTest(t, router, month)
	if _, err := db.Exec("UPDATE flow_entries SET comment = 'Edited elsewhere' WHERE id = ?", id); err != nil {
		t.Fatal(err)
	}
	if response := saveFlowPeriodTest(t, router, before, drafts); response.Code != http.StatusConflict {
		t.Fatalf("save after concurrent edit = %d: %s", response.Code, response.Body)
	}
	afterEdit := readFlowPeriodTest(t, router, month)
	if len(afterEdit) != 1 || afterEdit[0].Comment != "Edited elsewhere" || afterEdit[0].Amount != 100 {
		t.Fatalf("edited operation was overwritten: %+v", afterEdit)
	}

	newID := insertFlowTestEntry(t, db, month, "out", "Added elsewhere", 25)
	if response := saveFlowPeriodTest(t, router, afterEdit, drafts); response.Code != http.StatusConflict {
		t.Fatalf("save after concurrent addition = %d: %s", response.Code, response.Body)
	}
	afterAdd := readFlowPeriodTest(t, router, month)
	if len(afterAdd) != 2 || afterAdd[0].ID != newID || afterAdd[1] != afterEdit[0] {
		t.Fatalf("month changed despite conflict: %+v", afterAdd)
	}
	merged := append([]FlowEntry(nil), afterAdd...)
	merged[1].Amount = 125
	response := toolsRequest(t, router, http.MethodPut, "/api/flows/months/"+month,
		FlowPeriodRequest{ExpectedEntries: afterAdd, Entries: merged})
	if response.Code != http.StatusOK {
		t.Fatalf("save merged period = %d: %s", response.Code, response.Body)
	}
	if latest := readFlowPeriodTest(t, router, month); len(latest) != 2 || latest[0] != afterAdd[0] ||
		latest[1].Amount != 125 || latest[1].Comment != "Edited elsewhere" {
		t.Fatalf("rebased period lost changes: %+v", latest)
	}
}

func TestFlowAPICommentPreservesConcurrentMovementChanges(t *testing.T) {
	router, db := newFlowAPITestRouter(t)
	const month = "2026-07"
	id := insertFlowTestEntry(t, db, month, "in", "Employer", 100)
	path := "/api/flows/" + strconv.FormatInt(id, 10) + "/comment"
	before := readFlowPeriodTest(t, router, month)
	period := saveFlowPeriodTest(t, router, before, `[{"id":`+strconv.FormatInt(id, 10)+
		`,"direction":"in","counterparty":"Employer","currency":"USD","amount":125,"tag":"cash"}]`)
	if period.Code != http.StatusOK {
		t.Fatalf("save period = %d: %s", period.Code, period.Body)
	}

	for range 2 {
		response := performFlowRequest(router, http.MethodPatch, path, `{"originalText":"","text":" Added a note "}`)
		var saved FlowEntry
		if err := json.Unmarshal(response.Body.Bytes(), &saved); err != nil || response.Code != http.StatusOK ||
			saved.ID != id || saved.Amount != 125 || saved.Tag != "cash" || saved.Comment != "Added a note" {
			t.Fatalf("comment update = %d %s (%v)", response.Code, response.Body, err)
		}
	}

	stale := performFlowRequest(router, http.MethodPatch, path, `{"originalText":"","text":"Other note"}`)
	var conflict struct{ Entry FlowEntry }
	if err := json.Unmarshal(stale.Body.Bytes(), &conflict); err != nil ||
		stale.Code != http.StatusConflict || conflict.Entry.Comment != "Added a note" {
		t.Fatalf("stale comment = %d %s (%v)", stale.Code, stale.Body, err)
	}
	if got := readFlowPeriodTest(t, router, month); len(got) != 1 || got[0] != conflict.Entry {
		t.Fatalf("stale comment changed the movement: %+v", got)
	}

	cleared := performFlowRequest(router, http.MethodPatch, path, `{"originalText":"Added a note","text":""}`)
	var saved FlowEntry
	if err := json.Unmarshal(cleared.Body.Bytes(), &saved); err != nil ||
		cleared.Code != http.StatusOK || saved.Comment != "" || saved.Amount != 125 {
		t.Fatalf("clear comment = %d %s (%v)", cleared.Code, cleared.Body, err)
	}
}

func TestFlowAPIPeriodAcceptsAnEmptyBaselineAndCanClearTheMonth(t *testing.T) {
	router, _ := newFlowAPITestRouter(t)
	const month = "2026-07"

	empty := readFlowPeriodTest(t, router, month)
	added := saveFlowPeriodTest(t, router, empty, `[{"direction":"in","counterparty":"Employer","currency":"USD","amount":100,"taxRate":6}]`)
	if added.Code != http.StatusOK {
		t.Fatalf("save on empty baseline = %d: %s", added.Code, added.Body)
	}
	latest := readFlowPeriodTest(t, router, month)
	if len(latest) != 1 {
		t.Fatalf("new month = %+v, want one movement", latest)
	}
	removed := saveFlowPeriodTest(t, router, latest, `[]`)
	if removed.Code != http.StatusOK || strings.TrimSpace(removed.Body.String()) != "[]" {
		t.Fatalf("clear month = %d: %s", removed.Code, removed.Body)
	}
	if remaining := readFlowPeriodTest(t, router, month); len(remaining) != 0 {
		t.Fatalf("cleared month = %+v, want no movements", remaining)
	}
}

func readFlowPeriodTest(t *testing.T, router http.Handler, month string) []FlowEntry {
	t.Helper()
	response := performFlowRequest(router, http.MethodGet, "/api/flows", "")
	var entries []FlowEntry
	if err := json.Unmarshal(response.Body.Bytes(), &entries); err != nil || response.Code != http.StatusOK {
		t.Fatalf("load flows = %d: %s (%v)", response.Code, response.Body, err)
	}
	result := make([]FlowEntry, 0, len(entries))
	for _, entry := range entries {
		if entry.Month == month {
			result = append(result, entry)
		}
	}
	return result
}

func saveFlowPeriodTest(t *testing.T, router http.Handler, expected []FlowEntry, drafts string) *httptest.ResponseRecorder {
	t.Helper()
	body, err := json.Marshal(map[string]any{"expectedEntries": expected, "entries": json.RawMessage(drafts)})
	if err != nil {
		t.Fatal(err)
	}
	return performFlowRequest(router, http.MethodPut, "/api/flows/months/2026-07", string(body))
}

func insertFlowTestEntry(t *testing.T, db *sql.DB, month, direction, counterparty string, amount float64) int64 {
	t.Helper()
	result, err := db.Exec(`
		INSERT INTO flow_entries (month, direction, counterparty, currency, amount, category, comment)
		VALUES (?, ?, ?, 'USD', ?, '', '')
	`, month, direction, counterparty, amount)
	if err != nil {
		t.Fatal(err)
	}
	id, err := result.LastInsertId()
	if err != nil {
		t.Fatal(err)
	}
	return id
}

func TestFlowAPIRoundTripsMovementTags(t *testing.T) {
	router, _ := newFlowAPITestRouter(t)

	created := performFlowRequest(router, http.MethodPost, "/api/flows", `{
		"month":"2026-07", "direction":"in", "counterparty":"Acme", "tag":" stocks ", "toTag":"ignored",
		"currency":"USD", "amount":1200, "category":"Salary"
	}`)
	if created.Code != http.StatusCreated {
		t.Fatalf("create status = %d, want %d; body: %s", created.Code, http.StatusCreated, created.Body.String())
	}
	var entry FlowEntry
	if err := json.Unmarshal(created.Body.Bytes(), &entry); err != nil {
		t.Fatal(err)
	}
	if entry.Tag != "stocks" {
		t.Fatalf("created tag = %q, want trimmed stocks", entry.Tag)
	}
	if entry.ToTag != "" {
		t.Fatalf("external toTag = %q, want cleared", entry.ToTag)
	}

	transfer := performFlowRequest(router, http.MethodPost, "/api/flows", `{
		"month":"2026-07", "entryType":"transfer", "account":"Alfa", "toAccount":"Broker",
		"tag":"checking", "toTag":" stocks ", "currency":"RUB", "toCurrency":"USD",
		"amount":100000, "toAmount":1100
	}`)
	if transfer.Code != http.StatusCreated {
		t.Fatalf("create transfer status = %d, want %d; body: %s", transfer.Code, http.StatusCreated, transfer.Body.String())
	}

	listed := performFlowRequest(router, http.MethodGet, "/api/flows", "")
	var entries []FlowEntry
	if err := json.Unmarshal(listed.Body.Bytes(), &entries); err != nil {
		t.Fatal(err)
	}
	if len(entries) != 2 {
		t.Fatalf("listed entries = %d, want 2", len(entries))
	}
	byType := make(map[string]FlowEntry, 2)
	for _, listedEntry := range entries {
		byType[listedEntry.EntryType] = listedEntry
	}
	if byType["external"].Tag != "stocks" {
		t.Fatalf("listed external tag = %q, want stocks", byType["external"].Tag)
	}
	if byType["transfer"].Tag != "checking" || byType["transfer"].ToTag != "stocks" {
		t.Fatalf("listed transfer tags = %q -> %q, want checking -> stocks", byType["transfer"].Tag, byType["transfer"].ToTag)
	}
}
