# Tools

**Tools** is a side pocket in Finn for occasional utilities that act on your data directly. Open it
from the **⋯** menu in the header, or press <kbd>T</kbd>. Each tool is a tile; clicking one opens it
in a modal.

The **Data tools** group includes **Data Health**, **Backup Inspector**, **Export Center**, and the
**SQL editor**. The **Financial** group includes **Growth & Goal Planner**, **Portfolio Rebalancer**,
**Return Calculator**, **FX Deal Comparator**, **Average Purchase Price**, and **Deposit Comparator**.

## Data Health

Data Health performs a read-only scan of the data Finn relies on. It does not normalize or repair
anything automatically. Findings are grouped by area, with an occurrence count and up to five
concrete examples, so a large historical issue does not turn into hundreds of repeated messages.

The scan checks:

* snapshot JSON structure, month format, and non-negative editing duration;
* organizations, stable IDs, balances, numeric amounts, and required exchange rates;
* currencies and tags that are present in historical data but no longer configured;
* invalid or non-positive exchange rates;
* Cash Flow row types, directions, amounts, tax rates, tags, currencies, and transfer destinations;
* missing or duplicate numeric organization references and IDs absent from the directory.

Results have three levels: **Healthy**, **Warning**, and **Critical**. Warnings describe data Finn
can still read but that may be surprising in analytics. Critical findings identify malformed or
incomplete records that can break a screen or a calculation. Press **Run again** after making a fix
to refresh the report.

## Backup Inspector

Backup Inspector shows the backup configuration Finn is actually using and the restore points found
in every configured target. It displays whether backups are enabled, whether files are encrypted,
the schedule, retention, file size and modification time, and the current database fingerprint.
A restore point whose filename fingerprint matches the current database is marked **current**.

Press **Verify** on a file to decrypt it when necessary, run SQLite's full integrity check, calculate
its logical fingerprint, and compare that fingerprint with the filename. Verification never opens
the backup as the live database and never changes it.

**Create restore point** runs the same multi-target backup job used by the scheduler and by protected
SQL writes. When `only_if_changed` is enabled, Finn reports that the existing restore point is
already current instead of writing a duplicate. Creation is unavailable when backups are disabled,
no targets are configured, or Finn is running in demo mode.

The inspector deliberately does not include a **Restore** button. Restoring replaces the live
database and remains an explicit command-line operation described in
[Backups and recovery](backups.md).

## Export Center

Export Center downloads a selected month range without changing the database. Choose which sections
to include: snapshots, settings, and/or Cash Flow.

* **Portable JSON** is one typed document with format and Finn version metadata. Snapshot and
  settings JSON is embedded as data rather than escaped strings, which makes it suitable for
  migrations and scripts.
* **CSV bundle** is a ZIP containing a manifest plus separate files for snapshots, organizations,
  balances, exchange rates, and Cash Flow. Settings remain JSON inside the bundle because their
  nested structure does not map cleanly to one spreadsheet table.

The month range applies to snapshots and Cash Flow; settings are global and are included whole when
selected. CSV files use standard quoting, so comments containing commas or line breaks remain valid.

## SQL editor

Sometimes a value needs a quick fix and walking through the UI is slower than saying what you mean.
The SQL editor is for those moments — it is not a database administration console.

* **Table hints:** the sidebar lists every table with its row count and columns. Click a column to
  insert its name, or use the shortcut under each table to start a `SELECT`.
* **Autocompletion:** tables and columns complete as you type, including after a `table.` prefix.
* **Dry run first:** the default action runs your statements inside a transaction, reports what
  would change, then rolls back. Nothing is saved until you press **Apply**. Editing the SQL after
  a dry run removes that apply prompt until the new text has been checked too.
* **Statement builder:** click any result cell to compose an `UPDATE` for it, condition included —
  see below. JSON cells open a collapsible tree instead of showing a wall of text.
* **Drafts and history:** whatever is in the editor survives closing the modal, and applied queries
  are kept in **History**.

The inspector panel stays open while you run queries, so you can iterate on a statement without
losing your place. When the result includes the source table's primary key, it follows that exact
row even if the result order changes. If the row disappears — or the result does not carry enough
identity to follow it safely — the panel keeps what it had and says the values are from an earlier
result instead of guessing by row position.

Read-only queries show their rows and nothing else. The dry-run and applied banners appear only when
a statement could actually change data.

### Building a statement from a result cell

Click any cell in a result table and a panel opens on the right that writes the `UPDATE` for you.
It knows which table and column the cell came from, even through aliases, joins and CTEs, because
SQLite reports that for every result column. Computed columns such as `count(*)` belong to no table,
so the panel says so instead of guessing.

The panel gives you:

* **Set to** — pre-filled with the value currently stored, so you edit the new value rather than
  typing the whole statement.
* **Where** — a column, an operator and its operands. The condition starts on the row you clicked,
  using a primary key when the result carries one. **Alt-click** a cell instead to start the
  condition on *that* column, which is the quicker route to a range.
* A live preview of the statement, and **Insert statement** to drop it into the editor on its own
  line.

Nothing is executed by the panel. The statement lands in the editor, where the usual dry run tells
you how many rows it would touch before you commit anything.

#### Ranges and other conditions

The operator list covers `=`, `<>`, `>`, `>=`, `<`, `<=`, `BETWEEN`, `IN`, `LIKE`, `IS NULL` and
`IS NOT NULL`. Choosing **BETWEEN** pre-fills the bounds with the lowest and highest values the
result already shows for that column, so a query returning six months turns into a range over
exactly those months:

```sql
UPDATE snapshots
SET duration_seconds = 300
WHERE month BETWEEN '2026-02' AND '2026-07';
```

`IN` takes a comma-separated list. Numbers stay unquoted so comparisons work numerically, text is
quoted and escaped, and a bare `NULL` becomes the keyword. Text you quote yourself is passed through
untouched when you want manual control.

An unfinished condition never produces a bare `UPDATE`: the preview shows
`WHERE /* add a condition */` rather than a statement that would rewrite the whole table.

### Working with JSON

`snapshots.data` and `settings.value` hold JSON, which is painful to read as one long line and
error-prone to edit by hand. Selecting a JSON cell adds a tree to the same panel:

* Browse the value, expanding only the parts you care about.
* Click any node to target it. The path is shown, for example `$.organizations[0].country`, with keys
  quoted where SQLite needs it.
* The builder then writes a `json_set` assignment instead of a plain one, and **`json_extract`**
  is offered as a second action for use in a `SELECT`.

```sql
UPDATE snapshots
SET data = json_set(data, '$.organizations[0].country', 'RUS')
WHERE month = '2026-07';
```

Picking a whole object or array works too. Its replacement is wrapped in `json()`, which matters:
without it SQLite would store the value as a quoted string rather than as nested JSON.

```sql
UPDATE snapshots
SET data = json_set(data, '$.rates', json('{"USD":80,"EUR":88.6,"RUB":1}'))
WHERE month = '2026-07';
```

#### Conditions on JSON

The **Where** section has a second mode for JSON columns: instead of comparing a table column, it
compares a value inside the document. Pick a node in the tree and press **Use in Where**, or type a
path yourself.

A fixed path compares one position:

```sql
WHERE json_extract(data, '$.rates.USD') > 80
```

That is rarely what you want for arrays. An organization sits at whatever index it happens to
occupy, and that index differs between snapshots — so `$.organizations[0].id` matches only the rows
where it landed first. Tick **Match any element of the array** and the condition scans the whole
array instead:

```sql
UPDATE snapshots
SET data = json_set(data, '$.organizations[0].country', 'RUS')
WHERE EXISTS (
  SELECT 1 FROM json_each(data, '$.organizations')
  WHERE json_extract(value, '$.id') = 1
);
```

The demo's Lazy Otter Capital has numeric ID `3`. Matching `$.organizations[0].id = 3` finds
zero rows. Searching all elements finds it in all fourteen snapshots. The box is ticked
automatically when the path contains an array index. Use an unquoted number for the ID.

#### Updating the matching element, not a fixed index

By default the `SET` side writes to the literal path you picked, `$.organizations[0].country` — so
scanning chooses *which rows* to touch, but always changes the element sitting at index 0. That is
usually not what you want, since the organization occupies a different index in different snapshots.

Tick **Update every matching element, not just this index** and the array is rebuilt instead, with
the same test deciding which elements change:

```sql
UPDATE snapshots
SET data = json_set(data, '$.organizations',
  (SELECT json_group_array(
     CASE WHEN json_extract(value, '$.id') = 1
          THEN json_set(value, '$.country', 'RUS')
          ELSE value END)
   FROM json_each(data, '$.organizations')))
WHERE EXISTS (SELECT 1 FROM json_each(data, '$.organizations')
              WHERE json_extract(value, '$.id') = 1);
```

Elements that do not match pass through untouched, and matching elements keep every other field —
only the one you targeted changes. If the same id appears more than once in an array, all of its
occurrences are updated.

The option needs the `SET` path and the condition to sit in the same array, so set the condition
first: select the identifying node (`id`), press **Use in Where**, then select the node you want to
change (`name`). Until both line up the checkbox stays disabled and explains what is missing.

> [!NOTE]
> The `WHERE EXISTS` is still worth keeping even though the rebuild is harmless for non-matching
> rows. Without it every row is rewritten, and the dry run reports the whole table rather than the
> rows you actually care about.

> [!TIP]
> Elements are passed through as bare `value`. Wrapping them in `json(value)` looks tidier and is a
> common suggestion, but it fails with *malformed JSON* on arrays of plain strings — such as the
> balance tag lists in this schema.

### Shortcuts

The keyboard button in the editor's header lists these in place, with the modifier shown for your
platform.

| Shortcut | Action |
| --- | --- |
| <kbd>⌘</kbd>/<kbd>Ctrl</kbd> + <kbd>Enter</kbd> | Dry run |
| <kbd>⌘</kbd>/<kbd>Ctrl</kbd> + <kbd>Shift</kbd> + <kbd>Enter</kbd> | Apply and commit |
| <kbd>Ctrl</kbd> + <kbd>Space</kbd> | Suggest tables and columns |
| <kbd>⌘</kbd>/<kbd>Ctrl</kbd> + <kbd>/</kbd> | Comment or uncomment the selection |
| <kbd>⌘</kbd>/<kbd>Ctrl</kbd> + <kbd>F</kbd> | Find in the editor |
| <kbd>⌘</kbd>/<kbd>Ctrl</kbd> + <kbd>Z</kbd> | Undo, with <kbd>Shift</kbd> to redo |
| Click a result cell | Build an `UPDATE` from it |
| <kbd>Alt</kbd> + click | Same, but condition on that column instead of the key |
| <kbd>Esc</kbd> | Close the editor |

### What it is allowed to do

The editor may **read anything** and **change rows in tables that already exist**. That is the whole
scope. Everything else is refused:

| Allowed | Refused |
| --- | --- |
| `SELECT`, `WITH … SELECT`, `EXPLAIN` | `CREATE`, `DROP`, `ALTER` (tables, indexes, views, triggers) |
| `INSERT`, `UPDATE`, `DELETE`, `REPLACE` | `ATTACH`, `DETACH`, `PRAGMA`, `VACUUM`, `REINDEX`, `ANALYZE` |
| Reading `schema_migrations` | Writing to `schema_migrations` or any `sqlite_*` table |
| SQLite's JSON functions (`json_set`, `json_extract`, …) | `load_extension`, `readfile`, `writefile` |

This is enforced by SQLite's own [authorizer callback][authorizer], which runs while each statement
is compiled. It cannot be worked around by hiding a statement behind a comment, a chained statement,
or a subquery — the check happens inside the database engine, not by inspecting the text.

A second check rejects statements by their leading keyword before they ever reach SQLite. It catches
the few commands the authorizer is not consulted about (a bare `VACUUM`, `REINDEX` or `ANALYZE`) and
produces a clearer message than SQLite's terse refusal.

### Safety behaviour

* **Everything runs in a transaction.** A batch is all-or-nothing: if the third statement fails, the
  first two are rolled back too.
* **A restore point is created before the first write** of each run, using your configured
  [backup targets](backups.md). If every target fails, nothing is applied and you are offered the
  choice to continue without one. Backups must be enabled in `config.yaml` for this to happen; in
  `--demo` mode it is skipped. After an apply, the editor header keeps the restore-point status
  visible, including partial-target warnings or an explicit backup bypass.
* **Results are capped** at 500 rows per statement, and a statement is cancelled after 15 seconds.
* **Local only.** The endpoints refuse any request that does not come from the loopback interface
  with a local `Origin`, so no page you happen to have open elsewhere in the browser can reach them.

> [!NOTE]
> `schema_migrations` is deliberately read-only: it records which migrations have run, and editing it
> can stop Finn from starting. If you ever genuinely need to change it, use the `sqlite3` CLI against
> the database file.

### Recipes

Statements you would rather write by hand. Snapshot payloads are JSON, so SQLite's JSON functions do
most of the work.

Inspect each month's organization names and historical countries. For renames, use **Settings → Organizations**
to keep both sides of Cash Flow transfers in sync.

```sql
SELECT s.month, o.id, o.name, json_extract(item.value, '$.country') AS country
FROM snapshots AS s
JOIN json_each(s.data, '$.organizations') AS item
LEFT JOIN organizations AS o ON o.id = json_extract(item.value, '$.id')
ORDER BY s.month, CAST(item.key AS INTEGER);
```

Inspect the exchange rates stored in one snapshot:

```sql
SELECT month, json_extract(data, '$.rates') AS rates
FROM snapshots
ORDER BY month DESC
LIMIT 6;
```

Fix a single mistyped cash flow amount:

```sql
UPDATE flow_entries SET amount = 1250.00 WHERE id = 42;
```

Always dry run first and read the row count before applying — `WHERE` clauses are easy to get wrong.

[authorizer]: https://sqlite.org/c3ref/set_authorizer.html

## Financial

The calculators prefill inputs from your snapshots and, where applicable, Cash Flow. Their inputs
reset when you close the modal. The snapshot buttons reload defaults after you have changed them.

The Rebalancer, Return Calculator and Deposit Comparator each carry a collapsed **How to use it**
panel holding the same steps described below. Expand it from its header and it stays expanded for
that calculator, per browser.

Amount fields accept expressions and shortcuts (`1,5m + 200k`), same as everywhere else in Finn. A
line under a field always says where its value came from — a snapshot month, a fetched rate, or your
own edit; what a field *means* lives behind the **?** next to its label.

### Growth & Goal Planner

Two directions of the same compound-growth model, switched with **Forecast** / **Goal**.

* **Forecast** takes a starting capital, a monthly contribution, an expected return and a horizon,
  and reports what you end up with.
* **Goal** takes a target instead of a contribution and solves for the monthly contribution that
  reaches it.

Starting capital defaults to your whole portfolio valued in the chosen currency, or to just the
holdings already in that currency — the toggle picks which. Contributions land at the end of each
month and growth compounds monthly. The **In today's money** figure discounts the result by the
inflation you entered. Taxes and fees are not modelled here; use the Deposit Comparator when tax
matters.

### Portfolio Rebalancer

Turns an allocation you *want* into the trades that get you there.

1. Choose a grouping. Rows are filled from the latest snapshot, either by **organization** or by
   **currency**. Tags are deliberately not offered: one balance can carry several tags, so the
   shares would not add up. **Target** starts equal to your current allocation, which means the
   suggestions are empty until you change something — that is the expected starting point, not a
   bug.
2. Set the targets. Three buttons do the arithmetic: **Match current** writes today's shares,
   **Equal split** divides evenly, and **Scale to 100%** keeps the proportions you typed and
   rescales them. The bar above the table always shows the running total, and warns while it is not
   100%.
3. Optionally enter **new cash to invest**. With **Buy only** ticked, that cash is spread across the
   underweight rows in proportion to what each one is short, and nothing is ever recommended for
   sale; anything that does not fit shows up as **Cash left over**.
4. Read the trades. **Largest drift** is the biggest gap between a current and a target share, in
   percentage points — the quickest measure of how far the portfolio has wandered.

### Return Calculator

Answers "what annual return did I actually earn", accounting for money moving in and out mid-period.
A plain start-to-end percentage cannot do that: adding a large deposit shortly before the end
inflates the final value without earning anything.

Each row is one movement of money on the day it happened, and its **row type** decides how it enters
the maths, so amounts are always typed as positive numbers:

| Row type | Meaning |
| --- | --- |
| Opening value | What the portfolio was worth at the start of the period |
| Money in | A deposit or purchase you funded |
| Money out | A withdrawal |
| Final value | What the portfolio is worth at the end |

Growth inside the portfolio is never a row — that is the unknown being solved for.

Defaults come from your two most recent snapshots plus every non-transfer Cash Flow entry between
them, converted to the chosen currency, with incoming amounts already net of their tax rate.

The headline result is **XIRR**, the annual rate that makes those dated amounts add up to the final
value. **Total over the period** is the same profit expressed against everything you put in, without
annualising, which is the more honest number when the period is far from a year.

### FX Deal Comparator

Compares two exchange quotes over the same trade. Enter the amount you want to spend — or switch to
**Receive** to fix the amount you need and compare what each offer costs — then a rate and a fee
percentage per offer.

The quote direction follows whichever way reads naturally for the pair, so you enter "how much 1 USD
costs in RUB" rather than a fraction. **Fetch Latest** pulls a live rate into Offer A;
**Reset to reference** goes back to the rate stored in your snapshot. The comparison strip shows the
effective price of each offer with its fee folded in, which is the number that actually decides the
winner.

### Average Purchase Price

This tool follows purchases through the entire Cash Flow journal, including entries after the
last snapshot. **Remaining units** come from recorded exchanges, transfers and outflows.
Snapshot balances have no effect. If a sale is missing from Cash Flow, those units will still
appear here. You can use the tool without saving a snapshot.

- **Organization** shows assets in one organization. The organization appears when at least one
  current holding includes a purchase made there.
- **Currency** combines one asset across all organizations, including wallets that only received
  transfers. Choose the asset under **Asset currency**.

**Price currency** defaults to **Auto**, which picks the currency you spent the most in for
the selected group across the full Cash Flow history.
For example, **Auto (RUB)** means the table, chart, and P/L use RUB. Pick any currency directly
to keep it fixed as you switch groups.

Finn compares payments in your base currency using the same exchange chains and fallback rates
as the purchase breakdown. USD and USDT count together as USD. Same-currency transfers add no spending.
If you paid in just one currency, Finn can select it without a conversion rate. For mixed payments,
the **Auto only** notice counts payments that Finn could not fully price in your base currency
and skipped when comparing spending. Expand the notice
to see every affected month and currency pair, including missing rates or snapshots. When no purchases
can be compared, **Auto** uses your base currency. Choosing a currency manually bypasses this
comparison. The number of remaining units stays the same in either mode.

Select an asset to see the purchases that still contribute to it. **Original cost** is the full
payment in the selected price currency. **Remaining cost** is the share of that cost attributable
to the remaining units. For example, if you buy 4 units for 200 USD and later sell 1, the row
shows 75% left, an original cost of 200 USD and a remaining cost of 150 USD.

Expenses and sales reduce all earlier purchases of the asset in that account proportionally.
Same-currency transfers carry the cost of the units received to the destination. A transfer fee
reduces the units and cost. The **Currency** view combines the portions held in different accounts
and counts each original purchase once.

#### Exchanges through another currency

Record each exchange separately in Cash Flow, in the order it happened. Finn processes months
chronologically and entries within a month in ascending entry ID order. The next exchange must
spend from the account that received the intermediate currency. If you moved it to a different
account, record that transfer as well.

For example, you buy 100 USDT for 1,200,000 UZS and another 200 USDT for 2,700,000 UZS.
The account now holds 300 USDT at a weighted average of 13,000 UZS per USDT. If you spend
80 USDT on BTC, the purchase costs 1,040,000 UZS in the UZS view and 80 USD in the USD
view. The remaining 220 USDT keep the same average. A later purchase changes the average
for future exchanges only.

Finn uses the following order for each exchange.

1. When the payment matches the selected price currency, Finn uses the recorded amount.
   For purchase costs, 1 USDT counts as 1 USD.
2. Otherwise, **Weighted average** carries the cost of the units spent from that account.
   This works through multiple exchanges, including across months.
3. **Snapshot** converts only the part with no known cost, using the rate for the month of
   that exchange. When both sources contribute, the row shows the amount and rate for each.

If neither source covers the entire payment, Finn still shows all received units. Only the
proportion with a known cost contributes to the average, chart purchase price and unrealized P/L.
A dash means no cost is available. A single UZS to BTC entry cannot recover an unrecorded USDT
amount. Record both exchanges to preserve the intermediate payment.

#### Comparing rates

Under **Rate source**, switch from **Snapshot** (or **Manual** without snapshots) to **Latest** to fetch current rates.
Select **Latest** again to refresh them. You can also type a rate directly in the
**Comparison rate** column. Follow the currency order shown in the row. For example, if the row
shows 1 USD in UZS, enter the number of UZS per dollar. The rate field accepts the same
expressions as other amount fields. Type `12k + 500` and press Enter to get `12 500`.
The percentage and unrealized P/L update as you type. Editing a rate for an asset with a recorded
purchase price also switches the chart to that asset.

The chart shows a fetched or custom rate as a separate **Latest** or **Custom** point on the right.
A dashed line connects it to the last month on the chart when that month has a snapshot rate. The average purchase
price and all recorded rates stay unchanged. Resetting to the snapshot removes the extra point.

**Latest** keeps custom rates and uses snapshot rates for missing quotes when available.
Click the × beside **Custom** to remove one override. Select **Snapshot** or **Manual** to clear all overrides
and discard fetched rates, even during a refresh. Changing the grouping, selection, or price
currency also resets the comparison, as does closing the tool.

Each month in the breakdown links to Cash Flow. Changing the price currency keeps the breakdown
open. Opening or closing a breakdown for an asset without a recorded purchase price keeps
the current chart visible. Hover over a purchase marker to see the amount acquired and the total
spent in the selected price currency for that month.

### Deposit Comparator

Weighs two deposits against each other when they differ in currency, rate, compounding or tax — the
"is a 16% rouble deposit better than a 4% dollar one" question.

Both offers receive **the same amount**, so nothing wins on size. A deposit in another currency is
bought at the snapshot rate, earns interest in its own currency, and is sold back at the **rate at
maturity** you specify; every result is then stated in the comparison currency.

Per offer you set:

* **Annual rate** and how often **interest is added to the balance** — daily, monthly, quarterly,
  annually, or once at maturity as simple interest.
* **Tax on interest** and a **tax-free interest** amount. Tax applies once, at the end, to interest
  above the tax-free amount, so setting the allowance to zero gives a plain flat tax.
* **Maturity rate**, which starts unchanged from the snapshot — that is, assuming the currency does
  not move. Change it to test an expectation. The quote is stated in whichever direction reads above
  1, the same rule the transfer rates in Cash Flow follow, so a small-unit currency is quoted as
  `per 1 RUB` rather than as a string of leading zeros. Rates are held to two decimals throughout,
  entry and exit alike, so leaving the field untouched really does mean no currency movement.
  The percentage beside the maturity quote shows its change from the purchase quote, in the
  displayed quote direction; an untouched maturity quote shows `0.00%`.

Each card leads with the **interest earned**, stated in the comparison currency and net of tax and
the currency move, with the deposit's own net annual rate and the full amount you end up holding
beside it. Under that sits one line about currency risk, and nothing else. **Show the working**
unfolds the arithmetic — deposit, purchase rate, interest before and after tax, and the maturity
value — all in the deposit's own currency, so you can check the deposit on its own terms before the
conversion. Both cards unfold together, and both keep the same rows above the fold, so the two sets
of figures always line up against each other. Results and working rows share their heights across
the cards, including when text wraps. A deposit already in the comparison currency shows **No
currency conversion** in place of the rate fields; its working shows the maturity amount too.

The verdict at the bottom names the winner, the gap in money, and both net annual returns side by
side in the comparison currency.

The line worth reading is **Ties Offer … at**: the rate the foreign currency has to reach for the two
deposits to finish level, and how far that is from today. It converts a guess about the future into
a threshold you can judge. In the demo data, a 16% rouble deposit against a 4% dollar deposit over a
year needs the dollar to gain roughly 11% for the two to tie.

Interest between capitalisation dates is compounded on a fractional period rather than being held
back to the next whole one, so a term that does not divide evenly by the schedule is very slightly
optimistic compared with a bank that only capitalises on completed periods. Daily compounding uses a
365-day year and a month is always a twelfth of one, so terms are measured in whole months rather
than against a calendar.

[Back to the README](../README.md)
