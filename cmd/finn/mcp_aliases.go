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

func accountKey(name string) string { return strings.ToLower(strings.TrimSpace(name)) }

// Automatic aliases live only for this stdio connection. They also cover
// historical names that have never appeared in the organization settings.
type automaticAliases struct {
	mu              sync.Mutex
	byName, byAlias map[string]string
}

// Explicit aliases are read from settings on each call, including confirmation.
type accountNames struct {
	byName  map[string]configuredOrganization
	byAlias map[string]string
	auto    *automaticAliases
}

func (s organizationSettings) accountNames(auto *automaticAliases) (*accountNames, error) {
	names := &accountNames{byName: make(map[string]configuredOrganization), byAlias: make(map[string]string), auto: auto}
	for _, org := range s.Organizations {
		name, alias := strings.TrimSpace(org.Name), strings.TrimSpace(org.MCPAlias)
		key := accountKey(name)
		if key == "" && alias == "" {
			continue
		}
		if _, exists := names.byName[key]; key == "" || exists {
			return nil, errors.New("MCP aliases require distinct organization names")
		}
		org.Name, org.MCPAlias = name, alias
		names.byName[key] = org
		if alias != "" {
			if names.byAlias[accountKey(alias)] != "" {
				return nil, errors.New("MCP aliases must be unique")
			}
			names.byAlias[accountKey(alias)] = name
		}
	}
	for alias := range names.byAlias {
		if _, exists := names.byName[alias]; exists {
			return nil, errors.New("MCP aliases must differ from organization names")
		}
	}
	return names, nil
}

func (f *finnMCP) loadAccountNames(ctx context.Context, db settingsReader) (*accountNames, error) {
	if f.aliases == nil {
		return nil, nil
	}
	var settings organizationSettings
	if err := readMasterData(ctx, db, &settings); err != nil {
		return nil, err
	}
	return settings.accountNames(f.aliases)
}

func (names *accountNames) public(name string) string {
	if names == nil || name == "" {
		return name
	}
	key := accountKey(name)
	if key == "" {
		return ""
	}
	if org, ok := names.byName[key]; ok {
		if org.MCPAlias != "" {
			return org.MCPAlias
		}
		name = org.Name
	}
	auto := names.auto
	auto.mu.Lock()
	defer auto.mu.Unlock()
	if alias := auto.byName[key]; alias != "" {
		id := accountKey(alias)
		if _, taken := names.byName[id]; !taken && names.byAlias[id] == "" {
			return alias
		}
		delete(auto.byAlias, id)
	}
	for {
		alias := "Account " + rand.Text()[:8]
		id := accountKey(alias)
		if _, taken := names.byName[id]; !taken && names.byAlias[id] == "" && auto.byAlias[id] == "" {
			auto.byName[key] = alias
			auto.byAlias[id] = strings.TrimSpace(name)
			return alias
		}
	}
}

func (names *accountNames) resolve(alias string) (string, bool) {
	if names == nil || strings.TrimSpace(alias) == "" {
		return alias, true
	}
	key := accountKey(alias)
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
	if org, exists := names.byName[accountKey(name)]; exists {
		return org.Name, org.MCPAlias == ""
	}
	return name, true
}

func (names *accountNames) fields(entry FlowEntryRequest) mcpFlowFields {
	entry.Account = names.public(entry.Account)
	entry.ToAccount = names.public(entry.ToAccount)
	return mcpFlowFields(entry)
}
