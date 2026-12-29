# Usage Guide

## Getting started

* **Choose your currencies:** Configure your base currency before adding the first historical snapshot so Finn can correctly store and lock historical exchange rates.
* **Add a snapshot:** Select **New Snapshot**. You can copy balances from the previous month, and Finn saves an in-progress draft in the background.
* **Isolate chart series:** Double-click an item in a chart legend to isolate an organization, currency, or asset tag. Single-click it to toggle visibility.
* **Use Cash Flow only if you need it:** The journal is disabled by default and is not required for snapshot-based net worth tracking. See the [Cash Flow guide](cash-flow.md) if you want to record movements.

## Organization directory

Finn assigns each organization one numeric ID. Renaming it in **Settings** updates the displayed name
in every snapshot. The historical country, balances, tags and monthly notes stay in their original
months. A newly copied snapshot uses the current country. You can still group several deposits into
one balance or split them across multiple rows.

If a rename affects Cash Flow, Finn shows the number of affected entries before saving. Confirming
updates exact matches on both sides of transfers in the same transaction as the rename.
Counterparties and unrelated free-text accounts stay unchanged. Resolve conflicting account names
before trying the rename again.

### Upgrading an existing database

Quit older Finn processes and MCP clients before upgrading. The app and write-enabled MCP apply
migration 009 automatically. Read-only MCP can read an older primary database without upgrading it.

> **Upgrade by March 21, 2027.** If your database uses a schema older than 009, open it with
> the current version of Finn and create a new backup after conversion. The first release
> after the deadline will drop automatic conversion. Databases on 009 or later need no action.

Finn matches organizations by name, ignoring case and surrounding whitespace. Different UUIDs in
different months can refer to the same organization. Settings supplies the display name. Organizations
found only in history are archived. The migration leaves Cash Flow entries unchanged.

If a name is missing, occurs twice in Settings or in one month, or a UUID was reused for different
names, Finn stops and reports the conflict. Correct the affected records in the previous version
before retrying the upgrade. After a successful upgrade, use the updated Finn version for all writes.

Before conversion Finn makes a verified local SQLite copy named
`<database>.before-organizations-<suffix>.db` beside the original. This is a **raw database** even
if scheduled backups use encryption. Keep it private. If you need to roll back, stop Finn and use
[backup restore](backups.md) with this copy and the previous Finn version. Opening the restored
database with the new app starts the upgrade again.

Finn keeps local drafts for 90 days in the browser, separately for each database file and
demo mode. Moving or renaming the file changes which drafts appear. Each [backup restore](backups.md)
gives the database a new identifier, so previous drafts stay hidden even at the same file path.
Save your drafts before moving the file or restoring a backup.

To recover a draft made before Finn tracked its database, open the intended database and
choose **Import older draft** on the dashboard, then **Continue**. Import is disabled in
demo mode. Finn matches older drafts by organization name, even if they already contain numeric
IDs. Select the organization manually for unresolved rows. If you reopen an updated draft,
**Restore pre-upgrade draft** brings back the original until you save or discard the draft.
Check the saved snapshot before replacing a month whose revision changed during the upgrade.

## Local HTTP API

Finn binds each browser tab to the database it opened. After switching databases or restoring a
backup, reload the tab before editing. If you have unsaved changes, copy them somewhere safe first.

For direct API calls, read `databaseScope` from `GET /api/settings` and send it as the
`X-Finn-Database` header on every `POST`, `PUT`, `PATCH` and `DELETE`. A missing or stale
header on these requests returns HTTP 412. Check which database is open before retrying.

## Screenshots

### Overview

![Finn overview](media/overview.jpg)

### History and advanced analytics

![Finn history and analytics](media/history.jpg)

[Back to the README](../README.md)
