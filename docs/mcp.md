# Finn MCP integration

Finn's MCP server runs locally over standard input and output. The MCP client launches the Finn binary and uses its own model for conversation, image understanding, and tool calls.

## Connect to the demo

In your MCP client, add a local server with the absolute path to the Finn binary as its command. In Bionic, use the local command connection and enter each argument separately.

| Field | Value |
| --- | --- |
| Name | `finn-demo` |
| Command | Absolute path to the `finn` binary |
| Arguments | `mcp`, `--demo`, `--write` |

Finn initializes the demo database on first use. The browser app and MCP can use the same demo database so you can inspect the results in Finn. Start the browser app in demo mode with `finn --demo`. Both commands also accept `--config /absolute/path/to/config.yaml` to select the same custom configuration and database.

To start again with fresh sample data, run `finn --demo-force` with the same configuration. If the demo database is busy, the reset stops and asks you to close the connected clients before retrying. The error includes the process names and PIDs when `lsof` can find them.

Try these requests against the demo data.

1. “Read my July 2026 net worth, the exchange-rate effect, and the recorded Cash Flow for that month.”
2. “Add a 1,250 RUB expense for Demo Market in July 2026, paid from Honey Pot Bank.”
3. Attach a screenshot with dated amounts and currencies. Ask the agent to show the proposed Cash Flow entries and wait for your confirmation before saving. Screenshot input requires a model with image input and tool calling.
4. “Exchange 150 EUR from Cash to RUB in Acorn Vault at 91.2 in July 2026. Show me the journal entry before saving.”

## Connect to your own database

Run Finn normally at least once to initialize your database. Configure the MCP client with the same Finn binary and the argument `mcp`. This opens the database read-only. Add `--write` to preview and add Cash Flow entries. Snapshots are read-only in both modes. Use the Cash Flow page in Finn to edit or remove saved movements.

## Anonymize account names

By default, MCP shows real account names, counterparties, categories and Cash Flow comments. To use aliases, hide comments and restrict Cash Flow details to one month per request, enable anonymization in your Finn configuration file and restart the MCP connection.

```yaml
mcp:
  anonymize_account_names: true
```

Only the configuration file controls anonymization. The setting applies to every client using that file, both with `finn mcp` and `finn mcp --write`. Remove any old anonymization flags from the client arguments. Older files with `mcp.account_aliases: true` still enable aliases.

If Finn finds a broken configuration file, an unknown option under `mcp` or an invalid anonymization value, the MCP server stops before opening the database. **Without a config file, anonymization defaults to off.** Set `--config /absolute/path/to/config.yaml` in the client to require a particular file.

Use these fields in **Settings** to choose aliases that persist across connections. The lookup tools return aliases when anonymization is on.

| Settings section | Field | Lookup tool | Fields in `prepare_cash_flow` |
| --- | --- | --- | --- |
| Organizations, including archived ones | Anonymized name | `list_accounts` | `account`, `toAccount` |
| Cash Flow → Sources & recipients | MCP alias | `list_counterparties` | `counterparty` |
| Cash Flow → Categories | MCP alias | `list_categories` | `category` |

Choose labels that reveal no private information. Within each list, aliases must be unique and differ from all configured names. Matching ignores capitalization and surrounding spaces.

Leave a field blank for a random alias that lasts for the current connection. Finn also assigns temporary aliases to historical names found in snapshots or journal entries. Look up temporary aliases again after reconnecting or changing the corresponding setting.

- `list_accounts`, `get_snapshot` and `get_cash_flow` use the same account aliases on both sides of transfers.
- Use aliases from the lookup tools, snapshots or journal in `prepare_cash_flow`. To add a new name, configure it in Finn first. Unknown aliases return the row number and a message without repeating the input.
- Finn resolves aliases locally before applying tax defaults and checking duplicates. `add_cash_flow` stores original names. If a mapping used in the draft changes, prepare and approve the batch again.
- Comments stay hidden in journal results, previews and validation issues. A supplied comment still participates in duplicate matching and is saved on confirmation.

**What stays visible** — **Tags remain visible** in balances, journal entries, previews and duplicate hints. Avoid personal details in tags and aliases. The client also sees amounts, currencies, months, taxes and journal IDs. These details can identify a transaction. In anonymous mode, Finn rejects malformed months and currency codes in results. Currency codes use 2–10 Latin letters or digits. Content you give the client directly, including screenshots and text you ask it to save, is outside Finn’s control.

## Tools

| Tool | What it does |
| --- | --- |
| `net_worth_history` | Returns totals and exchange-rate effects for the latest six snapshots or an explicit month range. |
| `get_snapshot` | Returns account names, currencies, amounts and tags for the requested month or the latest snapshot. |
| `list_accounts` | Lists account names or aliases and their latest known currencies and tags. Accepts an optional currency filter. |
| `list_counterparties` | Lists aliases for configured sources and recipients. Available when anonymization is on. |
| `list_categories` | Lists aliases for configured Cash Flow categories when anonymization is on. |
| `get_cash_flow` | Returns totals by currency for a month, a range or the full journal. Optional details support filters, sorting and pages of up to 25 entries. |
| `prepare_cash_flow` | Validates a complete batch and previews taxes, amounts and duplicate decisions for each movement. |
| `add_cash_flow` | Adds the approved draft to the journal using its ID. |

The last two tools are available with `--write`. You can record a movement for any month, even if there is no corresponding snapshot.

### Read net worth

The change breakdown compares each snapshot with the preceding saved snapshot. A currency held at the start of a period needs quotes for both months, even if the position was closed. If a quote is missing, Finn keeps the available totals and reports `changeUnavailable` in place of `balanceChange` and `fxChange`. A missing secondary quote produces `secondaryUnavailable`. A missing quote required for the base total is an error.

### Read Cash Flow over a period

Cash Flow records use calendar months. Send `fromMonth` and `toMonth` in `YYYY-MM` format to include both ends of a range. Set `allMonths` for the full journal or omit the period for the latest month with entries.

`earliestMonth` and `latestMonth` report the first and last months with any records across the full journal, even when the selected period has no entries. Months between those bounds may be empty.

For totals alone in either mode, use `{"allMonths":true,"includeEntries":false}`. The response contains counts, totals by currency and period information. Finn skips the query for individual entries and omits both `entries` and `nextAfterId`.

With anonymization enabled, **totals are the default**. To read individual entries, set `includeEntries` to `true` for one calendar month. Omitting the period selects the latest month with entries. Finn rejects detail requests for `allMonths` or any range spanning multiple months. This limit applies per request. A client can still request different months separately.

Without anonymization, entries are included by default for any period. In both modes, `limit` controls page size only (1–25, default 25). Use `includeEntries` to choose whether to return entries.

For the five largest recorded expenses in July 2026, use these arguments with `get_cash_flow`.

```json
{"month":"2026-07","includeEntries":true,"kind":"expense","sort":"amount_desc","limit":5}
```

The expense filter excludes internal transfers and currency exchanges. Amount sorting groups entries by currency and orders each group from largest to smallest. Supply `currency` to rank one currency. Totals and counts cover the full filtered selection. To read the next page, pass `nextAfterId` as `afterId` with `includeEntries: true` and the same explicit period, filters and sort.

### Preview a movement

The client reads the request or screenshot and asks the user about unclear values. Use `list_accounts` to look up names, currencies and tags when needed. Custom account names are supported when account aliases are disabled. An omitted tag stays blank. Preparing and saving entries never reads or modifies snapshot balances.

Send 1–50 complete rows in `entries` to `prepare_cash_flow`. Every row needs a month in `YYYY-MM` format, a currency and a positive amount.

- For income or expenses, use `entryType` of `external` (the default), a `counterparty` and a `direction` of `in` or `out`. Enter gross income. Omitting `taxRate` uses the configured rate for that source, falling back to zero. An explicit zero overrides the default. Check the resulting `taxRate` and `incomeTax` in the preview.
- For a transfer, specify `entryType` of `transfer`, both accounts, both currencies and both amounts. Use `exchange` for a currency conversion, including trades within one wallet. Finn saves each conversion as one transfer. Supply the actual `toAmount` or use `exchangeRate` for units received per unit sent. Put linked trades in the same batch.

With anonymization off, this exchange previews a receipt of 644.70 RUB. When it is on, use account aliases from `list_accounts` instead of the demo names.

```json
{
  "entries": [
    {
      "month": "2026-07", "entryType": "exchange",
      "account": "Cash", "currency": "EUR", "amount": 7,
      "toAccount": "Acorn Vault", "toCurrency": "RUB", "exchangeRate": 92.1
    }
  ]
}
```

### Confirm and save

1. For `needs_clarification`, resolve the numbered `issues` with the user. Send the full corrected batch again. Each new preview replaces the pending one in that session. Only a ready preview receives a `draftId`, valid for one hour in the same session.
2. Check each row’s `action` (`add` or `skip`). A `match` identifies an existing `entryId` or a one-based `previousRow`. Exact repeats are skipped. If all rows repeat, the status is `duplicate`. For a genuinely separate identical purchase, ask the user first and resubmit with `allowDuplicate` set to true on that row only. A match marked `differentTags` shows the other tags for review and keeps both movements.
3. For `preview`, show the proposed amounts, taxes, accounts and repeated rows. Wait for explicit approval, then call `add_cash_flow` with only the approved `draftId`. Finn rechecks matches within the write transaction. If they changed, prepare and confirm a fresh preview.
4. A successful save returns `saved_to_journal` and the new `entryIds`. If the response is lost or the status is `unknown`, retry the same ID. Finn saves a receipt with the entries, so a retry after reconnecting can retrieve the original result.

[Back to the README](../README.md)
