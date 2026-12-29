package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

type mcpMonthRange struct {
	FromMonth string `json:"fromMonth,omitempty" jsonschema:"First month inclusive (YYYY-MM). Supply both dates or omit both."`
	ToMonth   string `json:"toMonth,omitempty" jsonschema:"Last month inclusive (YYYY-MM). The range may cover up to 60 calendar months."`
}

type snapshotCurrencies struct {
	Base      string `json:"baseCurrency"`
	Secondary string `json:"secondaryCurrency,omitempty"`
}

type mcpNetWorthPoint struct {
	Month                string   `json:"month"`
	Total                float64  `json:"total"`
	Secondary            *float64 `json:"secondaryTotal,omitempty"`
	PreviousMonth        string   `json:"previousMonth,omitempty"`
	BalanceChange        *float64 `json:"balanceChange,omitempty"`
	FXChange             *float64 `json:"fxChange,omitempty"`
	ChangeUnavailable    string   `json:"changeUnavailable,omitempty"`
	SecondaryUnavailable string   `json:"secondaryUnavailable,omitempty"`
}

type mcpNetWorthHistory struct {
	snapshotCurrencies
	Snapshots []mcpNetWorthPoint `json:"snapshots"`
}

func readSnapshotCurrencies(ctx context.Context, db *sql.DB) (snapshotCurrencies, error) {
	currencies := snapshotCurrencies{Base: "RUB"}
	if err := readMasterData(ctx, db, &currencies); err != nil {
		return currencies, fmt.Errorf("decode snapshot currency settings: %w", err)
	}
	if currencies.Base == "" {
		currencies.Base = "RUB"
	}
	return currencies, nil
}

func (f *finnMCP) netWorthHistory(ctx context.Context, _ *mcp.CallToolRequest, input mcpMonthRange) (*mcp.CallToolResult, mcpNetWorthHistory, error) {
	currencies, err := readSnapshotCurrencies(ctx, f.db)
	if err != nil {
		return nil, mcpNetWorthHistory{}, err
	}
	if f.anonymize && (!mcpCurrencyCode.MatchString(currencies.Base) || currencies.Secondary != "" && !mcpCurrencyCode.MatchString(currencies.Secondary)) {
		return nil, mcpNetWorthHistory{}, invalidMCPCurrency
	}

	const latestCount = 6
	query := "SELECT month, data FROM snapshots ORDER BY month DESC LIMIT ?"
	args := []any{latestCount + 1}
	if input.FromMonth != "" || input.ToMonth != "" {
		start, startErr := time.Parse("2006-01", input.FromMonth)
		end, endErr := time.Parse("2006-01", input.ToMonth)
		if startErr != nil || endErr != nil || end.Before(start) || end.After(start.AddDate(0, 59, 0)) {
			return nil, mcpNetWorthHistory{}, mcpPublicError("supply a valid fromMonth and toMonth range of at most 60 calendar months")
		}
		query = `SELECT month, data FROM snapshots
			WHERE month >= coalesce((SELECT max(month) FROM snapshots WHERE month < ?), ?)
			AND month <= ? ORDER BY month DESC`
		args = []any{input.FromMonth, input.FromMonth, input.ToMonth}
	}

	type savedSnapshot struct{ month, data string }
	rows, err := f.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, mcpNetWorthHistory{}, err
	}
	defer rows.Close()
	saved := make([]savedSnapshot, 0)
	for rows.Next() {
		var row savedSnapshot
		if err := rows.Scan(&row.month, &row.data); err != nil {
			return nil, mcpNetWorthHistory{}, err
		}
		saved = append(saved, row)
	}
	if err := rows.Err(); err != nil {
		return nil, mcpNetWorthHistory{}, err
	}
	slices.Reverse(saved)

	output := mcpNetWorthHistory{snapshotCurrencies: currencies, Snapshots: []mcpNetWorthPoint{}}
	var previousRates map[string]any
	var previousAmounts map[string]float64
	var previousMonth string
	for i, row := range saved {
		var data financialSnapshotData
		if err := json.Unmarshal([]byte(row.data), &data); err != nil {
			return nil, mcpNetWorthHistory{}, fmt.Errorf("decode snapshot %s: %w", row.month, err)
		}
		data.Rates = normalizeSnapshotRates(data.Rates, currencies.Base)
		metrics := deriveSnapshotMetrics(data, currencies.Base, currencies.Secondary)
		if f.anonymize {
			if !flowMonthPattern.MatchString(row.month) {
				return nil, mcpNetWorthHistory{}, invalidMCPMonth
			}
			for currency := range metrics.CurrencyAmounts {
				if !mcpCurrencyCode.MatchString(currency) {
					return nil, mcpNetWorthHistory{}, invalidMCPCurrency
				}
			}
		}
		// A preceding snapshot outside the requested range contributes only
		// its currency amounts and rates to the first change calculation.
		if row.month < input.FromMonth || (input.FromMonth == "" && i == 0 && len(saved) > latestCount) {
			previousMonth, previousAmounts, previousRates = row.month, metrics.CurrencyAmounts, data.Rates
			continue
		}
		if err := validateSnapshotRates(data, currencies.Base, ""); err != nil {
			return nil, mcpNetWorthHistory{}, mcpPublicError(fmt.Sprintf("snapshot %s: %v", row.month, err))
		}
		point := mcpNetWorthPoint{Month: row.month, Total: metrics.TotalBase, Secondary: metrics.TotalSecondary, PreviousMonth: previousMonth}
		if currencies.Secondary != "" {
			if err := validateSnapshotRates(data, currencies.Base, currencies.Secondary); err != nil {
				point.Secondary = nil
				point.SecondaryUnavailable = err.Error()
			}
		}
		if previousMonth != "" {
			balances, fx, err := decomposeSnapshotChange(metrics.CurrencyAmounts, previousAmounts, data.Rates, previousRates, currencies.Base)
			if err != nil {
				point.ChangeUnavailable = err.Error()
			} else {
				point.BalanceChange, point.FXChange = &balances, &fx
			}
		}
		previousMonth, previousAmounts, previousRates = row.month, metrics.CurrencyAmounts, data.Rates
		output.Snapshots = append(output.Snapshots, point)
	}
	return nil, output, nil
}

type mcpSnapshotInput struct {
	Month string `json:"month,omitempty" jsonschema:"Snapshot month (YYYY-MM); omit for the latest saved snapshot."`
}

type mcpBalanceRow struct {
	Organization string   `json:"organization"`
	Currency     string   `json:"currency"`
	Amount       float64  `json:"amount"`
	Tags         []string `json:"tags,omitempty"`
}

type mcpSnapshot struct {
	Status              string          `json:"status,omitempty" jsonschema:"snapshot_not_found if the requested month is unavailable, or no_snapshots if the database has none."`
	Message             string          `json:"message,omitempty"`
	Month               string          `json:"month"`
	LatestSnapshotMonth string          `json:"latestSnapshotMonth"`
	Balances            []mcpBalanceRow `json:"balances"`
}

func (f *finnMCP) getSnapshot(ctx context.Context, req *mcp.CallToolRequest, input mcpSnapshotInput) (*mcp.CallToolResult, mcpSnapshot, error) {
	if input.Month != "" && !flowMonthPattern.MatchString(input.Month) {
		return nil, mcpSnapshot{}, mcpPublicError("month must use YYYY-MM format")
	}
	output := mcpSnapshot{Month: input.Month, Balances: []mcpBalanceRow{}}
	if err := f.db.QueryRowContext(ctx, "SELECT coalesce(max(month), '') FROM snapshots").Scan(&output.LatestSnapshotMonth); err != nil {
		return nil, output, err
	}
	if f.anonymize && output.LatestSnapshotMonth != "" && !flowMonthPattern.MatchString(output.LatestSnapshotMonth) {
		return nil, mcpSnapshot{}, invalidMCPMonth
	}
	if output.Month == "" {
		output.Month = output.LatestSnapshotMonth
	}
	var raw string
	err := f.db.QueryRowContext(ctx, "SELECT data FROM snapshots WHERE month = ?", output.Month).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		output.Status = "snapshot_not_found"
		output.Message = fmt.Sprintf("No snapshot is saved for %s. The latest saved snapshot is %s.", output.Month, output.LatestSnapshotMonth)
		if output.LatestSnapshotMonth == "" {
			output.Status = "no_snapshots"
			output.Message = "Finn has no saved snapshots."
		}
		return &mcp.CallToolResult{IsError: true, Content: []mcp.Content{&mcp.TextContent{Text: output.Message}}}, output, nil
	}
	if err != nil {
		return nil, output, err
	}
	var snapshot financialSnapshotData
	if err := json.Unmarshal([]byte(raw), &snapshot); err != nil {
		return nil, output, fmt.Errorf("decode snapshot %s: %w", output.Month, err)
	}
	var settings organizationSettings
	if err := readMasterData(ctx, f.db, &settings); err != nil {
		return nil, mcpSnapshot{}, err
	}
	if err := settings.resolveNames(&snapshot); err != nil {
		return nil, mcpSnapshot{}, err
	}
	names, err := settings.accountNames(f.session(req.Session).aliases)
	if err != nil {
		return nil, mcpSnapshot{}, err
	}
	for _, organization := range snapshot.Organizations {
		name := names.public(organization.Name)
		for _, balance := range organization.Balances {
			if f.anonymize && !mcpCurrencyCode.MatchString(balance.Currency) {
				return nil, mcpSnapshot{}, invalidMCPCurrency
			}
			output.Balances = append(output.Balances, mcpBalanceRow{name, balance.Currency, numberValue(balance.Amount), balance.Tags})
		}
	}
	return nil, output, nil
}
