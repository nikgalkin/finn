package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"strings"
	"sync"
)

type organizationSettings struct {
	Organizations []configuredOrganization `json:"organizations"`
}

type mcpSettings struct {
	organizationSettings
	CashFlow struct {
		Sources    []string           `json:"sources"`
		MCPAliases map[string]string  `json:"mcpAliases"`
		TaxRates   map[string]float64 `json:"taxRates"`
	} `json:"cashFlow"`
}

type configuredOrganization struct {
	Name       string `json:"name"`
	ArchivedAt string `json:"archivedAt"`
	MCPAlias   string `json:"mcpAlias"`
}

// Old settings stored names as strings.
func (org *configuredOrganization) UnmarshalJSON(raw []byte) error {
	if len(raw) > 0 && raw[0] == '"' {
		return json.Unmarshal(raw, &org.Name)
	}
	type fields configuredOrganization
	return json.Unmarshal(raw, (*fields)(org))
}

func aliasKey(name string) string { return strings.ToLower(strings.TrimSpace(name)) }

// Automatic aliases live only for this stdio connection. Accounts and
// counterparties have separate mappings even when their real names match.
type automaticAliases struct {
	mu              sync.Mutex
	prefix          string
	byName, byAlias map[string]string
}

func newAutomaticAliases(prefix string) *automaticAliases {
	return &automaticAliases{prefix: prefix, byName: make(map[string]string), byAlias: make(map[string]string)}
}

type mcpAliases struct {
	accounts, counterparties *automaticAliases
}

// Explicit aliases are read from settings on each call, including confirmation.
type configuredName struct {
	name, alias string
}

type nameAliases struct {
	byName  map[string]configuredName
	byAlias map[string]string
	auto    *automaticAliases
}

func newNameAliases(auto *automaticAliases) *nameAliases {
	return &nameAliases{byName: make(map[string]configuredName), byAlias: make(map[string]string), auto: auto}
}

func (names *nameAliases) add(name, alias string) error {
	name, alias = strings.TrimSpace(name), strings.TrimSpace(alias)
	key, id := aliasKey(name), aliasKey(alias)
	if key == "" && id == "" {
		return nil
	}
	if _, exists := names.byName[key]; key == "" || exists {
		return errors.New("MCP aliases require distinct nonempty names")
	}
	names.byName[key] = configuredName{name, alias}
	if _, exists := names.byName[id]; exists || names.byAlias[key] != "" {
		return errors.New("MCP aliases must differ from configured names")
	}
	if alias != "" {
		if names.byAlias[id] != "" {
			return errors.New("MCP aliases must be unique")
		}
		names.byAlias[id] = name
	}
	return nil
}

func (s organizationSettings) accountNames(auto *automaticAliases) (*nameAliases, error) {
	names := newNameAliases(auto)
	for _, org := range s.Organizations {
		if err := names.add(org.Name, org.MCPAlias); err != nil {
			return nil, err
		}
	}
	return names, nil
}

type flowNames struct {
	accounts, counterparties *nameAliases
}

func (s mcpSettings) flowNames(aliases *mcpAliases) (flowNames, error) {
	accounts, err := s.accountNames(aliases.accounts)
	if err != nil {
		return flowNames{}, err
	}
	counterparties := newNameAliases(aliases.counterparties)
	for _, source := range s.CashFlow.Sources {
		source = strings.TrimSpace(source)
		if err := counterparties.add(source, s.CashFlow.MCPAliases[source]); err != nil {
			return flowNames{}, err
		}
	}
	for source := range s.CashFlow.MCPAliases {
		if counterparties.byName[aliasKey(source)].name != source || source == "" {
			return flowNames{}, errors.New("MCP counterparty aliases require a configured source or recipient")
		}
	}
	return flowNames{accounts, counterparties}, nil
}

func (f *finnMCP) loadAccountNames(ctx context.Context, db settingsReader) (*nameAliases, error) {
	if f.aliases == nil {
		return nil, nil
	}
	var settings organizationSettings
	if err := readMasterData(ctx, db, &settings); err != nil {
		return nil, err
	}
	return settings.accountNames(f.aliases.accounts)
}

func (f *finnMCP) loadFlowNames(ctx context.Context, db settingsReader) (flowNames, error) {
	if f.aliases == nil {
		return flowNames{}, nil
	}
	var settings mcpSettings
	if err := readMasterData(ctx, db, &settings); err != nil {
		return flowNames{}, err
	}
	return settings.flowNames(f.aliases)
}

func (names *nameAliases) public(name string) string {
	if names == nil || name == "" {
		return name
	}
	key := aliasKey(name)
	if key == "" {
		return ""
	}
	if configured, ok := names.byName[key]; ok {
		if configured.alias != "" {
			return configured.alias
		}
		name = configured.name
	}
	auto := names.auto
	auto.mu.Lock()
	defer auto.mu.Unlock()
	if alias := auto.byName[key]; alias != "" {
		id := aliasKey(alias)
		if _, taken := names.byName[id]; !taken && names.byAlias[id] == "" {
			return alias
		}
		delete(auto.byAlias, id)
	}
	for {
		alias := auto.prefix + " " + rand.Text()[:8]
		id := aliasKey(alias)
		if _, taken := names.byName[id]; !taken && names.byAlias[id] == "" && auto.byAlias[id] == "" {
			auto.byName[key] = alias
			auto.byAlias[id] = strings.TrimSpace(name)
			return alias
		}
	}
}

func (names *nameAliases) resolve(alias string) (string, bool) {
	if names == nil || strings.TrimSpace(alias) == "" {
		return alias, true
	}
	key := aliasKey(alias)
	if name := names.byAlias[key]; name != "" {
		return name, true
	}
	auto := names.auto
	auto.mu.Lock()
	defer auto.mu.Unlock()
	name := auto.byAlias[key]
	if _, taken := names.byName[key]; taken || name == "" {
		return "", false
	}
	if configured, exists := names.byName[aliasKey(name)]; exists {
		return configured.name, configured.alias == ""
	}
	return name, true
}

func (names *nameAliases) matches(bindings map[string]string) bool {
	for alias, original := range bindings {
		if name, ok := names.resolve(alias); !ok || name != original {
			return false
		}
	}
	return true
}

func (names flowNames) fields(entry FlowEntryRequest) mcpFlowFields {
	entry.Account = names.accounts.public(entry.Account)
	entry.ToAccount = names.accounts.public(entry.ToAccount)
	entry.Counterparty = names.counterparties.public(entry.Counterparty)
	if names.counterparties != nil {
		entry.Comment = ""
	}
	return mcpFlowFields(entry)
}
