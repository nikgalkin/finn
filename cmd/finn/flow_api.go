package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"maps"
	"math"
	"net/http"
	"regexp"
	"strconv"
	"strings"

	"github.com/gin-gonic/gin"
)

var flowMonthPattern = regexp.MustCompile(`^\d{4}-(0[1-9]|1[0-2])$`)

type FlowEntry struct {
	ID int64 `json:"id"`
	FlowEntryRequest
}

type FlowEntryRequest struct {
	Month        string  `json:"month"`
	EntryType    string  `json:"entryType"`
	Direction    string  `json:"direction"`
	Counterparty string  `json:"counterparty"`
	Account      string  `json:"account"`
	Tag          string  `json:"tag"`
	Currency     string  `json:"currency"`
	Amount       float64 `json:"amount"`
	TaxRate      float64 `json:"taxRate"`
	Category     string  `json:"category"`
	Comment      string  `json:"comment"`
	ToAccount    string  `json:"toAccount"`
	ToTag        string  `json:"toTag"`
	ToCurrency   string  `json:"toCurrency"`
	ToAmount     float64 `json:"toAmount"`
}

type FlowPeriodRequest struct {
	ExpectedEntries []FlowEntry `json:"expectedEntries" binding:"required"`
	Entries         []FlowEntry `json:"entries" binding:"required"`
}

type FlowImportRequest struct {
	Entries         []FlowEntryRequest `json:"entries"`
	AllowDuplicates bool               `json:"allowDuplicates"`
}

type FlowImportResult struct {
	Imported int `json:"imported"`
	Skipped  int `json:"skipped"`
}

const flowEntryColumns = "month, entry_type, direction, counterparty, account, tag, currency, amount, tax_rate, category, comment, to_account, to_tag, to_currency, to_amount"

func scanFlowEntry(row interface{ Scan(...any) error }) (FlowEntry, error) {
	var entry FlowEntry
	err := row.Scan(&entry.ID, &entry.Month, &entry.EntryType, &entry.Direction, &entry.Counterparty,
		&entry.Account, &entry.Tag, &entry.Currency, &entry.Amount, &entry.TaxRate, &entry.Category,
		&entry.Comment, &entry.ToAccount, &entry.ToTag, &entry.ToCurrency, &entry.ToAmount)
	return entry, err
}

type flowEntryReader interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}

func readFlowEntries(ctx context.Context, db flowEntryReader, clause string, args ...any) ([]FlowEntry, error) {
	rows, err := db.QueryContext(ctx, "SELECT id, "+flowEntryColumns+" FROM flow_entries "+clause, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	entries := make([]FlowEntry, 0)
	for rows.Next() {
		entry, err := scanFlowEntry(rows)
		if err != nil {
			return nil, err
		}
		entries = append(entries, entry)
	}
	return entries, rows.Err()
}

func readFlowEntriesInRange(db *sql.DB, fromMonth, toMonth string) ([]FlowEntry, error) {
	var conditions []string
	var args []any
	if fromMonth != "" {
		conditions = append(conditions, "month >= ?")
		args = append(args, fromMonth)
	}
	if toMonth != "" {
		conditions = append(conditions, "month <= ?")
		args = append(args, toMonth)
	}

	clause := "ORDER BY month, id"
	if len(conditions) > 0 {
		clause = "WHERE " + strings.Join(conditions, " AND ") + " " + clause
	}
	return readFlowEntries(context.Background(), db, clause, args...)
}

type flowEntryWriter interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
}

func (entry FlowEntryRequest) values() []any {
	return []any{entry.Month, entry.EntryType, entry.Direction, entry.Counterparty, entry.Account, entry.Tag,
		entry.Currency, entry.Amount, entry.TaxRate, entry.Category, entry.Comment, entry.ToAccount, entry.ToTag,
		entry.ToCurrency, entry.ToAmount}
}

func insertFlowEntry(ctx context.Context, db flowEntryWriter, entry FlowEntryRequest) (sql.Result, error) {
	return db.ExecContext(ctx, "INSERT INTO flow_entries ("+flowEntryColumns+") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", entry.values()...)
}

func updateFlowEntry(ctx context.Context, db flowEntryWriter, entry FlowEntry) (sql.Result, error) {
	return db.ExecContext(ctx, "UPDATE flow_entries SET ("+flowEntryColumns+") = (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) WHERE id = ?",
		append(entry.values(), entry.ID)...)
}

func (request FlowEntryRequest) cleaned() FlowEntryRequest {
	request.Month = strings.TrimSpace(request.Month)
	request.EntryType = strings.TrimSpace(strings.ToLower(request.EntryType))
	request.Direction = strings.TrimSpace(strings.ToLower(request.Direction))
	request.Counterparty = strings.TrimSpace(request.Counterparty)
	request.Account = strings.TrimSpace(request.Account)
	request.Tag = strings.TrimSpace(request.Tag)
	request.Currency = strings.TrimSpace(strings.ToUpper(request.Currency))
	request.Category = strings.TrimSpace(request.Category)
	request.Comment = strings.TrimSpace(request.Comment)
	request.ToAccount = strings.TrimSpace(request.ToAccount)
	request.ToTag = strings.TrimSpace(request.ToTag)
	request.ToCurrency = strings.TrimSpace(strings.ToUpper(request.ToCurrency))
	if request.EntryType == "" {
		request.EntryType = "external"
	}

	return request
}

func normalizeFlowEntryRequest(request FlowEntryRequest) (FlowEntryRequest, string) {
	return request.cleaned().validate()
}

func (request FlowEntryRequest) validate() (FlowEntryRequest, string) {
	if !flowMonthPattern.MatchString(request.Month) {
		return request, "month must use YYYY-MM format"
	}
	if request.EntryType != "external" && request.EntryType != "transfer" {
		return request, "entry type must be external or transfer"
	}
	if request.EntryType == "transfer" {
		if request.Account == "" || request.ToAccount == "" {
			return request, "source and destination accounts are required"
		}
		if request.Currency == "" || request.ToCurrency == "" {
			return request, "source and destination currencies are required"
		}
		if request.Amount <= 0 || math.IsNaN(request.Amount) || math.IsInf(request.Amount, 0) ||
			request.ToAmount <= 0 || math.IsNaN(request.ToAmount) || math.IsInf(request.ToAmount, 0) {
			return request, "sent and received amounts must be greater than zero"
		}
		if request.Account == request.ToAccount && request.Currency == request.ToCurrency {
			return request, "source and destination must differ"
		}
		request.Direction = "out"
		request.Counterparty = ""
		request.TaxRate = 0
		request.Category = ""
		return request, ""
	}
	if request.Direction != "in" && request.Direction != "out" {
		return request, "direction must be in or out"
	}
	if request.Counterparty == "" {
		return request, "counterparty is required"
	}
	if request.Currency == "" {
		return request, "currency is required"
	}
	if request.Amount <= 0 || math.IsNaN(request.Amount) || math.IsInf(request.Amount, 0) {
		return request, "amount must be greater than zero"
	}
	if request.TaxRate < 0 || request.TaxRate > 100 || math.IsNaN(request.TaxRate) || math.IsInf(request.TaxRate, 0) {
		return request, "tax rate must be between 0 and 100"
	}
	if request.Direction == "out" {
		request.TaxRate = 0
	}
	request.ToAccount = ""
	request.ToTag = ""
	request.ToCurrency = ""
	request.ToAmount = 0
	return request, ""
}

func normalizeFlowImport(entries []FlowEntryRequest) ([]FlowEntryRequest, error) {
	if len(entries) == 0 {
		return nil, errors.New("import must contain at least one entry")
	}
	if len(entries) > 5000 {
		return nil, errors.New("import cannot contain more than 5000 entries")
	}
	normalizedEntries := make([]FlowEntryRequest, 0, len(entries))
	for index, entry := range entries {
		normalized, validationError := normalizeFlowEntryRequest(entry)
		if validationError != "" {
			return nil, fmt.Errorf("row %d: %s", index+2, validationError)
		}
		normalizedEntries = append(normalizedEntries, normalized)
	}
	return normalizedEntries, nil
}

// Matches refer to an existing journal ID or to an earlier row in the same batch.
type flowMatch struct {
	EntryID       int64  `json:"entryId,omitempty"`
	PreviousRow   int    `json:"previousRow,omitempty"`
	DifferentTags bool   `json:"differentTags,omitempty"`
	Tag           string `json:"tag,omitempty"`
	ToTag         string `json:"toTag,omitempty"`
}

func (m flowMatch) duplicate() bool {
	return !m.DifferentTags && (m.EntryID != 0 || m.PreviousRow != 0)
}

type flowMatchOptions struct {
	includeHints bool
	foldNames    bool
}

// Aliases ignore capitalization. Compare their targets the same way without
// changing the values stored in the journal or shown in tag hints.
func (opts flowMatchOptions) key(entry FlowEntryRequest) FlowEntryRequest {
	if opts.foldNames {
		entry.Account = aliasKey(entry.Account)
		entry.ToAccount = aliasKey(entry.ToAccount)
		entry.Counterparty = aliasKey(entry.Counterparty)
		entry.Category = aliasKey(entry.Category)
	}
	return entry
}

func findFlowMatches(ctx context.Context, db flowEntryReader, entries []FlowEntryRequest, opts flowMatchOptions) ([]flowMatch, error) {
	months := make(map[string]bool)
	var args []any
	var placeholders []string
	for _, entry := range entries {
		if !months[entry.Month] {
			args = append(args, entry.Month)
			placeholders = append(placeholders, "?")
			months[entry.Month] = true
		}
	}
	where := "WHERE month IN (" + strings.Join(placeholders, ",") + ")"
	// A match always has the exact sent amount. For small batches avoid
	// reading and indexing entire months of unrelated journal rows.
	if len(entries) > 0 && len(entries) <= 50 {
		where += " AND amount IN (?" + strings.Repeat(",?", len(entries)-1) + ")"
		for _, entry := range entries {
			args = append(args, entry.Amount)
		}
	}
	existing, err := readFlowEntries(ctx, db, where+" ORDER BY id", args...)
	if err != nil {
		return nil, err
	}

	exact := make(map[FlowEntryRequest]flowMatch)
	byMovement := make(map[FlowEntryRequest]flowMatch)
	remember := func(entry FlowEntryRequest, match flowMatch) {
		exact[entry] = match
		if opts.includeHints {
			match.Tag, match.ToTag = entry.Tag, entry.ToTag
			match.DifferentTags = true
			entry.Tag, entry.ToTag = "", ""
			byMovement[entry] = match
		}
	}
	for _, row := range existing {
		if entry, issue := normalizeFlowEntryRequest(row.FlowEntryRequest); issue == "" {
			remember(opts.key(entry), flowMatch{EntryID: row.ID})
		}
	}
	matches := make([]flowMatch, len(entries))
	for i, entry := range entries {
		entry = opts.key(entry)
		match := exact[entry]
		// Older MCP versions multiplied floats directly. Check the adjacent
		// floats for the received amount without rounding crypto to cents.
		if opts.includeHints && !match.duplicate() && entry.EntryType == "transfer" {
			key := entry
			for _, toward := range []float64{0, math.Inf(1)} {
				key.ToAmount = math.Nextafter(entry.ToAmount, toward)
				if match = exact[key]; match.duplicate() {
					break
				}
			}
		}
		if !match.duplicate() {
			key := entry
			key.Tag, key.ToTag = "", ""
			match = byMovement[key]
			remember(entry, flowMatch{PreviousRow: i + 1})
		}
		matches[i] = match
	}
	return matches, nil
}

func importFlowEntries(ctx context.Context, db *sql.DB, entries []FlowEntryRequest, allowDuplicates bool) (FlowImportResult, error) {
	var result FlowImportResult
	tx, err := db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelSerializable})
	if err != nil {
		return result, err
	}
	defer tx.Rollback()
	var matches []flowMatch
	if !allowDuplicates {
		matches, err = findFlowMatches(ctx, tx, entries, flowMatchOptions{})
		if err != nil {
			return result, err
		}
	}
	for i, entry := range entries {
		if !allowDuplicates && matches[i].duplicate() {
			result.Skipped++
			continue
		}
		if _, err := insertFlowEntry(ctx, tx, entry); err != nil {
			return FlowImportResult{}, err
		}
		result.Imported++
	}
	return result, tx.Commit()
}

func flowEntryID(c *gin.Context) (int64, bool) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil || id <= 0 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid flow entry id"})
		return 0, false
	}
	return id, true
}

func setupFlowAPI(api *gin.RouterGroup, db *sql.DB) {
	api.GET("/flows", func(c *gin.Context) {
		entries, err := readFlowEntries(c.Request.Context(), db, "ORDER BY month DESC, id DESC")
		if err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		c.JSON(http.StatusOK, entries)
	})

	api.POST("/flows", func(c *gin.Context) {
		var request FlowEntryRequest
		if err := c.ShouldBindJSON(&request); err != nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": "invalid flow entry"})
			return
		}
		request, validationError := normalizeFlowEntryRequest(request)
		if validationError != "" {
			c.JSON(http.StatusBadRequest, gin.H{"error": validationError})
			return
		}

		result, err := insertFlowEntry(c.Request.Context(), db, request)
		if err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		id, err := result.LastInsertId()
		if err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		c.JSON(http.StatusCreated, FlowEntry{ID: id, FlowEntryRequest: request})
	})

	api.POST("/flows/import", func(c *gin.Context) {
		var importRequest FlowImportRequest
		if err := c.ShouldBindJSON(&importRequest); err != nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": "invalid Cash Flow import"})
			return
		}
		entries, err := normalizeFlowImport(importRequest.Entries)
		if err != nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
			return
		}
		result, err := importFlowEntries(c.Request.Context(), db, entries, importRequest.AllowDuplicates)
		if err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		c.JSON(http.StatusOK, result)
	})

	api.PUT("/flows/:id", func(c *gin.Context) {
		id, ok := flowEntryID(c)
		if !ok {
			return
		}
		var request FlowEntryRequest
		if err := c.ShouldBindJSON(&request); err != nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": "invalid flow entry"})
			return
		}
		request, validationError := normalizeFlowEntryRequest(request)
		if validationError != "" {
			c.JSON(http.StatusBadRequest, gin.H{"error": validationError})
			return
		}

		entry := FlowEntry{ID: id, FlowEntryRequest: request}
		result, err := updateFlowEntry(c.Request.Context(), db, entry)
		if err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		updated, err := result.RowsAffected()
		if err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		if updated == 0 {
			c.JSON(http.StatusNotFound, gin.H{"error": "flow entry not found"})
			return
		}
		c.JSON(http.StatusOK, entry)
	})

	api.PATCH("/flows/:id/comment", func(c *gin.Context) {
		id, ok := flowEntryID(c)
		if !ok {
			return
		}
		var request struct {
			OriginalText *string `json:"originalText" binding:"required"`
			Text         *string `json:"text" binding:"required"`
		}
		if err := c.ShouldBindJSON(&request); err != nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid movement comment."})
			return
		}

		ctx := c.Request.Context()
		text := strings.TrimSpace(*request.Text)
		entry, err := scanFlowEntry(db.QueryRowContext(ctx, `UPDATE flow_entries SET comment = ?
			WHERE id = ? AND (comment = ? OR comment = ?) RETURNING id, `+flowEntryColumns,
			text, id, *request.OriginalText, text))
		if err == sql.ErrNoRows {
			latest, readErr := scanFlowEntry(db.QueryRowContext(ctx, "SELECT id, "+flowEntryColumns+" FROM flow_entries WHERE id = ?", id))
			switch readErr {
			case sql.ErrNoRows:
				c.JSON(http.StatusNotFound, gin.H{"error": "This movement no longer exists. Your comment is still open."})
			case nil:
				c.JSON(http.StatusConflict, gin.H{"error": "The saved comment changed. Your text is still open.", "entry": latest})
			default:
				c.JSON(http.StatusInternalServerError, gin.H{"error": readErr.Error()})
			}
			return
		}
		if err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		c.JSON(http.StatusOK, entry)
	})

	api.PUT("/flows/months/:month", func(c *gin.Context) {
		month := strings.TrimSpace(c.Param("month"))
		if !flowMonthPattern.MatchString(month) {
			c.JSON(http.StatusBadRequest, gin.H{"error": "month must use YYYY-MM format"})
			return
		}

		var periodRequest FlowPeriodRequest
		if err := c.ShouldBindJSON(&periodRequest); err != nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": "invalid Cash Flow period"})
			return
		}
		if len(periodRequest.Entries) > 500 {
			c.JSON(http.StatusBadRequest, gin.H{"error": "a Cash Flow period cannot contain more than 500 entries"})
			return
		}

		seenIDs := make(map[int64]struct{}, len(periodRequest.Entries))
		for index := range periodRequest.Entries {
			entry := &periodRequest.Entries[index]
			if entry.ID < 0 {
				c.JSON(http.StatusBadRequest, gin.H{"error": "entry id must be positive"})
				return
			}
			if entry.ID > 0 {
				if _, exists := seenIDs[entry.ID]; exists {
					c.JSON(http.StatusBadRequest, gin.H{"error": "duplicate entry id"})
					return
				}
				seenIDs[entry.ID] = struct{}{}
			}

			entry.Month = month
			normalized, validationError := normalizeFlowEntryRequest(entry.FlowEntryRequest)
			if validationError != "" {
				c.JSON(http.StatusBadRequest, gin.H{"error": "entry " + strconv.Itoa(index+1) + ": " + validationError})
				return
			}
			entry.FlowEntryRequest = normalized
		}

		ctx := c.Request.Context()
		// Take the SQLite write lock before reading the month, including when other
		// connections such as the SQL console are writing the same database.
		tx, err := db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelSerializable})
		if err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		defer tx.Rollback()

		existing, err := readFlowEntries(ctx, tx, "WHERE month = ?", month)
		if err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		existingByID := make(map[int64]FlowEntry, len(existing))
		for _, entry := range existing {
			existingByID[entry.ID] = entry
		}
		expectedByID := make(map[int64]FlowEntry, len(periodRequest.ExpectedEntries))
		for _, entry := range periodRequest.ExpectedEntries {
			expectedByID[entry.ID] = entry
		}
		if len(expectedByID) != len(periodRequest.ExpectedEntries) || !maps.Equal(existingByID, expectedByID) {
			c.JSON(http.StatusConflict, gin.H{"error": "This Cash Flow month changed while you were editing. Your changes are still open.", "code": "flow_period_changed"})
			return
		}

		for index := range periodRequest.Entries {
			entry := &periodRequest.Entries[index]
			if entry.ID > 0 {
				if _, exists := existingByID[entry.ID]; !exists {
					c.JSON(http.StatusBadRequest, gin.H{"error": "entry does not belong to this month"})
					return
				}
				if _, err := updateFlowEntry(ctx, tx, *entry); err != nil {
					c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
					return
				}
				delete(existingByID, entry.ID)
			} else {
				result, err := insertFlowEntry(ctx, tx, entry.FlowEntryRequest)
				if err != nil {
					c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
					return
				}
				entry.ID, err = result.LastInsertId()
				if err != nil {
					c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
					return
				}
			}
		}

		for id := range existingByID {
			if _, err := tx.ExecContext(ctx, "DELETE FROM flow_entries WHERE id = ? AND month = ?", id, month); err != nil {
				c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
				return
			}
		}
		if err := tx.Commit(); err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		c.JSON(http.StatusOK, periodRequest.Entries)
	})

	api.DELETE("/flows/:id", func(c *gin.Context) {
		id, ok := flowEntryID(c)
		if !ok {
			return
		}
		result, err := db.Exec("DELETE FROM flow_entries WHERE id = ?", id)
		if err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		deleted, err := result.RowsAffected()
		if err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		if deleted == 0 {
			c.JSON(http.StatusNotFound, gin.H{"error": "flow entry not found"})
			return
		}
		c.JSON(http.StatusOK, gin.H{"status": "ok"})
	})
}
