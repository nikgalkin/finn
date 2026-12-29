package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"path/filepath"
	"regexp"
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
			cfg, err := loadConfig(appOpts.configPath, true)
			if err != nil {
				return err
			}
			opts.anonymizeAccountNames = cfg.MCP.AnonymizeAccountNames
			db, err := openMCPDatabase(cmd.Context(), cfg, opts.demo, opts.write)
			if err != nil {
				if opts.anonymizeAccountNames {
					return errors.New("cannot open the Finn database. Check the configured path and permissions in Finn")
				}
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
		// Use the path already checked for isolation, without logging it to the client.
		db := initDatabaseAt(path, true)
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

func readMasterData(ctx context.Context, db settingsReader, target any) error {
	var raw string
	err := db.QueryRowContext(ctx, "SELECT value FROM settings WHERE key = 'master_data'").Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		raw = "{}"
	} else if err != nil {
		return err
	}
	if err := json.Unmarshal([]byte(raw), target); err != nil {
		return err
	}
	// Read-only MCP can connect to a legacy database before the app upgrades it.
	var settings *organizationSettings
	switch v := target.(type) {
	case *organizationSettings:
		settings = v
	case *mcpSettings:
		settings = &v.organizationSettings
	default:
		return nil
	}
	if settings.Organizations != nil {
		return nil
	}
	var available bool
	if err := db.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='organizations')").Scan(&available); err != nil || !available {
		return err
	}
	settings.Organizations, err = loadDirectory(ctx, db)
	return err
}

type mcpOptions struct {
	demo, write, anonymizeAccountNames bool
}

type finnMCP struct {
	db        *sql.DB
	anonymize bool
	mu        sync.Mutex
	sessions  map[*mcp.ServerSession]*mcpSession
}

type mcpSession struct {
	aliases *mcpAliases
	mu      sync.Mutex
	draft   cashFlowDraft
}

// A server may have several clients. Only saved aliases and receipts are shared.
func (f *finnMCP) session(owner *mcp.ServerSession) *mcpSession {
	f.mu.Lock()
	defer f.mu.Unlock()
	if s := f.sessions[owner]; s != nil {
		return s
	}
	s := &mcpSession{}
	if f.anonymize {
		s.aliases = &mcpAliases{
			accounts: newAutomaticAliases("Account"), counterparties: newAutomaticAliases("Counterparty"),
			categories: newAutomaticAliases("Category"),
		}
	}
	f.sessions[owner] = s
	go func() {
		_ = owner.Wait()
		f.mu.Lock()
		delete(f.sessions, owner)
		f.mu.Unlock()
	}()
	return s
}

// Only explicitly public validation errors may cross the anonymized boundary.
// SDK argument errors and database errors can contain the offending values.
type mcpPublicError string

func (e mcpPublicError) Error() string { return string(e) }

// Months and currency codes are public. Reject free text in those fields, even
// in older data that did not go through the settings editor.
var mcpCurrencyCode = regexp.MustCompile(`^[A-Za-z0-9]{2,10}$`)

const (
	invalidMCPCurrency = mcpPublicError("Invalid currency code. Use 2–10 Latin letters or digits.")
	invalidMCPMonth    = mcpPublicError("Invalid stored month. Check the data in Finn.")
)

func maskMCPToolErrors(next mcp.MethodHandler) mcp.MethodHandler {
	return func(ctx context.Context, method string, req mcp.Request) (mcp.Result, error) {
		result, err := next(ctx, method, req)
		if method != "tools/call" {
			return result, err
		}
		if call, ok := result.(*mcp.CallToolResult); ok && call != nil && err == nil {
			err = call.GetError()
		}
		if _, safe := err.(mcpPublicError); err == nil || safe {
			return result, nil
		}
		var failure mcp.CallToolResult
		failure.SetError(errors.New("Finn could not complete the request. Check the arguments and local data."))
		return &failure, nil
	}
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
	finn := &finnMCP{db: db, anonymize: opts.anonymizeAccountNames, sessions: make(map[*mcp.ServerSession]*mcpSession)}
	if opts.anonymizeAccountNames {
		instructions += " Anonymization is on. Use only aliases from list_accounts for account and toAccount, list_counterparties for counterparty and list_categories for category. Aliases in snapshots and journal entries also work in this session. Comments are hidden. Tags, amounts and currencies remain visible."
		flowDescription = "Read Cash Flow totals for a month, a fromMonth/toMonth range, or allMonths. Only request details with includeEntries=true for a single month when needed. Omit the period for the latest month."
	}
	if opts.write {
		instructions += " Clarify missing or uncertain values with the user before calling prepare_cash_flow. Show the preview, including taxes and repeats, and get explicit approval before calling add_cash_flow."
	}
	server := mcp.NewServer(&mcp.Implementation{Name: name, Version: version}, &mcp.ServerOptions{Instructions: instructions})
	if opts.anonymizeAccountNames {
		server.AddReceivingMiddleware(maskMCPToolErrors)
	}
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
		mcp.AddTool(server, &mcp.Tool{
			Name: "list_categories", Description: "List aliases for configured Cash Flow categories. Ask which alias to use if unclear.",
			Annotations: readOnly,
		}, finn.listCategories)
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
