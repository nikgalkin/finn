package main

import (
	"encoding/json"
	"math"
	"os"
	"strings"
	"testing"
)

func TestDeriveSnapshotMetricsSumsDuplicateOrganizations(t *testing.T) {
	data := financialSnapshotData{
		Rates: map[string]any{"RUB": 1.0},
		Organizations: []financialOrganization{
			{Name: "Bank", Balances: []financialBalance{{Currency: "RUB", Amount: 100.0}}},
			{Name: "Bank", Balances: []financialBalance{{Currency: "RUB", Amount: 250.0}}},
		},
	}
	metrics := deriveSnapshotMetrics(data, "RUB", "")
	if metrics.TotalBase != 350 || metrics.CurrencyAmounts["RUB"] != 350 {
		t.Fatalf("balances with duplicate organization names were not summed: %+v", metrics)
	}
}

func TestNormalizeSnapshotRatesPinsTheBaseCurrency(t *testing.T) {
	implicitBase := normalizeSnapshotRates(map[string]any{"USD": 90.0, "EUR": 100.0}, "RUB")
	if implicitBase["RUB"] != 1.0 || implicitBase["USD"] != 90.0 {
		t.Fatalf("implicit base currency was not pinned: %+v", implicitBase)
	}

	rescaled := normalizeSnapshotRates(map[string]any{"RUB": 1.0, "USD": 90.0, "EUR": 100.0}, "USD")
	if rescaled["USD"] != 1.0 {
		t.Fatalf("base currency was not rescaled to one: %+v", rescaled)
	}
	if euro := numberValue(rescaled["EUR"]); math.Abs(euro-100.0/90.0) > 1e-12 {
		t.Fatalf("EUR was not rescaled to the base currency: %v", euro)
	}
}

func TestDeriveSnapshotMetricsValuesRatesQuotedInAnotherCurrency(t *testing.T) {
	data := financialSnapshotData{
		Rates: map[string]any{"RUB": 1.0, "USD": 90.0, "EUR": 100.0},
		Organizations: []financialOrganization{{
			Name:     "Broker",
			Balances: []financialBalance{{Currency: "EUR", Amount: 1000.0}},
		}},
	}
	data.Rates = normalizeSnapshotRates(data.Rates, "USD")

	metrics := deriveSnapshotMetrics(data, "USD", "")
	if math.Abs(metrics.TotalBase-1000.0*100.0/90.0) > 1e-3 {
		t.Fatalf("total was not valued in the base currency: %v", metrics.TotalBase)
	}
}

func TestSnapshotRatesKeepImplicitRUBQuoteWhenSwitchingToUSD(t *testing.T) {
	data := financialSnapshotData{
		Rates: map[string]any{"USD": 90.0, "EUR": 100.0},
		Organizations: []financialOrganization{{
			Name:     "Bank",
			Balances: []financialBalance{{Currency: "RUB", Amount: 9000.0}},
		}},
	}
	data.Rates = normalizeSnapshotRates(data.Rates, "USD")
	if err := validateSnapshotRates(data, "USD", "RUB"); err != nil {
		t.Fatal(err)
	}
	metrics := deriveSnapshotMetrics(data, "USD", "RUB")
	if metrics.TotalBase != 100 || metrics.TotalSecondary == nil || *metrics.TotalSecondary != 9000 {
		t.Fatalf("historical RUB balance was valued incorrectly: %+v", metrics)
	}
}

func TestValidateSnapshotRatesRejectsMissingActiveRate(t *testing.T) {
	data := financialSnapshotData{
		Rates: map[string]any{"RUB": 1.0, "USD": 0.0},
		Organizations: []financialOrganization{{
			Name:     "Broker",
			Balances: []financialBalance{{Currency: "USD", Amount: 10.0}},
		}},
	}
	if err := validateSnapshotRates(data, "RUB", ""); err == nil {
		t.Fatal("missing active exchange rate was accepted")
	}
}

func TestSharedSnapshotChanges(t *testing.T) {
	raw, err := os.ReadFile("../../testdata/snapshot-changes.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Name, Base                     string
		Previous, Current              financialSnapshotData
		Total, BalanceChange, FXChange float64
		MissingCurrency, MissingIn     string
	}
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	for _, tc := range cases {
		t.Run(tc.Name, func(t *testing.T) {
			tc.Previous.Rates = normalizeSnapshotRates(tc.Previous.Rates, tc.Base)
			tc.Current.Rates = normalizeSnapshotRates(tc.Current.Rates, tc.Base)
			prev := deriveSnapshotMetrics(tc.Previous, tc.Base, "")
			curr := deriveSnapshotMetrics(tc.Current, tc.Base, "")
			if curr.TotalBase != tc.Total {
				t.Fatalf("total = %v, want %v", curr.TotalBase, tc.Total)
			}
			balance, fx, err := decomposeSnapshotChange(curr.CurrencyAmounts, prev.CurrencyAmounts, tc.Current.Rates, tc.Previous.Rates, tc.Base)
			if tc.MissingCurrency != "" {
				if err == nil || !strings.Contains(err.Error(), tc.MissingCurrency) || !strings.Contains(err.Error(), tc.MissingIn) {
					t.Fatalf("expected missing %s quote in %s snapshot, got %v", tc.MissingCurrency, tc.MissingIn, err)
				}
			} else if err != nil || balance != tc.BalanceChange || fx != tc.FXChange {
				t.Fatalf("changes = (%v, %v, %v), want (%v, %v)", balance, fx, err, tc.BalanceChange, tc.FXChange)
			}
		})
	}
}
