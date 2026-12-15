package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"path/filepath"
	"sync"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/spf13/cobra"
)

func newMCPCommand(appOpts *appOptions) *cobra.Command {
	var opts mcpOptions
	cmd := &cobra.Command{
		Use:   "mcp",
		Short: "Serve Finn tools to an MCP client over standard input and output",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			cfg := LoadConfig(appOpts.configPath)
			opts.anonymizeAccountNames = cfg.MCP.AnonymizeAccountNames
			db, err := openMCPDatabase(cmd.Context(), cfg, opts.demo, opts.write)
			if err != nil {
				return err
			}
			defer db.Close()
			return newMCPServer(db, opts).Run(cmd.Context(), &mcp.StdioTransport{})
		},
	}
	cmd.Flags().BoolVar(&opts.demo, "demo", false, "Use the isolated demo database")
	cmd.Flags().BoolVar(&opts.write, "write", false, "Enable adding Cash Flow journal entries")
	return cmd
}

func openMCPDatabase(ctx context.Context, cfg *Config, demo, write bool) (*sql.DB, error) {
	var path string
	var err error
	if demo {
		path, err = isolatedDemoDatabasePath(cfg)
	} else {
		path, err = filepath.Abs(activeDatabasePath(cfg, false))
	}
	if err != nil {
		return nil, err
	}
	if demo {
		db := initDB(cfg, true)
		if err := db.Close(); err != nil {
			return nil, err
		}
	}

	mode := "ro"
	if write {
		mode = "rw"
	}
	uriPath := filepath.ToSlash(path)
	if uriPath[0] != '/' {
		uriPath = "/" + uriPath
	}
	dsn := url.URL{
		Scheme:   "file",
		Path:     uriPath,
		RawQuery: url.Values{"mode": {mode}, "_pragma": {"busy_timeout(5000)"}}.Encode(),
	}
	db, err := sql.Open("sqlite3", dsn.String())
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if err := db.PingContext(ctx); err != nil {
		db.Close()
		return nil, fmt.Errorf("open Finn database %q: %w", path, err)
	}
	if write {
		if _, err := runMigrations(db); err != nil {
			db.Close()
			return nil, fmt.Errorf("migrate Finn database in %q: %w", path, err)
		}
	}
	return db, nil
}

type settingsReader interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

func readMasterData(ctx context.Context, db settingsReader, target any) error {
	var raw string
	err := db.QueryRowContext(ctx, "SELECT value FROM settings WHERE key = 'master_data'").Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	return json.Unmarshal([]byte(raw), target)
}

type mcpOptions struct {
	demo, write, anonymizeAccountNames bool
}

type finnMCP struct {
	aliases *mcpAliases
	db      *sql.DB
	mu      sync.Mutex
	drafts  map[*mcp.ServerSession]cashFlowDraft
}

func newMCPServer(db *sql.DB, opts mcpOptions) *mcp.Server {
	name := "finn"
	dataset := "This server is connected to the user's Finn database."
	if opts.demo {
		name = "finn-demo"
		dataset = "This server is connected to Finn's fictional demo database."
	}
	instructions := dataset + " Snapshots are read-only."
	flowDescription := "Read Cash Flow totals and journal entries for a month, a fromMonth/toMonth range, or allMonths. Set includeEntries=false for totals alone."
	finn := &finnMCP{db: db, drafts: make(map[*mcp.ServerSession]cashFlowDraft)}
	if opts.anonymizeAccountNames {
		finn.aliases = &mcpAliases{accounts: newAutomaticAliases("Account"), counterparties: newAutomaticAliases("Counterparty")}
		instructions += " Anonymization is on. Use only aliases from list_accounts for account and toAccount and from list_counterparties or journal entries for counterparty. Comments are hidden in responses. Amounts, categories and tags remain visible."
		flowDescription = "Read Cash Flow totals for a month, a fromMonth/toMonth range, or allMonths. Only request details with includeEntries=true for a single month when needed. Omit the period for the latest month."
	}
	if opts.write {
		instructions += " Clarify missing or uncertain values with the user before calling prepare_cash_flow. Show the preview, including taxes and repeats, and get explicit approval before calling add_cash_flow."
	}
	server := mcp.NewServer(&mcp.Implementation{Name: name, Version: version}, &mcp.ServerOptions{Instructions: instructions})
	closedWorld := false
	readOnly := &mcp.ToolAnnotations{ReadOnlyHint: true, OpenWorldHint: &closedWorld}
	mcp.AddTool(server, &mcp.Tool{
		Name: "net_worth_history", Description: "Monthly net worth in Finn's configured base and secondary currencies. Shows the last six snapshots by default. Report missing exchange rates when the change breakdown or secondary total is unavailable.",
		Annotations: readOnly,
	}, finn.netWorthHistory)
	mcp.AddTool(server, &mcp.Tool{
		Name: "get_snapshot", Description: "Read the balances of one saved snapshot. Omit month to read the latest.",
		Annotations: readOnly,
	}, finn.getSnapshot)
	mcp.AddTool(server, &mcp.Tool{
		Name: "list_accounts", Description: "List configured account names with currencies and tags from the latest snapshot. Optionally filter by currency. Ask the user about ambiguous names.",
		Annotations: readOnly,
	}, finn.listAccounts)
	if opts.anonymizeAccountNames {
		mcp.AddTool(server, &mcp.Tool{
			Name: "list_counterparties", Description: "List aliases for configured Cash Flow sources and recipients. Ask the user which alias to use if unclear.",
			Annotations: readOnly,
		}, finn.listCounterparties)
	}
	mcp.AddTool(server, &mcp.Tool{
		Name: "get_cash_flow", Description: flowDescription + " For top expenses use includeEntries=true, kind=expense and sort=amount_desc within a currency.",
		Annotations: readOnly,
	}, finn.getCashFlow)
	if opts.write {
		mcp.AddTool(server, &mcp.Tool{
			Name: "prepare_cash_flow", Description: "Validate 1–50 complete journal entries and check for repeats. Use one exchange per currency or crypto trade. Resend the full batch after corrections. Each call replaces the pending preview in this session.",
			Annotations: readOnly,
		}, finn.prepareCashFlow)
		mcp.AddTool(server, &mcp.Tool{
			Name: "add_cash_flow", Description: "Save the approved preview to Cash Flow by draftId. Report success only for saved_to_journal with entry IDs. If the result is unknown, retry with the same draftId.",
			Annotations: &mcp.ToolAnnotations{IdempotentHint: true, OpenWorldHint: &closedWorld},
		}, finn.addCashFlow)
	}
	return server
}
