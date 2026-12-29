package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"strings"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

type mcpListAccountsInput struct {
	Currency string `json:"currency,omitempty" jsonschema:"Optionally list only accounts with a balance in this currency, such as RUB or EUR."`
}

type mcpAccountBalance struct {
	Currency string   `json:"currency"`
	Tags     []string `json:"tags,omitempty"`
}

type mcpAccountOption struct {
	Name     string              `json:"name" jsonschema:"Exact name or alias to use in Cash Flow."`
	Balances []mcpAccountBalance `json:"balances,omitempty"`
}

type mcpAccountList struct {
	Accounts []mcpAccountOption `json:"accounts"`
}

type mcpCounterpartyList struct {
	Counterparties []string `json:"counterparties"`
}

type mcpCategoryList struct {
	Categories []string `json:"categories"`
}

func (f *finnMCP) listCounterparties(ctx context.Context, req *mcp.CallToolRequest, _ struct{}) (*mcp.CallToolResult, mcpCounterpartyList, error) {
	names, err := f.session(req.Session).aliases.loadFlowNames(ctx, f.db)
	if err != nil {
		return nil, mcpCounterpartyList{}, err
	}
	return nil, mcpCounterpartyList{Counterparties: names.counterparties.list()}, nil
}

func (f *finnMCP) listCategories(ctx context.Context, req *mcp.CallToolRequest, _ struct{}) (*mcp.CallToolResult, mcpCategoryList, error) {
	names, err := f.session(req.Session).aliases.loadFlowNames(ctx, f.db)
	if err != nil {
		return nil, mcpCategoryList{}, err
	}
	return nil, mcpCategoryList{Categories: names.categories.list()}, nil
}

func (s organizationSettings) resolveNames(snapshot *financialSnapshotData) error {
	names := s.Organizations.names()
	for i, org := range snapshot.Organizations {
		if id, ok := org.ID.(float64); ok {
			name, found := names[int64(id)]
			if !found || id != float64(int64(id)) {
				return errors.New("invalid organization reference")
			}
			snapshot.Organizations[i].Name = name
		}
	}
	return nil
}

func (f *finnMCP) listAccounts(ctx context.Context, req *mcp.CallToolRequest, input mcpListAccountsInput) (*mcp.CallToolResult, mcpAccountList, error) {
	var settings organizationSettings
	if err := readMasterData(ctx, f.db, &settings); err != nil {
		return nil, mcpAccountList{}, err
	}
	names, err := settings.accountNames(f.session(req.Session).aliases)
	if err != nil {
		return nil, mcpAccountList{}, err
	}
	byName := make(map[string]mcpAccountOption)
	for _, org := range settings.Organizations {
		if name := strings.TrimSpace(org.Name); org.ArchivedAt == "" && name != "" {
			byName[aliasKey(name)] = mcpAccountOption{Name: name}
		}
	}

	var snapshot financialSnapshotData
	var raw string
	err = f.db.QueryRowContext(ctx, "SELECT data FROM snapshots ORDER BY month DESC LIMIT 1").Scan(&raw)
	if err == nil {
		err = json.Unmarshal([]byte(raw), &snapshot)
	}
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return nil, mcpAccountList{}, err
	}
	currency := strings.ToUpper(strings.TrimSpace(input.Currency))
	if err := settings.resolveNames(&snapshot); err != nil {
		return nil, mcpAccountList{}, err
	}
	for _, org := range snapshot.Organizations {
		name := strings.TrimSpace(org.Name)
		if name == "" {
			continue
		}
		key := strings.ToLower(name)
		account := byName[key]
		account.Name = name
		for _, balance := range org.Balances {
			code := strings.ToUpper(strings.TrimSpace(balance.Currency))
			if code != "" && (currency == "" || currency == code) {
				if f.anonymize && !mcpCurrencyCode.MatchString(code) {
					return nil, mcpAccountList{}, invalidMCPCurrency
				}
				account.Balances = append(account.Balances, mcpAccountBalance{Currency: code, Tags: balance.Tags})
			}
		}
		byName[key] = account
	}
	output := mcpAccountList{Accounts: []mcpAccountOption{}}
	for _, account := range byName {
		if currency == "" || len(account.Balances) != 0 {
			account.Name = names.public(account.Name)
			output.Accounts = append(output.Accounts, account)
		}
	}
	slices.SortFunc(output.Accounts, func(a, b mcpAccountOption) int { return strings.Compare(a.Name, b.Name) })
	return nil, output, nil
}
