package main

import (
	"encoding/json"
	"net/http"
	"reflect"
	"testing"

	"github.com/gin-gonic/gin"
)

func TestOrganizationColorSettingsRoundTrip(t *testing.T) {
	gin.SetMode(gin.TestMode)
	db := newMigratedTestDB(t, ":memory:")
	router := gin.New()
	setupAPI(router, db, "test", nil, nil)

	const color = "#8b5cf6"
	value := `{"organizations":[{"name":"Bank","color":"` + color + `"}]}`
	saved := toolsRequest(t, router, http.MethodPost, "/api/settings", gin.H{"value": value})
	if saved.Code != http.StatusOK {
		t.Fatalf("save settings = %d: %s", saved.Code, saved.Body)
	}

	var storedColor string
	err := db.QueryRow("SELECT color FROM organizations WHERE name='Bank'").Scan(&storedColor)
	if err != nil || storedColor != color {
		t.Fatalf("stored color = %q, want %q (%v)", storedColor, color, err)
	}

	loaded := toolsRequest(t, router, http.MethodGet, "/api/settings", nil)
	var response struct{ Value string }
	if err := json.Unmarshal(loaded.Body.Bytes(), &response); err != nil || loaded.Code != http.StatusOK {
		t.Fatalf("load settings = %d: %s (%v)", loaded.Code, loaded.Body, err)
	}
	var settings struct {
		Organizations []struct{ Color string }
	}
	if err := json.Unmarshal([]byte(response.Value), &settings); err != nil {
		t.Fatal(err)
	}
	if len(settings.Organizations) != 1 || settings.Organizations[0].Color != color {
		t.Fatalf("loaded organizations = %#v", settings.Organizations)
	}
}

func TestSettingsWithDefaultsAddsMissingLists(t *testing.T) {
	value, err := settingsWithDefaults(`{"organizations":[]}`)
	if err != nil {
		t.Fatal(err)
	}

	var settings map[string]any
	if err := json.Unmarshal([]byte(value), &settings); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(settings["currencies"], []any{"RUB", "USD", "EUR", "UZS"}) {
		t.Fatalf("currencies = %#v", settings["currencies"])
	}
	if !reflect.DeepEqual(settings["tags"], []any{"deposit", "cash", "stocks", "checking", "debt"}) {
		t.Fatalf("tags = %#v", settings["tags"])
	}
	cashFlow, ok := settings["cashFlow"].(map[string]any)
	if !ok {
		t.Fatalf("cashFlow = %#v", settings["cashFlow"])
	}
	if !reflect.DeepEqual(cashFlow["categories"], []any{"salary", "other income", "purchase", "flat rent", "loan given", "loan returned"}) {
		t.Fatalf("categories = %#v", cashFlow["categories"])
	}

}

func TestSettingsWithDefaultsPreservesExplicitLists(t *testing.T) {
	value, err := settingsWithDefaults(`{"currencies":[],"tags":[],"cashFlow":{"enabled":true,"applyToSnapshot":false,"categories":[]}}`)
	if err != nil {
		t.Fatal(err)
	}

	var settings map[string]any
	if err := json.Unmarshal([]byte(value), &settings); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(settings["currencies"], []any{}) {
		t.Fatalf("currencies = %#v, want explicit empty list", settings["currencies"])
	}
	if !reflect.DeepEqual(settings["tags"], []any{}) {
		t.Fatalf("tags = %#v, want explicit empty list", settings["tags"])
	}
	cashFlow := settings["cashFlow"].(map[string]any)
	if !reflect.DeepEqual(cashFlow["categories"], []any{}) {
		t.Fatalf("categories = %#v, want explicit empty list", cashFlow["categories"])
	}
	if cashFlow["enabled"] != true {
		t.Fatalf("cashFlow enabled = %#v, want preserved value", cashFlow["enabled"])
	}
	if _, exists := cashFlow["applyToSnapshot"]; exists {
		t.Fatal("obsolete snapshot setting exposed to the editor")
	}
}

func TestOrganizationAliasSettings(t *testing.T) {
	gin.SetMode(gin.TestMode)
	db := newMigratedTestDB(t, ":memory:")
	router := gin.New()
	setupAPI(router, db, "test", nil, nil)
	save := func(orgs string) int {
		return toolsRequest(t, router, http.MethodPost, "/api/settings", gin.H{
			"value": `{"organizations":` + orgs + `}`,
		}).Code
	}
	if save(`["Legacy",{"name":"Bank","mcpAlias":"Main"}]`) != http.StatusOK {
		t.Fatal("could not save organization alias")
	}
	for _, orgs := range []string{
		`[{"name":"Bank","mcpAlias":"Main"},{"name":"Old","archivedAt":"2026","mcpAlias":" main "}]`,
		`["Legacy",{"name":"Bank","mcpAlias":" LEGACY "}]`,
		`[{"name":"  ","mcpAlias":"Main"}]`,
		`[{"name":"Bank","mcpAlias":true}]`,
	} {
		if save(orgs) != http.StatusBadRequest {
			t.Fatalf("accepted ambiguous aliases: %s", orgs)
		}
	}
	var settings organizationSettings
	if err := readMasterData(t.Context(), db, &settings); err != nil || len(settings.Organizations) != 2 ||
		settings.Organizations[1].MCPAlias != "Main" {
		t.Fatalf("lost saved alias: %+v, %v", settings, err)
	}
}

func TestCashFlowAliasSettings(t *testing.T) {
	gin.SetMode(gin.TestMode)
	db := newMigratedTestDB(t, ":memory:")
	router := gin.New()
	setupAPI(router, db, "test", nil, nil)
	save := func(aliases, categories string) int {
		return toolsRequest(t, router, http.MethodPost, "/api/settings", gin.H{
			"value": `{"cashFlow":{"sources":["Employer","Shop"],"mcpAliases":` + aliases +
				`,"categories":["Employer","Shop"],"mcpCategoryAliases":` + categories + `}}`,
		}).Code
	}
	if save(`{"Employer":"Work"}`, `{"Shop":"Home"}`) != http.StatusOK {
		t.Fatal("could not save Cash Flow aliases")
	}
	for _, aliases := range []string{
		`{"Employer":"Work","Shop":" work "}`,
		`{"Employer":" SHOP "}`,
		`{"Shop":"employer"}`,
		`{"Shop":"Shop"}`,
		`{"Unknown":"Other"}`,
		`{"Shop":true}`,
	} {
		if save(aliases, `{}`) != http.StatusBadRequest || save(`{}`, aliases) != http.StatusBadRequest {
			t.Fatalf("accepted invalid counterparty aliases: %s", aliases)
		}
	}
	var settings mcpSettings
	if err := readMasterData(t.Context(), db, &settings); err != nil || settings.CashFlow.MCPAliases["Employer"] != "Work" ||
		settings.CashFlow.MCPCategoryAliases["Shop"] != "Home" {
		t.Fatalf("lost saved alias: %+v, %v", settings, err)
	}
}

func TestOrganizationIDsNeverRecycleOrExceedSafeInteger(t *testing.T) {
	db := newMigratedTestDB(t, ":memory:")
	if _, err := db.Exec(`INSERT INTO organizations(name) VALUES ('A');
		DELETE FROM organizations; INSERT INTO organizations(name) VALUES ('B')`); err != nil {
		t.Fatal(err)
	}
	assertQueryCount(t, db, "SELECT id FROM organizations", 2)
	if _, err := db.Exec("UPDATE sqlite_sequence SET seq=? WHERE name='organizations'", maxOrganizationID-1); err != nil {
		t.Fatal(err)
	}
	router := gin.New()
	setupAPI(router, db, "test", nil, nil)
	save := func(orgs string) int {
		return toolsRequest(t, router, "POST", "/api/settings", gin.H{"value": `{"organizations":` + orgs + `}`}).Code
	}
	if save(`[{"id":2,"name":"B"},{"name":"Last"}]`) != http.StatusOK {
		t.Fatal("last safe ID was rejected")
	}
	if save(`[{"id":2,"name":"B"},{"id":9007199254740991,"name":"Last"},{"name":"Overflow"}]`) != http.StatusInternalServerError {
		t.Fatal("expected an error on ID overflow")
	}
	assertQueryCount(t, db, "SELECT count(*) FROM organizations", 2)
}
