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

func (f *finnMCP) listCounterparties(ctx context.Context, _ *mcp.CallToolRequest, _ struct{}) (*mcp.CallToolResult, mcpCounterpartyList, error) {
	names, err := f.loadFlowNames(ctx, f.db)
	if err != nil {
		return nil, mcpCounterpartyList{}, err
	}
	aliases := make([]string, 0, len(names.counterparties.byName))
	for _, source := range names.counterparties.byName {
		aliases = append(aliases, names.counterparties.public(source.name))
	}
	slices.Sort(aliases)
	return nil, mcpCounterpartyList{Counterparties: aliases}, nil
}

func (f *finnMCP) listAccounts(ctx context.Context, _ *mcp.CallToolRequest, input mcpListAccountsInput) (*mcp.CallToolResult, mcpAccountList, error) {
	var settings organizationSettings
	if err := readMasterData(ctx, f.db, &settings); err != nil {
		return nil, mcpAccountList{}, err
	}
	var names *nameAliases
	if f.aliases != nil {
		var err error
		names, err = settings.accountNames(f.aliases.accounts)
		if err != nil {
			return nil, mcpAccountList{}, err
		}
	}
	byName := make(map[string]mcpAccountOption)
	for _, org := range settings.Organizations {
		if name := strings.TrimSpace(org.Name); org.ArchivedAt == "" && name != "" {
			byName[aliasKey(name)] = mcpAccountOption{Name: name}
		}
	}

	var snapshot financialSnapshotData
	var raw string
	err := f.db.QueryRowContext(ctx, "SELECT data FROM snapshots ORDER BY month DESC LIMIT 1").Scan(&raw)
	if err == nil {
		err = json.Unmarshal([]byte(raw), &snapshot)
	}
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return nil, mcpAccountList{}, err
	}
	currency := strings.ToUpper(strings.TrimSpace(input.Currency))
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
