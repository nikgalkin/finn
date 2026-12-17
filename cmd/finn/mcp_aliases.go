package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"slices"
	"strings"
	"sync"
)

type organizationSettings struct {
	Organizations []configuredOrganization `json:"organizations"`
}

type mcpSettings struct {
	organizationSettings
	CashFlow struct {
		Sources            []string           `json:"sources"`
		MCPAliases         map[string]string  `json:"mcpAliases"`
		Categories         []string           `json:"categories"`
		MCPCategoryAliases map[string]string  `json:"mcpCategoryAliases"`
		TaxRates           map[string]float64 `json:"taxRates"`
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

// Each connection has a separate mapping for each kind of name.
type automaticAliases struct {
	mu      sync.Mutex
	prefix  string
	byName  map[string]string
	byAlias map[string]automaticName
}

// A deleted setting must not turn its old alias into a historical write target.
type automaticName struct {
	name       string
	configured bool
}

func newAutomaticAliases(prefix string) *automaticAliases {
	return &automaticAliases{prefix: prefix, byName: make(map[string]string), byAlias: make(map[string]automaticName)}
}

type mcpAliases struct {
	accounts, counterparties, categories *automaticAliases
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
		return mcpPublicError("MCP aliases require distinct nonempty names")
	}
	names.byName[key] = configuredName{name, alias}
	if _, exists := names.byName[id]; exists || names.byAlias[key] != "" {
		return mcpPublicError("MCP aliases must differ from configured names")
	}
	if alias != "" {
		if names.byAlias[id] != "" {
			return mcpPublicError("MCP aliases must be unique")
		}
		names.byAlias[id] = name
	}
	return nil
}

func configuredAliases(auto *automaticAliases, values []string, aliases map[string]string) (*nameAliases, error) {
	names := newNameAliases(auto)
	for _, value := range values {
		name := strings.TrimSpace(value)
		if err := names.add(name, aliases[name]); err != nil {
			return nil, err
		}
	}
	for name := range aliases {
		if name == "" || names.byName[aliasKey(name)].name != name {
			return nil, mcpPublicError("MCP aliases require a matching configured name")
		}
	}
	return names, nil
}

func (s organizationSettings) accountNames(aliases *mcpAliases) (*nameAliases, error) {
	if aliases == nil {
		return nil, nil
	}
	names := newNameAliases(aliases.accounts)
	for _, org := range s.Organizations {
		if err := names.add(org.Name, org.MCPAlias); err != nil {
			return nil, err
		}
	}
	return names, nil
}

type flowNames struct {
	accounts, counterparties, categories *nameAliases
}

func (s mcpSettings) flowNames(aliases *mcpAliases) (flowNames, error) {
	if aliases == nil {
		return flowNames{}, nil
	}
	accounts, err := s.accountNames(aliases)
	if err != nil {
		return flowNames{}, err
	}
	counterparties, err := configuredAliases(aliases.counterparties, s.CashFlow.Sources, s.CashFlow.MCPAliases)
	if err != nil {
		return flowNames{}, err
	}
	if s.CashFlow.Categories == nil {
		s.CashFlow.Categories = defaultFlowCategories
	}
	categories, err := configuredAliases(aliases.categories, s.CashFlow.Categories, s.CashFlow.MCPCategoryAliases)
	return flowNames{accounts, counterparties, categories}, err
}

func (a *mcpAliases) loadFlowNames(ctx context.Context, db settingsReader) (flowNames, error) {
	if a == nil {
		return flowNames{}, nil
	}
	var settings mcpSettings
	if err := readMasterData(ctx, db, &settings); err != nil {
		return flowNames{}, err
	}
	return settings.flowNames(a)
}

func (names *nameAliases) list() []string {
	aliases := make([]string, 0, len(names.byName))
	for _, source := range names.byName {
		aliases = append(aliases, names.public(source.name))
	}
	slices.Sort(aliases)
	return aliases
}

func (names *nameAliases) public(name string) string {
	if names == nil || name == "" {
		return name
	}
	key := aliasKey(name)
	if key == "" {
		return ""
	}
	configured, listed := names.byName[key]
	if listed {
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
		if _, taken := names.byName[id]; !taken && names.byAlias[id] == "" && auto.byAlias[id].configured == listed {
			return alias
		}
		delete(auto.byAlias, id)
	}
	for {
		alias := auto.prefix + " " + rand.Text()[:8]
		id := aliasKey(alias)
		if _, taken := names.byName[id]; !taken && names.byAlias[id] == "" && auto.byAlias[id].name == "" && id != key {
			auto.byName[key] = alias
			auto.byAlias[id] = automaticName{strings.TrimSpace(name), listed}
			return alias
		}
	}
}

func (names *nameAliases) resolve(alias string) (string, bool) {
	key := aliasKey(alias)
	if key == "" {
		return "", true
	}
	if name := names.byAlias[key]; name != "" {
		return name, true
	}
	auto := names.auto
	auto.mu.Lock()
	defer auto.mu.Unlock()
	original, known := auto.byAlias[key]
	if _, taken := names.byName[key]; taken || !known {
		return "", false
	}
	configured, listed := names.byName[aliasKey(original.name)]
	if original.configured != listed {
		return "", false
	}
	if listed {
		return configured.name, configured.alias == ""
	}
	return original.name, true
}

// Keep only the aliases used by the draft for the transaction's recheck.
func (names *nameAliases) bind(field *string, used map[string]string) bool {
	name, ok := names.resolve(*field)
	if ok && name != "" {
		used[aliasKey(*field)] = name
	}
	*field = name
	return ok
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
	entry.Category = names.categories.public(entry.Category)
	if names.counterparties != nil {
		entry.Comment = ""
	}
	return mcpFlowFields(entry)
}
