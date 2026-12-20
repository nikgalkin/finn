package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

type mcpCashFlowInput struct {
	mcpCashFlowPeriod
	IncludeEntries *bool  `json:"includeEntries,omitempty" jsonschema:"Set false for totals only. With anonymization, totals are the default and true requires a single month."`
	Kind           string `json:"kind,omitempty" jsonschema:"Filter to income, expense, or transfer. Expenses exclude transfers. Omit for all kinds."`
	Currency       string `json:"currency,omitempty" jsonschema:"Filter by journal currency such as RUB, USD or EUR. For a transfer this is the sent currency."`
	Sort           string `json:"sort,omitempty" jsonschema:"Use amount_desc to sort largest first within each currency. Omit for entry ID order."`
	Limit          int    `json:"limit,omitempty" jsonschema:"Page size for entries (1–25, default 25). Does not affect totals or enable details."`
	AfterID        int64  `json:"afterId,omitempty" jsonschema:"Copy nextAfterId and repeat the same explicit period, filters and sort for the next page."`
}

type mcpCashFlowPeriod struct {
	Month     string `json:"month,omitempty" jsonschema:"One month (YYYY-MM). Omit period fields for the latest month with entries."`
	FromMonth string `json:"fromMonth,omitempty" jsonschema:"First month inclusive (YYYY-MM). Supply with toMonth for a range."`
	ToMonth   string `json:"toMonth,omitempty" jsonschema:"Last month inclusive (YYYY-MM). Supply with fromMonth for a range."`
	AllMonths bool   `json:"allMonths,omitempty" jsonschema:"Select the full journal. With anonymization only totals are available."`
}

type mcpFlowFields struct {
	Month        string  `json:"month" jsonschema:"Entry month in YYYY-MM format."`
	EntryType    string  `json:"entryType,omitempty" jsonschema:"Use external (default), transfer or exchange. Exchanges are stored as transfers."`
	Direction    string  `json:"direction,omitempty" jsonschema:"Use in for income and out for expenses."`
	Counterparty string  `json:"counterparty,omitempty" jsonschema:"Source or recipient for external entries. With anonymization use only a counterparty alias."`
	Account      string  `json:"account,omitempty" jsonschema:"Finn account name or alias. Required for transfers."`
	Tag          string  `json:"tag,omitempty"`
	Currency     string  `json:"currency" jsonschema:"Currency code, such as USD, EUR or RUB."`
	Amount       float64 `json:"amount" jsonschema:"Positive amount sent or received. Use gross income before tax."`
	TaxRate      float64 `json:"taxRate" jsonschema:"Tax percentage on income, from 0 to 100."`
	Category     string  `json:"category,omitempty" jsonschema:"Cash Flow category. With anonymization use a category alias from list_categories or the journal."`
	Comment      string  `json:"comment,omitempty" jsonschema:"With anonymization a supplied comment is saved but hidden from all responses."`
	ToAccount    string  `json:"toAccount,omitempty" jsonschema:"Receiving account for an internal transfer."`
	ToTag        string  `json:"toTag,omitempty"`
	ToCurrency   string  `json:"toCurrency,omitempty" jsonschema:"Currency received for an internal transfer."`
	ToAmount     float64 `json:"toAmount,omitempty" jsonschema:"Positive amount received for an internal transfer."`
}

type mcpFlowRow struct {
	ID int64 `json:"id"`
	mcpFlowFields
}

type mcpCashFlowTotals struct {
	Income   float64 `json:"income"`
	Tax      float64 `json:"incomeTax"`
	Spending float64 `json:"spending"`
}

type mcpCashFlow struct {
	mcpCashFlowPeriod
	EarliestMonth string                       `json:"earliestMonth,omitempty" jsonschema:"First month with any entries in the full Cash Flow journal."`
	LatestMonth   string                       `json:"latestMonth,omitempty" jsonschema:"Last month with any entries in the full Cash Flow journal."`
	Count         int                          `json:"count"`
	TransferCount int                          `json:"transferCount"`
	ByCurrency    map[string]mcpCashFlowTotals `json:"byCurrency"`
	Entries       []mcpFlowRow                 `json:"entries,omitempty"`
	NextAfterID   int64                        `json:"nextAfterId,omitempty"`
}

func (f *finnMCP) getCashFlow(ctx context.Context, req *mcp.CallToolRequest, input mcpCashFlowInput) (*mcp.CallToolResult, mcpCashFlow, error) {
	const maxPageSize = 25
	period := input.mcpCashFlowPeriod
	hasRange := period.FromMonth != "" || period.ToMonth != ""
	hasMonth := period.Month != ""
	if (hasRange && hasMonth) || (period.AllMonths && (hasRange || hasMonth)) {
		return nil, mcpCashFlow{}, mcpPublicError("choose one period: month, fromMonth and toMonth, or allMonths")
	}
	if hasMonth && !flowMonthPattern.MatchString(period.Month) {
		return nil, mcpCashFlow{}, mcpPublicError("month must use YYYY-MM format")
	}
	if hasRange && (!flowMonthPattern.MatchString(period.FromMonth) || !flowMonthPattern.MatchString(period.ToMonth) || period.FromMonth > period.ToMonth) {
		return nil, mcpCashFlow{}, mcpPublicError("supply fromMonth and toMonth in YYYY-MM format with fromMonth no later than toMonth")
	}
	includeEntries := !f.anonymize
	if input.IncludeEntries != nil {
		includeEntries = *input.IncludeEntries
	}
	if f.anonymize && includeEntries && (period.AllMonths || period.FromMonth != period.ToMonth) {
		return nil, mcpCashFlow{}, mcpPublicError("anonymized entries are available for one month only. Set includeEntries to false for totals across months")
	}
	if !includeEntries && input.AfterID != 0 {
		return nil, mcpCashFlow{}, mcpPublicError("afterId requires includeEntries=true")
	}
	if input.AfterID < 0 || (input.AfterID != 0 && !hasMonth && !hasRange && !period.AllMonths) {
		return nil, mcpCashFlow{}, mcpPublicError("provide an explicit period and a positive afterId when requesting another page")
	}
	if input.Limit < 0 || input.Limit > maxPageSize {
		return nil, mcpCashFlow{}, mcpPublicError(fmt.Sprintf("limit must be between 1 and %d", maxPageSize))
	}
	if input.Sort != "" && input.Sort != "amount_desc" {
		return nil, mcpCashFlow{}, mcpPublicError("sort must be amount_desc or omitted")
	}
	tx, err := f.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, mcpCashFlow{}, err
	}
	defer tx.Rollback()
	var earliestMonth, latestMonth string
	if err := tx.QueryRowContext(ctx, `SELECT
		coalesce((SELECT min(month) FROM flow_entries), ''),
		coalesce((SELECT max(month) FROM flow_entries), '')`).Scan(&earliestMonth, &latestMonth); err != nil {
		return nil, mcpCashFlow{}, err
	}
	if f.anonymize && (earliestMonth != "" && !flowMonthPattern.MatchString(earliestMonth) || latestMonth != "" && !flowMonthPattern.MatchString(latestMonth)) {
		return nil, mcpCashFlow{}, invalidMCPMonth
	}
	var conditions []string
	var args []any
	switch {
	case hasRange:
		conditions = append(conditions, "month BETWEEN ? AND ?")
		args = append(args, period.FromMonth, period.ToMonth)
	case !period.AllMonths:
		if !hasMonth {
			period.Month = latestMonth
		}
		conditions = append(conditions, "month = ?")
		args = append(args, period.Month)
	}
	switch input.Kind {
	case "":
	case "income":
		conditions = append(conditions, "entry_type = 'external' AND direction = 'in'")
	case "expense":
		conditions = append(conditions, "entry_type = 'external' AND direction = 'out'")
	case "transfer":
		conditions = append(conditions, "entry_type = 'transfer'")
	default:
		return nil, mcpCashFlow{}, mcpPublicError("kind must be income, expense, transfer, or omitted")
	}
	if currency := strings.ToUpper(strings.TrimSpace(input.Currency)); currency != "" {
		conditions = append(conditions, "currency = ?")
		args = append(args, currency)
	}
	where := func(terms []string) string {
		if len(terms) == 0 {
			return ""
		}
		return " WHERE " + strings.Join(terms, " AND ")
	}
	output := mcpCashFlow{mcpCashFlowPeriod: period, EarliestMonth: earliestMonth, LatestMonth: latestMonth, ByCurrency: map[string]mcpCashFlowTotals{}}
	summary, err := tx.QueryContext(ctx, `SELECT currency,count(*),sum(entry_type='transfer'),
        total(CASE WHEN entry_type='external' AND direction='in' THEN amount END),
        total(CASE WHEN entry_type='external' AND direction='in' THEN amount*(tax_rate/100.0) END),
        total(CASE WHEN entry_type='external' AND direction='out' THEN amount END)
        FROM flow_entries`+where(conditions)+" GROUP BY currency", args...)
	if err != nil {
		return nil, mcpCashFlow{}, err
	}
	defer summary.Close()
	for summary.Next() {
		var currency string
		var count, transfers int
		var totals mcpCashFlowTotals
		if err := summary.Scan(&currency, &count, &transfers, &totals.Income, &totals.Tax, &totals.Spending); err != nil {
			return nil, mcpCashFlow{}, err
		}
		output.Count += count
		output.TransferCount += transfers
		if count > transfers {
			if f.anonymize && !mcpCurrencyCode.MatchString(currency) {
				return nil, mcpCashFlow{}, invalidMCPCurrency
			}
			output.ByCurrency[currency] = totals
		}
	}
	if err := summary.Err(); err != nil {
		return nil, mcpCashFlow{}, err
	}
	if !includeEntries {
		return nil, output, nil
	}
	orderBy := "id"
	if input.Sort == "amount_desc" {
		orderBy = "currency, amount DESC, id"
	}
	if input.AfterID != 0 {
		if input.Sort == "amount_desc" {
			var currency string
			var amount float64
			err := tx.QueryRowContext(ctx, "SELECT currency, amount FROM flow_entries"+where(append(conditions, "id=?")), append(args, input.AfterID)...).Scan(&currency, &amount)
			if errors.Is(err, sql.ErrNoRows) {
				return nil, mcpCashFlow{}, mcpPublicError("afterId no longer matches this sorted result; restart without afterId")
			}
			if err != nil {
				return nil, mcpCashFlow{}, err
			}
			conditions = append(conditions, "(currency > ? OR (currency = ? AND (amount < ? OR (amount = ? AND id > ?))))")
			args = append(args, currency, currency, amount, amount, input.AfterID)
		} else {
			conditions = append(conditions, "id > ?")
			args = append(args, input.AfterID)
		}
	}
	limit := input.Limit
	if limit == 0 {
		limit = maxPageSize
	}
	entries, err := readFlowEntries(ctx, tx, where(conditions)+" ORDER BY "+orderBy+" LIMIT ?", append(args, limit+1)...)
	if err != nil {
		return nil, mcpCashFlow{}, err
	}
	if len(entries) > limit {
		entries = entries[:limit]
		output.NextAfterID = entries[limit-1].ID
	}
	names, err := f.session(req.Session).aliases.loadFlowNames(ctx, tx)
	if err != nil {
		return nil, mcpCashFlow{}, err
	}
	for _, entry := range entries {
		if f.anonymize && !entry.validMCPCurrencies() {
			return nil, mcpCashFlow{}, invalidMCPCurrency
		}
		output.Entries = append(output.Entries, mcpFlowRow{entry.ID, names.fields(entry.FlowEntryRequest)})
	}
	return nil, output, nil
}

func (entry FlowEntryRequest) validMCPCurrencies() bool {
	return mcpCurrencyCode.MatchString(entry.Currency) && (entry.ToCurrency == "" || mcpCurrencyCode.MatchString(entry.ToCurrency))
}

type mcpCashFlowAddInput struct {
	DraftID string `json:"draftId" jsonschema:"The ready draft ID returned by prepare_cash_flow. Show the preview and get the user's confirmation before saving."`
}

type mcpCashFlowAddResult struct {
	Status      string  `json:"status" jsonschema:"saved_to_journal, not_applied, or unknown."`
	Message     string  `json:"message,omitempty"`
	DraftID     string  `json:"draftId,omitempty"`
	Added       int     `json:"added"`
	Skipped     int     `json:"skipped"`
	EntryIDs    []int64 `json:"entryIds,omitempty" jsonschema:"IDs of the new journal entries."`
	TransferIDs []int64 `json:"transferIds,omitempty"`
}

func (f *finnMCP) addCashFlow(ctx context.Context, request *mcp.CallToolRequest, input mcpCashFlowAddInput) (*mcp.CallToolResult, mcpCashFlowAddResult, error) {
	if input.DraftID == "" {
		return &mcp.CallToolResult{IsError: true}, mcpCashFlowAddResult{
			Status: "not_applied", Message: "Nothing saved. Run prepare_cash_flow and confirm the preview before saving with its draftId.",
		}, nil
	}
	result, err := f.saveCashFlowDraft(ctx, f.session(request.Session), input.DraftID)
	if !f.anonymize || result.Status == "saved_to_journal" {
		result.DraftID = input.DraftID
	}
	if err != nil {
		result.Status = "unknown"
		result.Message = "Finn could not verify the save. Retry this draft ID or check the journal before creating another draft."
		if !f.anonymize {
			result.Message += " " + err.Error()
		}
	}
	if result.Status == "saved_to_journal" {
		result.Message = "Saved in Cash Flow. Report the entry IDs."
		if result.Skipped > 0 {
			result.Message = fmt.Sprintf("New entries saved: %d. Repeated entries skipped: %d. Report the new entry IDs.", result.Added, result.Skipped)
		}
	}
	return &mcp.CallToolResult{IsError: result.Status == "not_applied" || result.Status == "unknown"}, result, nil
}
