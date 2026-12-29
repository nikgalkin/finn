package main

import (
	"encoding/json"
	"fmt"
	"maps"
	"math"
	"slices"
	"sort"
	"strconv"
	"strings"
)

type financialSnapshotData struct {
	Comment       string                  `json:"comment,omitempty"`
	Rates         map[string]any          `json:"rates"`
	Organizations []financialOrganization `json:"organizations"`
}

type financialOrganization struct {
	ID       any                `json:"id,omitempty"`
	Name     string             `json:"name"`
	Country  string             `json:"country,omitempty"`
	Balances []financialBalance `json:"balances"`
}

type financialBalance struct {
	Currency string   `json:"currency"`
	Amount   any      `json:"amount"`
	Tags     []string `json:"tags,omitempty"`
}

type snapshotMetrics struct {
	TotalBase       float64            `json:"total_base"`
	TotalSecondary  *float64           `json:"total_secondary,omitempty"`
	CurrencyAmounts map[string]float64 `json:"currency_amounts"`
}

func numberValue(value any) float64 {
	var result float64
	switch typed := value.(type) {
	case float64:
		result = typed
	case json.Number:
		result, _ = typed.Float64()
	case string:
		result, _ = strconv.ParseFloat(strings.TrimSpace(typed), 64)
	}
	if math.IsNaN(result) || math.IsInf(result, 0) {
		return 0
	}
	return result
}

func inferReferenceCurrency(rates map[string]any, fallback string) string {
	if numberValue(rates[fallback]) == 1 {
		return fallback
	}
	keys := make([]string, 0, len(rates))
	for currency := range rates {
		keys = append(keys, currency)
	}
	sort.Strings(keys)
	for _, currency := range keys {
		if numberValue(rates[currency]) == 1 {
			return currency
		}
	}
	return fallback
}

func convertSnapshotAmount(amount float64, from, to string, rates map[string]any, baseCurrency string) float64 {
	if from == to {
		return amount
	}
	reference := inferReferenceCurrency(rates, baseCurrency)
	sourceRate := numberValue(rates[from])
	if from == reference {
		sourceRate = 1
	}
	targetRate := numberValue(rates[to])
	if to == reference {
		targetRate = 1
	}
	if targetRate == 0 {
		return 0
	}
	return amount * sourceRate / targetRate
}

// Rebase known quotes, preserving the implicit unit in legacy RUB snapshots.
func normalizeSnapshotRates(rates map[string]any, baseCurrency string) map[string]any {
	normalized := make(map[string]any, len(rates)+1)
	for currency, rate := range rates {
		normalized[currency] = numberValue(rate)
	}

	baseRate := numberValue(normalized[baseCurrency])
	if baseRate <= 0 {
		// Legacy snapshots can omit their RUB unit quote. Another absent
		// currency has no known conversion into the selected base.
		source := inferReferenceCurrency(normalized, "RUB")
		_, explicitBase := normalized[baseCurrency]
		if len(normalized) == 0 || (numberValue(normalized[source]) != 1 && (explicitBase || numberValue(normalized["RUB"]) > 0)) {
			normalized[baseCurrency] = float64(1)
			return normalized
		}
		if _, exists := normalized[source]; !exists {
			normalized[source] = float64(1)
		}
		return normalized
	}
	if baseRate == 1 {
		return normalized
	}

	// Keep the unit quote of legacy RUB-based snapshots when changing the base.
	sourceCurrency := inferReferenceCurrency(normalized, "RUB")
	if _, exists := normalized[sourceCurrency]; !exists {
		normalized[sourceCurrency] = float64(1)
	}

	for currency, rate := range normalized {
		normalized[currency] = numberValue(rate) / baseRate
	}
	return normalized
}

func validateSnapshotRates(data financialSnapshotData, baseCurrency, secondaryCurrency string) error {
	for _, organization := range data.Organizations {
		for _, balance := range organization.Balances {
			amount := numberValue(balance.Amount)
			if amount == 0 || balance.Currency == "" {
				continue
			}
			if balance.Currency != baseCurrency && convertSnapshotAmount(1, balance.Currency, baseCurrency, data.Rates, baseCurrency) <= 0 {
				return fmt.Errorf("missing or zero %s to %s exchange rate", balance.Currency, baseCurrency)
			}
			if secondaryCurrency != "" && balance.Currency != secondaryCurrency && convertSnapshotAmount(1, balance.Currency, secondaryCurrency, data.Rates, baseCurrency) <= 0 {
				return fmt.Errorf("missing or zero %s to %s exchange rate", balance.Currency, secondaryCurrency)
			}
		}
	}
	return nil
}

func roundFinancialValue(value float64) float64 {
	return math.Round(value*10_000) / 10_000
}

func deriveSnapshotMetrics(data financialSnapshotData, baseCurrency, secondaryCurrency string) snapshotMetrics {
	metrics := snapshotMetrics{CurrencyAmounts: make(map[string]float64)}
	var secondaryTotal float64
	for _, organization := range data.Organizations {
		for _, balance := range organization.Balances {
			amount := numberValue(balance.Amount)
			if amount == 0 || balance.Currency == "" {
				continue
			}
			metrics.TotalBase += convertSnapshotAmount(amount, balance.Currency, baseCurrency, data.Rates, baseCurrency)
			metrics.CurrencyAmounts[balance.Currency] += amount
			if secondaryCurrency != "" {
				secondaryTotal += convertSnapshotAmount(amount, balance.Currency, secondaryCurrency, data.Rates, baseCurrency)
			}
		}
	}
	metrics.TotalBase = roundFinancialValue(metrics.TotalBase)
	if secondaryCurrency != "" {
		value := roundFinancialValue(secondaryTotal)
		metrics.TotalSecondary = &value
	}
	return metrics
}

func decomposeSnapshotChange(current, previous map[string]float64, rates, previousRates map[string]any, base string) (float64, float64, error) {
	amounts := maps.Clone(current)
	maps.Copy(amounts, previous)
	var balances, fx float64
	for _, currency := range slices.Sorted(maps.Keys(amounts)) {
		currentRate := convertSnapshotAmount(1, currency, base, rates, base)
		previousRate := convertSnapshotAmount(1, currency, base, previousRates, base)
		if (current[currency] != 0 || previous[currency] != 0) && currentRate <= 0 {
			return 0, 0, fmt.Errorf("missing or zero %s to %s exchange rate in current snapshot", currency, base)
		}
		if previous[currency] != 0 && previousRate <= 0 {
			return 0, 0, fmt.Errorf("missing or zero %s to %s exchange rate in previous snapshot", currency, base)
		}
		balances += (current[currency] - previous[currency]) * currentRate
		fx += previous[currency] * (currentRate - previousRate)
	}
	return roundFinancialValue(balances), roundFinancialValue(fx), nil
}
