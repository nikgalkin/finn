package main

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"maps"
	"math/big"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

type mcpFlowInputRow struct {
	mcpFlowFields
	// Only input distinguishes a missing rate from an explicit zero.
	TaxRate        *float64 `json:"taxRate,omitempty" jsonschema:"Income tax percentage. Omit for the source default or specify 0 for tax-free income."`
	ExchangeRate   *float64 `json:"exchangeRate,omitempty" jsonschema:"Units received per unit sent. Use in place of toAmount for a currency conversion."`
	AllowDuplicate bool     `json:"allowDuplicate,omitempty" jsonschema:"Set only if the user confirmed this row is a separate identical movement."`
}

type mcpPrepareInput struct {
	Entries []mcpFlowInputRow `json:"entries"`
}

type mcpFlowIssue struct {
	Row     int             `json:"row"`
	Message string          `json:"message"`
	Entry   mcpFlowInputRow `json:"entry"`
}

type mcpPreviewRow struct {
	mcpFlowFields
	IncomeTax *float64   `json:"incomeTax,omitempty"`
	Action    string     `json:"action" jsonschema:"add or skip"`
	Match     *flowMatch `json:"match,omitempty" jsonschema:"Matching journal entry ID or earlier row number (1-based). Check different tags or intentional repeats before approval."`
}

type mcpFlowPreview struct {
	Status   string          `json:"status" jsonschema:"needs_clarification, duplicate, or preview."`
	Message  string          `json:"message"`
	DraftID  string          `json:"draftId,omitempty"`
	Ready    bool            `json:"ready"`
	Issues   []mcpFlowIssue  `json:"issues,omitempty"`
	Entries  []mcpPreviewRow `json:"entries,omitempty"`
	WouldAdd int             `json:"wouldAdd"`
	Skipped  int             `json:"skipped"`
}

type cashFlowDraft struct {
	id                       string
	expires                  time.Time
	entries                  []FlowEntryRequest
	matches                  []flowMatch
	toInsert                 []FlowEntryRequest
	accounts, counterparties map[string]string
}

// Multiply the decimal amounts from the request before converting to SQLite REAL.
// Rounding to a fixed number of decimal places would lose small crypto amounts.
func exchangeAmount(amount, rate float64) float64 {
	decimal := func(v float64) *big.Rat {
		n, _ := new(big.Rat).SetString(strconv.FormatFloat(v, 'f', -1, 64))
		return n
	}
	received, _ := new(big.Rat).Mul(decimal(amount), decimal(rate)).Float64()
	return received
}

func (row mcpFlowInputRow) normalize(taxRates map[string]float64) (FlowEntryRequest, string) {
	entry := FlowEntryRequest(row.mcpFlowFields).cleaned()
	if row.TaxRate != nil {
		entry.TaxRate = *row.TaxRate
	} else if entry.Direction == "in" {
		entry.TaxRate = taxRates[entry.Counterparty]
	}
	if entry.EntryType == "transfer" || entry.EntryType == "exchange" {
		if (entry.Direction != "" && entry.Direction != "out") || entry.Counterparty != "" || entry.Category != "" || entry.TaxRate != 0 {
			return entry, "transfers and exchanges cannot include income or expense fields"
		}
		if (entry.EntryType == "exchange" || row.ExchangeRate != nil) && entry.Currency == entry.ToCurrency {
			return entry, "currency conversions require two different currencies"
		}
		entry.EntryType = "transfer"
		if row.ExchangeRate != nil {
			if *row.ExchangeRate <= 0 || row.ToAmount != 0 {
				return entry, "supply either a positive exchangeRate or the received toAmount"
			}
			entry.ToAmount = exchangeAmount(row.Amount, *row.ExchangeRate)
		}
	} else if entry.ToAccount != "" || entry.ToCurrency != "" || entry.ToTag != "" || entry.ToAmount != 0 || row.ExchangeRate != nil {
		return entry, "receiving fields require an explicit transfer or exchange without income or expense fields"
	} else if entry.Direction == "out" && entry.TaxRate != 0 {
		return entry, "taxRate applies only to income"
	}
	return entry.validate()
}

func (f *finnMCP) prepareCashFlow(ctx context.Context, request *mcp.CallToolRequest, input mcpPrepareInput) (*mcp.CallToolResult, mcpFlowPreview, error) {
	var preview mcpFlowPreview
	f.mu.Lock()
	defer f.mu.Unlock()
	now := time.Now()
	maps.DeleteFunc(f.drafts, func(owner *mcp.ServerSession, d cashFlowDraft) bool {
		return owner == request.Session || !now.Before(d.expires)
	})
	if len(input.Entries) == 0 || len(input.Entries) > 50 {
		return nil, preview, errors.New("provide 1 to 50 complete Cash Flow entries")
	}
	var settings mcpSettings
	if f.aliases != nil || slices.ContainsFunc(input.Entries, func(r mcpFlowInputRow) bool {
		return r.TaxRate == nil && strings.EqualFold(strings.TrimSpace(r.Direction), "in")
	}) {
		if err := readMasterData(ctx, f.db, &settings); err != nil {
			return nil, preview, err
		}
	}
	var names flowNames
	var accounts, counterparties map[string]string
	if f.aliases != nil {
		var err error
		names, err = settings.flowNames(f.aliases)
		if err != nil {
			return nil, preview, err
		}
		accounts = make(map[string]string)
		counterparties = make(map[string]string)
	}
	entries := make([]FlowEntryRequest, len(input.Entries))
	for i, row := range input.Entries {
		inputRow := row
		if f.aliases != nil {
			// Issues must never echo private text or unrecognized names.
			inputRow.Comment = ""
			account, sourceOK := names.accounts.resolve(row.Account)
			toAccount, destinationOK := names.accounts.resolve(row.ToAccount)
			counterparty, partyOK := names.counterparties.resolve(row.Counterparty)
			if !sourceOK || !destinationOK || !partyOK {
				inputRow.Account, inputRow.ToAccount, inputRow.Counterparty = "", "", ""
				message := "Unknown account alias. Use list_accounts and submit the batch again."
				if !partyOK {
					message = "Unknown counterparty alias. Use list_counterparties and submit the batch again."
				}
				preview.Issues = append(preview.Issues, mcpFlowIssue{
					Row: i + 1, Message: message, Entry: inputRow,
				})
				continue
			}
			if account != "" {
				accounts[row.Account] = account
			}
			if toAccount != "" {
				accounts[row.ToAccount] = toAccount
			}
			if counterparty != "" {
				counterparties[row.Counterparty] = counterparty
			}
			row.Account, row.ToAccount, row.Counterparty = account, toAccount, counterparty
		}
		entry, issue := row.normalize(settings.CashFlow.TaxRates)
		if issue != "" {
			preview.Issues = append(preview.Issues, mcpFlowIssue{Row: i + 1, Message: issue, Entry: inputRow})
		}
		entries[i] = entry
	}
	if len(preview.Issues) != 0 {
		preview.Status = "needs_clarification"
		preview.Message = "Nothing saved. Resolve the issues and send the full batch again."
		return nil, preview, nil
	}

	matches, err := findFlowMatches(ctx, f.db, entries, true)
	if err != nil {
		return nil, preview, err
	}
	var toInsert []FlowEntryRequest
	for i, entry := range entries {
		row := mcpPreviewRow{mcpFlowFields: names.fields(entry), Action: "add"}
		if entry.Direction == "in" {
			tax := entry.Amount * (entry.TaxRate / 100)
			row.IncomeTax = &tax
		}
		if matches[i] != (flowMatch{}) {
			row.Match = &matches[i]
		}
		if !matches[i].duplicate() || input.Entries[i].AllowDuplicate {
			toInsert = append(toInsert, entry)
		} else {
			row.Action = "skip"
			preview.Skipped++
		}
		preview.Entries = append(preview.Entries, row)
	}
	preview.WouldAdd = len(toInsert)
	if preview.WouldAdd == 0 {
		preview.Status = "duplicate"
		preview.Message = "Nothing saved. All entries are repeats."
		return nil, preview, nil
	}
	preview.Ready = true
	preview.Status = "preview"
	preview.Message = "Show the entries and their actions to the user for approval before saving."
	preview.DraftID = rand.Text()
	f.drafts[request.Session] = cashFlowDraft{
		id: preview.DraftID, expires: now.Add(time.Hour), entries: entries, matches: matches, toInsert: toInsert,
		accounts: accounts, counterparties: counterparties,
	}
	return nil, preview, nil
}

func (f *finnMCP) saveCashFlowDraft(ctx context.Context, owner *mcp.ServerSession, id string) (mcpCashFlowAddResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	draft := f.drafts[owner]
	if draft.id != id || !time.Now().Before(draft.expires) {
		// A retry can arrive after the original server has disconnected.
		var raw string
		readErr := f.db.QueryRowContext(ctx, `SELECT result FROM mcp_cash_flow_receipts WHERE draft_id = ?`, id).Scan(&raw)
		if readErr == nil {
			var saved mcpCashFlowAddResult
			if err := json.Unmarshal([]byte(raw), &saved); err != nil {
				return mcpCashFlowAddResult{}, err
			}
			if saved.Status == "saved_to_journal" {
				saved.Added = len(saved.EntryIDs)
				return saved, nil
			}
		} else if !errors.Is(readErr, sql.ErrNoRows) {
			return mcpCashFlowAddResult{}, readErr
		}
		return mcpCashFlowAddResult{Status: "not_applied", Message: "Nothing written. Preview expired or unavailable. Prepare the full batch again."}, nil
	}
	tx, err := f.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelSerializable})
	if err != nil {
		return mcpCashFlowAddResult{}, err
	}
	defer tx.Rollback()
	if len(draft.accounts) > 0 || len(draft.counterparties) > 0 {
		names, err := f.loadFlowNames(ctx, tx)
		if err != nil {
			return mcpCashFlowAddResult{}, err
		}
		if !names.accounts.matches(draft.accounts) || !names.counterparties.matches(draft.counterparties) {
			delete(f.drafts, owner)
			return mcpCashFlowAddResult{Status: "not_applied", Message: "Cash Flow aliases changed. Prepare and confirm a new preview."}, nil
		}
	}
	matches, err := findFlowMatches(ctx, tx, draft.entries, true)
	if err != nil {
		return mcpCashFlowAddResult{}, err
	}
	if !slices.Equal(matches, draft.matches) {
		delete(f.drafts, owner)
		return mcpCashFlowAddResult{Status: "not_applied", Message: "Nothing saved. The matching journal entries changed. Prepare and confirm a new preview."}, nil
	}
	result := mcpCashFlowAddResult{
		Status: "saved_to_journal", Added: len(draft.toInsert), Skipped: len(draft.entries) - len(draft.toInsert),
	}
	for _, entry := range draft.toInsert {
		inserted, err := insertFlowEntry(ctx, tx, entry)
		if err != nil {
			return mcpCashFlowAddResult{}, err
		}
		entryID, err := inserted.LastInsertId()
		if err != nil {
			return mcpCashFlowAddResult{}, err
		}
		result.EntryIDs = append(result.EntryIDs, entryID)
		if entry.EntryType == "transfer" {
			result.TransferIDs = append(result.TransferIDs, entryID)
		}
	}
	raw, err := json.Marshal(result)
	if err != nil {
		return mcpCashFlowAddResult{}, err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO mcp_cash_flow_receipts (draft_id, result) VALUES (?, ?)`, id, string(raw)); err != nil {
		return mcpCashFlowAddResult{}, err
	}
	if err := tx.Commit(); err != nil {
		return mcpCashFlowAddResult{}, err
	}
	delete(f.drafts, owner)
	return result, nil
}
