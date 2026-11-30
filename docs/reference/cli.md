# CLI reference

> **Source of truth:** the installed CLI. Run `zlens --help` (or the project-local
> equivalent below) for the exact command list shipped by your version. This
> page is maintained against
> [`apps/cli/src/index.ts`](https://github.com/duckcode-ai-labs/zlens/blob/main/apps/cli/src/index.ts),
> and CI checks that every dispatched top-level command appears here.

```bash
zlens --help
zlens --version
```

## Running the CLI

The command prefix depends on how ZLens was installed:

| Installation | Command form | When to use it |
| --- | --- | --- |
| Project-local (recommended) | `npm exec -- zlens <command>` | Any CLI command using the version in this repository |
| Project-local starter script | `npm run doctor`, `npm run notebook`, and similar | Common commands already declared in `package.json` |
| Project-local shorthand | `npx zlens <command>` | Convenient when the local dependency is already installed |
| Global | `zlens <command>` | A global installation available everywhere on `PATH` |

For example:

```bash
npm install
npm run doctor
npm exec -- zlens model list
npm exec -- zlens --help
```

`npm run` adds `node_modules/.bin` to `PATH` for that script. A normal shell
does not, so a bare `zlens` command requires
`npm install -g @zlens/cli`. The command tables below use the
short global form for readability; prepend `npm exec --` for a project-local
installation.

## Commands

### Project

| Command | What it does |
| --- | --- |
| `zlens init [dir]` | Initialize ZLens in a project. A dbt project makes a dbt project; a DuckDB file and no dbt makes a Database only project (`warehouse-first`); an empty folder leaves the choice to Guided Setup |
| `zlens init [dir] --warehouse-first` | Initialize a project that models the database's own tables, no dbt needed (`manifestVersion: 3`, `modeling.mode: "warehouse-first"`), even beside a dbt project |
| `zlens doctor [path]` | Run local setup checks |
| `zlens doctor scale` | Report enterprise-scale manifest/cache/index health |
| `zlens doctor git-hygiene` | Flag tracked local/generated files before commit |
| `zlens validate [path]` | Validate all `.dql` files and semantic references |
| `zlens compile [path]` | Generate project manifest (`dql-manifest.json`) |
| `zlens backups [path]` | List the backups ZLens made of the project's local state (`.dql/local/backups/`) before a different version opened it, newest first: from and to version, when, and size. `--format json` prints them as JSON |
| `zlens backups restore <name> [path] --yes` | Copy a backup's files back over the current state. Needs `--yes`, and refuses while `zlens notebook` serves the project. See [Backups before an upgrade](../get-started/install.md#backups-before-an-upgrade) |
| `zlens verify [path]` | Check that the local `dql-manifest.json` (written by `zlens compile`) still matches the source: block SQL, status and domain, plus added or removed blocks, notebooks, Apps, dashboards, metrics, dimensions and sources. Exits 1 on drift. The manifest is gitignored, so this is a local check, not a CI gate on a clean clone |

`zlens doctor scale --format json` includes counts, cache freshness,
metadata/KG index state, context-pack timing, source fingerprints, domain
shards, and top rejected evidence candidates that were relevant but excluded by
retrieval caps.

`zlens doctor git-hygiene --format json` checks tracked files against the OSS Git
policy and flags `.dql/cache`, `.dql/local`, `*.run.json`, `dql-manifest.json`,
local databases, data files, AI pins, saved views, and layout overrides.

### Authoring

| Command | What it does |
| --- | --- |
| `zlens new <type> <name>` | Create a domain, block, semantic block, term, business view, or notebook. (`dashboard` and `workbook` still work but are deprecated: see [Deprecated: static DQL dashboards](#deprecated-static-dql-dashboards)) |
| `zlens new domain <name>` | Create `domains/<domain>/domain.dql` plus domain-local `terms/`, `blocks/`, `views/`, and `apps/` folders |
| `zlens new block --domain <domain> --pattern <pattern> <name>` | Create a draft block scaffold with enterprise contract metadata |
| `zlens new view --domain <domain> <name>` | Create a domain-local business view scaffold |
| `zlens import sql <path>` | Draft saved queries from `.sql` files, Tableau workbooks (`.twb`, `.twbx`), Power BI files (`.pbit`, PBIP) or a folder of them, and run each draft once. A Tableau or Power BI file's simple, filtered and ratio calculations also become metric drafts, run once over all rows |
| `zlens import sql <path> --save` | Compatibility alias; generated drafts autosave before certification |
| `zlens propose [path]` | Rank dbt models and write review-only DQL block proposals |
| `zlens propose [path] --dry-run` | Preview ranked proposals without writing files |
| `zlens parse <file.dql>` | Parse and analyze a DQL file |
| `zlens info <file.dql>` | Show block metadata |
| `zlens certify <file.dql>` | Evaluate certification rules |
| `zlens certify <file.dql> --enterprise` | Enforce grain, outputs, source-system lineage, pattern-specific reusable contracts, review cadence, and test assertions |
| `zlens certify --from-draft <path>` | Promote a reviewed Tier-2 draft and surface its DataLex contract patch |
| `zlens certify --from-import [id] [--apply]` | Check every draft of an SQL import (the latest by default); `--apply` certifies each one that passes, with its own receipt |
| `zlens certify <term file> [--apply]` | Check the business terms a file declares (owner, definition, linked metrics); `--apply` certifies the ones that pass and writes their receipt |
| `zlens test <file.dql>` | Deprecated compatibility command; use `zlens certify --connection` |
| `zlens fmt <file.dql\|.dqlnb>` | Format a file in place (canonical form) |
| `zlens fmt --check <path>` | CI check; exits 1 if anything needs formatting |

### Diff & versioning

| Command | What it does |
| --- | --- |
| `zlens diff <path>` | Semantic diff of a `.dql` or `.dqlnb` against git HEAD |
| `zlens diff <before> <after>` | Semantic diff between two files on disk |
| `zlens diff <path> --impact` | Add downstream impact from the compiled lineage (run `zlens compile` first) |
| `zlens diff <path> --impact --write-recertification` | Mark impacted semantic metric/dimension YAML as `pending_recertification` |

Without `--impact`, `zlens diff` exits **1** on any change, like `git diff
--exit-code`. With `--impact`, it exits **1** only when a changed block
invalidates a certified downstream item that `--write-recertification` did not
mark for recertification; otherwise it exits 0, including when there is no
`dql-manifest.json` to read lineage from.

### Notebook

| Command | What it does |
| --- | --- |
| `zlens notebook [path]` | Launch the browser-first notebook. In a folder with no ZLens project it asks "No ZLens project here. Create one? [Y/n]" and creates it as `zlens init` would; `--yes` creates it without asking; without a terminal it prints the one command to run |

### Data & semantic

| Command | What it does |
| --- | --- |
| `zlens semantic list\|validate\|query\|pull` | Semantic layer operations |
| `zlens semantic drafts` | List metric drafts waiting for review, with each one's value over all rows |
| `zlens semantic approve <name…>` | Approve metric drafts: each moves out of `semantic-layer/metrics/_drafts/` with `status: certified`, who and when, and answers from then on; a ratio brings its parts, and a metric brings its table's dimension drafts. `--all-from <import id\|latest>` approves every draft an import wrote that ran |
| `zlens semantic discard <name…>` | Delete metric drafts |
| `zlens sync dbt [path]` | Diff, compile, and reindex dbt-backed ZLens state |
| `zlens sync dbt --check [path]` | Report dbt/DQL drift without writing |
| `zlens sync warehouse [path]` | Read the selected schemas' tables, columns, comments, declared keys and view SQL (metadata only, never rows). No dbt needed |
| `zlens model list [path]` | List Domain Packages: entities and relationships |
| `zlens model validate [path]` | Validate Domain Packages and relationship proofs |
| `zlens model draft [path]` | Draft the whole model, checked on the warehouse (from dbt and the warehouse in a dbt-first project), and show it for review by group: the tables to answer from, the look-alikes Ask will skip, the joins and what the warehouse said about each, the measured rules and the concepts. `--apply` writes it as drafts; `--apply --passed-only` leaves out the joins that need a look (RFC 0012) |
| `zlens model discover [path]` | Preview draft domains, entities and joins: from dbt in a dbt-first project (with `--validate`, from dbt and the warehouse together), from the warehouse catalog in a warehouse-first one |
| `zlens model apply-discovery [path] --apply` | Write the previewed drafts as Domain Package proposals (without `--apply`, preview only) |
| `zlens model draft-meanings [path] [--dry-run] [--max-tables <n>]` | AI first draft of what tables and columns mean, into `meanings/`. Fills gaps only, and a run resumes where it stopped. `--dry-run` shows what it would send and cost, with no model call. On a dbt project, run `zlens sync warehouse` (or `dbt docs generate`) first, so the draft sees every column and not only the documented ones; the dry run says when it can't |
| `zlens model meanings [path]` | Count the tables that are drafted, reviewed, stale or undescribed |
| `zlens model draft-terms [path] [--domain <id>]` | AI drafts of the words people use, as draft terms that count only once certified |
| `zlens model draft-metrics [path] [--domain <id>]` | Metric drafts from the aggregates recent queries repeat, each run once on the warehouse (Snowflake, PostgreSQL with `pg_stat_statements`, Databricks, BigQuery) |
| `zlens model explain <id> [path]` | Explain whether a relationship has automatic-join proof. `<id>` is the id `zlens model list` prints, or its short id when only one domain uses it |
| `zlens model validate-relationship <id>\|--all [path] [--certify] [--dry-run]` | Check authored relationships on the warehouse (the Modeling page's Validate) and record the evidence |
| `zlens model reject-discovery <id> [path] [--reason <text>]` | Stop warehouse discovery proposing a join a reviewer turned down |
| `zlens lineage [block] [path]` | Answer-layer lineage analysis |

Warehouse sync and discovery flags (see
[No dbt? Start from your database](../get-started/no-dbt.md)):

| Command | Flag | Meaning |
| --- | --- | --- |
| `zlens sync warehouse` | `--schemas a,b` | Schemas to read; saved as the connection's metadata scope. In a project with dbt they are added to the dbt tables, as Settings → Sync schema does; without dbt they are the whole scope. With no flags, the saved selection is synced again |
| `zlens sync warehouse` | `--database <name>` | Database or catalog the schemas are in (default: the connection's own) |
| `zlens sync warehouse` | `--connection <name>` | Connection to read (default: the project's default connection) |
| `zlens sync warehouse` | `agent.valueProfile.mode: "sampled"` in `dql.config.json` | Also read a few example values and the range of each column for Ask's SQL drafter (off by default; the values reach your AI provider). See [value profile](../get-started/no-dbt.md#optional-show-the-drafter-what-the-columns-hold) |
| `zlens model discover`, `apply-discovery` | `--validate` | Check each drafted join and candidate key on the warehouse (aggregate queries only) and propose the cardinality seen. It also gives each table a layer (raw, staging, intermediate, snapshot or final), finds what one row is (one to three columns, with any repeated rows), and proposes one table per business thing: a look-alike that covers a shorter period, repeats rows, is an earlier layer or is what the pick is built from gets `use_instead`, with the measured reason. Joins are drafted where a table carries another's row identity (on several columns, through a role such as `opponent_team_id`, to a period table, or to itself) and the warehouse finds the values; joins that touch a look-alike are left out (RFC 0012). In a dbt-first project it reads the warehouse too: the relations dbt builds and reads are drafted and checked the same way, dbt `relationships` tests count as declared keys, and entities bind with `dbt_model:`. The picked tables are named for what a row is, described from what was measured, and checked for traps written as draft rules with their queries (a flag that splits rows, a fixed few rows per key, repeated rows, a coded first character, what a season number means, short periods); a key several tables share with no table of its own becomes a concept |
| `zlens model draft` | `--passed-only` | With `--apply`, write every drafted change except the joins whose warehouse check did not pass |
| `zlens model draft` | `--select <term>…` | dbt projects: draft only these tables, picked the way dbt picks. Any term may match. **By name:** `fct_orders`, `fct_*`. **Graph:** `+fct_orders` adds what it reads; `fct_orders+` adds what reads it; `2+fct_orders` and `fct_orders+1` set the number of steps. **By attribute:** `path:models/marts`, `tag:finance`, `schema:sales*`, `package:<name>`, `source:<name>`. **By proposed domain or subject area:** `domain:finance`, `area:sales`. These draft the business tables there and the business tables they read; team workspace, legacy and staging tables stay out. `--area <id>` is short for `--select area:<id>` |
| `zlens model draft` | `--hops <n>` | Also draft the tables within this many lineage steps of the selected ones, both ways |
| `zlens model draft` | `--budget <n>` | Tables drafted in one run (default 150). Over the budget, ZLens drafts the most important tables first and lists the rest, with the areas you can draft one at a time. Most important means business tables, then tables an exposure uses, then tables many models read; team workspace and legacy tables, snapshots, staging and raw tables come last |
| `zlens model discover`, `apply-discovery` | `--read-views` | With `--validate` on a warehouse other than DuckDB or SQLite, also read views that join or aggregate (they can be slow; DuckDB and SQLite always read them) |
| `zlens model discover`, `apply-discovery` | `--query-history` | Also count joins in recent warehouse queries (Snowflake, PostgreSQL, Databricks, BigQuery); only join pairs and counts are kept |
| `zlens model discover`, `apply-discovery` | `--include-staging` | Also draft staging copies (`stg_*` tables, or tables in a `staging`, `stg` or `raw` schema) that a final table already holds; they are left out by default |
| `zlens model discover`, `apply-discovery` | `--domain <id>` | From the warehouse: put every drafted entity into this domain (default: one domain named after the database file or catalog, such as `jaffle_shop`, for schemas named for a layer or environment like `dev`, `main` or `public`; a schema named for a business area, such as `sales`, gets its own). From dbt: the discovered domain to apply |
| `zlens model discover`, `apply-discovery` | `--source warehouse\|dbt` | In a hybrid project, choose what to draft from (default: dbt when a dbt manifest exists) |

```bash
zlens init --warehouse-first
zlens sync warehouse --schemas dev
zlens model discover --validate
zlens model apply-discovery --apply --validate
```

Useful lineage flags:

```bash
zlens lineage --term "Customer"          # business term to blocks/views/consumption
zlens lineage --business-360 "Customer"  # business definition, reusable block contracts, sources, consumers, and gaps
zlens lineage cross-domain --domain customer
                                      # domain boundary flows touching customer
zlens lineage --business                 # business lineage summary
zlens lineage --business "Customer 360"  # focused business composition and backing sources
zlens lineage --table fct_orders         # technical source lineage
zlens lineage --dashboard daily_ops      # consumption lineage
```

### Apps, agent, and MCP

| Command | What it does |
| --- | --- |
| `zlens app new <id> --domain <domain> [--owner <user>]` | Create a local App draft. `--domain` is required; `--owner` defaults to `<your user name>@local`. The draft is stored in `.dql/local/apps.sqlite` and no App files are written: open **Apps** in `zlens notebook`, continue the draft under **Not published yet**, and publish it to write `apps/<id>/` |
| `zlens app generate "<prompt>"` | Create an AI-assisted local App draft from certified blocks plus review placeholders. Like `app new`, it writes no App files until you publish the draft |
| `zlens app generate "<prompt>" --ai-layout` | Store richer GenUI layout metadata for dynamic visualization/layout decisions |
| `zlens app ls\|show\|reindex` | List, inspect, or reindex local Apps |
| `zlens app build [path]` | Build every App in the project at `path` (default `.`) into `dql-manifest.json`. It takes a project path, not an App id: `zlens app build .` |
| `zlens app check <id> [--format json]` | Run the checks publishing runs on an App already in the project: each tile's source, whether it passes, and what stops publishing. Exits 1 when the App is not ready to publish |
| `zlens app diff [base] [head] [--html <file>] [--markdown <file>] [--check] [--format json]` | Review what a change does to every App page: compares `dql.app.json` and `.dqld` files between two git revisions, or a revision and the working tree (default: `HEAD` against the working tree). Names the tiles added, removed and changed, flags changes that can move numbers, lists schedule and alert changes, and re-checks each changed page. Runs no query, so it works in CI |
| `zlens app verify <snapshot.html> [--trust-key <public.pem>] [--format json]` | Check a signed App snapshot offline: the file is unchanged since it was signed and the signature matches. With `--trust-key`, or inside the project that signed it, it also checks the signing key. Exits 1 when a check fails |
| `zlens app key [--format json]` | Print this project's snapshot signing public key, to share with people who verify its snapshots |
| `zlens promote notebook <path> --to shared` | Strip local run/UI state and mark a notebook as shared source |
| `zlens promote app <app-id> --to shared` | Mark an App manifest as shared/reviewed source |
| `zlens promote dashboard <app-id>/<dashboard-id> --to shared` | Strip AI pins/local state and mark a dashboard as shared source |
| `zlens agent ask "<question>"` | Ask through the certified-first local agent loop |
| `zlens agent threads` | List persisted conversations that can be resumed with `--thread` |
| `zlens agent reindex` | Rebuild `.dql/cache/agent-kg.sqlite` and metadata cache |
| `zlens agent feedback up\|down` | Record answer feedback |
| `zlens agent eval <file.yml>` | Run answer-loop eval checks with metrics and JSON traces; cases can assert `expected.minToolCalls` for tool-observed deep/research flows |
| `zlens agent trace list\|show\|export\|validate\|replay\|compare` | Inspect and export local redacted Ask trace receipts without starting a provider, tool, SQL, or network path |
| `zlens mcp [path]` | Run the ZLens MCP server over stdio |
| `zlens mcp --http [path]` | Run loopback HTTP MCP with a bearer token |
| `zlens mcp test [path]` | Verify manifest, metadata catalog, agent index, MCP tools, and the running workbench (`zlens notebook`); exits 1 if any check fails |
| `zlens connect codex [path]` | Write project `.codex/config.toml` plus `AGENTS.md` |
| `zlens connect claude-code [path]` | Write project `.mcp.json` plus `CLAUDE.md` |
| `zlens connect claude-desktop [path]` | Update Claude Desktop MCP config |
| `zlens connect cursor [path]` | Write project `.cursor/mcp.json` |
| `zlens connect all [path]` | Configure all supported local MCP clients |

### Automation, integrations, and evaluation

| Command | What it does |
| --- | --- |
| `zlens schedule list [path]` | List local schedules declared by DQL blocks. A schedule on a static dashboard file is listed with a deprecation note |
| `zlens schedule run [path]` | Run due local schedules once; `zlens schedule run <appId> [scheduleId]` runs one App schedule (through a running `zlens notebook` when there is one) |
| `zlens schedule start [path]` | Start the local scheduler (App schedules are left to a running `zlens notebook`, which runs them itself) |
| `zlens schedule status [path]` | Show local scheduler status |
| `zlens schedule stop [path]` | Stop the local scheduler |
| `zlens slack serve [path]` | Run the Slack slash-command bot through the governed answer loop |
| `zlens eval [path]` | Replay block examples and `eval/*.yaml` through the router. Builds the manifest from source in memory and reads no warehouse or model, so it runs on a clean clone |
| `zlens eval [path] --init` | Write a starter `eval/golden.yaml` (commented examples for the Jaffle Shop sample's blocks) |
| `zlens ci init [path] [--force]` | Write `.github/workflows/zlens-eval.yml` at the git root: `zlens eval . --min-route-accuracy 1 --min-refusal 1` on every pull request, with the CLI pinned to this version. See [CI with zlens eval](../tutorials/05-ci-and-verify.md) |
| `zlens agent eval <file.yml>` | Evaluate certified/follow-up/refusal behavior, optional tools, SQL execution, and judging, through a running workbench (`zlens notebook`) |

### Migration

| Command | What it does |
| --- | --- |
| `zlens import sql <path>` | Draft saved queries from SQL, Tableau and Power BI files or folders |
| `zlens migrate assess <folder>` | Read Tableau, Power BI and SQL files and report what moves: queries, calculations by kind, the report and the databases. Writes `zlens-migration-assessment.md` (`--out <file.md>`); `--format json` prints it instead. Reads files only |
| `zlens migrate compare <file\|folder>` | Compare an old report's CSV or `.xlsx` export with ZLens's own table, value by value, at the precision the file prints: Matches, Differs or Not proven (exit 0, 1 or 2). Works on metric drafts. Keeps a record per metric or saved query with no values. A folder writes `zlens-migration-match.md` (`--out <file.md>`) |
| `zlens migrate compare --metric <name> --value <number>` | Compare one number from the old report with a metric |
| `zlens migrate <source>` | `tableau`, `powerbi` and `raw-sql` with `--input <path>` run `zlens import sql`; `looker`, `metabase` and `dbt` print what to do instead |
| `zlens migrate layout --to domain-first --dry-run` | Preview moves from legacy folders into `domains/<domain>/...` |
| `zlens migrate layout --to domain-first --force` | Apply the previewed domain-first file moves |
| `zlens migrate format` | Rewrite every `.dql` and `.dqlnb` in the project in canonical form |
| `zlens migrate format --check` | Dry run; exits 1 if anything would change |
| `zlens migrate parameters --check` | Audit legacy block parameters before AI adaptation |
| `zlens migrate datalex --input <manifest.json> --dry-run` | Preview DataLex-only semantics as dbt-first Domain Package overlays |
| `zlens migrate datalex --input <manifest.json> --apply` | Apply the reviewed DataLex migration plan |
| `zlens migrate modeling --to dbt-first --dry-run` | Preview manifest-v3/dbt-first modeling adoption |
| `zlens migrate modeling --to dbt-first --apply` | Apply the reviewed dbt-first modeling migration |

### Deprecated: static DQL dashboards

Static DQL dashboards are `dashboard`, `workbook`, `digest` and standalone
`chart` files compiled to HTML. They are deprecated and will be removed in a
later release. Build dashboards as Apps instead: see
[Build an App](../apps/build.md). DQL blocks and saved queries are not
affected.

The commands below still work. Each prints a deprecation note on stderr, so
`--format json` output is unchanged.

| Command | What it does |
| --- | --- |
| `zlens new dashboard\|workbook <name>` | Scaffold a static dashboard or workbook `.dql` file |
| `zlens build <file.dql>` | Compile a dashboard, workbook, digest or chart file to a static HTML bundle |
| `zlens preview <file.dql>` | Render that HTML in a local browser preview |
| `zlens serve [dir]` | Serve a built bundle |

`zlens schedule` keeps running `@schedule`s on these files, digests and
emails included, and names each one with a deprecation note. Move them to an
App with a schedule. Schedules on blocks and on Apps are not deprecated.

## Shared and command-specific flags

| Flag | Meaning |
| --- | --- |
| `--format json\|text` | Output format (default: text) |
| `--verbose` | Detailed output |
| `--open` / `--no-open` | Auto-open the browser on `notebook` (and the deprecated `preview`/`serve`) |
| `--no-schedules` | `zlens notebook` does not run the project's App schedules |
| `--yes`, `-y` | `zlens notebook` creates a project in a folder that has none, without asking |
| `--check` | For `fmt`: non-zero exit if changes needed |
| `--input <path>` | Source for scaffold-style migrations |
| `--out-dir <path>` | Output folder for `new` (and the deprecated `build`) |
| `--host <host>` | Bind host for local HTTP commands; defaults to loopback |
| `--to domain-first` | Target for `zlens migrate layout` |
| `--dry-run` | Preview layout moves without writing |
| `--apply` | Apply an otherwise preview-only migration or discovery plan, or certify the terms `zlens certify` checked |
| `--warehouse-first` | For `init`: model the database's own tables, no dbt needed |
| `--plan` | Print a deterministic proposal plan without writing |
| `--force` / `-f` | Apply supported overwrites or file moves |
| `--to shared` | Target for `zlens promote` |
| `--port <n>` | Preferred local port for `notebook` (and the deprecated `preview`/`serve`) |
| `--chart <type>` | Primary chart type for `new` scaffolds |
| `--domain <name>` | Domain for new block scaffolds; required for `zlens app new` |
| `--owner <name>` | Owner for new block scaffolds and `zlens app new` |
| `--purpose <text>` | Governed purpose for an authorized cross-domain import |
| `--pattern <name>` | Block scaffold pattern, such as `metric_wrapper`, `entity_profile`, `entity_rollup`, `ranking`, `trend`, `bridge`, `drilldown`, or `replacement` |
| `--template <name>` | Alias for `--pattern` on scaffold commands |
| `--enterprise` | For `certify`: require enterprise-ready reusable block metadata plus pattern-specific parameter/filter contracts |
| `--query-only` | Create a query-only block (no visualization) |
| `--connection <driver\|path>` | Connection for `certify`/`test` (e.g. `duckdb`, `./db.duckdb`) |
| `--skip-tests` | Skip executable certification tests when the command supports it |
| `--save` | Compatibility flag for SQL import; drafts already autosave |
| `--from-draft <path>` | Draft source for `zlens certify --from-draft` |
| `--from-import [id\|latest]` | The SQL import whose drafts `zlens certify --from-import` checks or, with `--apply`, certifies |
| `--no-preview` | `zlens import sql`: make the drafts without running them |
| `--no-metrics` | `zlens import sql`: make no metric drafts from a Tableau or Power BI file's calculations |
| `--no-check` | `zlens import sql`: write the metric drafts without running each once on the database |
| `--all-from [id\|latest]` | `zlens semantic approve`: approve every metric draft that import wrote and ran |
| `--worksheet <name>` | `zlens migrate compare`: the Tableau worksheet this is an export of, for the filters saved on it |
| `--report <name>` | `zlens migrate compare`: the report's name in the record (default: the file's) |
| `--query <name>` | `zlens migrate compare`: compare a saved query rather than metrics |
| `--param <name=value>` | `zlens migrate compare --query`: a report parameter; repeatable |
| `--metric <name>`, `--value <number>` | `zlens migrate compare`: one number from the old report |
| `--filter "<field> <op> <value>"` | `zlens migrate compare`: a filter the old report had, with `= != > >= < <= in between`; repeatable |
| `--waive "<field>: <reason>"` | `zlens migrate compare`: leave out a filter ZLens can see, saying why; repeatable |
| `--map "<column>=<name>"`, `--key <column>`, `--ignore <column>` | `zlens migrate compare`: say what a column is, make it a key, or leave it out; repeatable |
| `--file-rows` | `zlens migrate compare`: compare only the rows in the file |
| `--tolerance <percent>` | `zlens migrate compare`: allow this difference, such as `0.5%`; recorded |
| `--dates <dmy\|mdy>` | `zlens migrate compare`: read the file's dates as day first or month first |
| `--no-record` | `zlens migrate compare`: compare without keeping a record |
| `--contract <id@version>` | DataLex contract bound during draft certification |
| `--datalex-manifest <path>` | DataLex manifest used for contract validation or compilation |
| `--open-pr` | Push the certification branch and open a GitHub pull request |
| `--http` | Run MCP over loopback HTTP instead of stdio |
| `--ai` | Include AI provider, MCP, and metadata checks in `zlens doctor` |
| `--ai-layout` | Store dynamic GenUI layout metadata for `zlens app generate` |
| `--provider <name>` | Select agent provider where supported |
| `--user <id>` | Attribute agent memory or feedback to a local user id |
| `--runtime-url <url>` / `--runtime <url>` | Select the local agent runtime endpoint; for `zlens agent eval`, the workbench to drive (default `http://127.0.0.1:3474`, or `ZLENS_RUNTIME_URL`) |
| `--thread <id>` | Continue a persisted `zlens agent ask` conversation |
| `--reasoning-effort low\|medium\|high` | Select supported provider reasoning effort |
| `--analysis-depth quick\|deep` | Control the agent context budget |
| `--block <id>` / `--question <text>` / `--comment <text>` | Supply agent feedback context |
| `--execute` | Execute bounded generated SQL previews during agent eval and score expected rows |
| `--min-route-accuracy <0..1>` | For `zlens eval`: minimum expected-route accuracy |
| `--min-refusal <0..1>` | For `zlens eval`: minimum refusal recall |
| `--min-answer-rate <0..1>` | For `zlens eval`: fail when answerable cases route to missing context below this non-refusal rate |
| `--min-candidate-recall <0..1>` | For `zlens eval`: minimum share of cases whose expected block was retrieved at all (separates a retrieval miss from a routing miss) |
| `--no-examples` | For `zlens eval`: score YAML cases without manifest examples |
| `--init` | For `zlens eval`: write a starter `eval/golden.yaml`; never overwrites one |
| `--via runtime` | For `zlens agent eval`: drive a running workbench. The default and only driver; any other value is an error |
| `--cassette record\|replay\|live` | For `zlens agent eval`: the cassette mode the workbench must be running in. The workbench makes the provider calls, and it replays them only when it was started with `ZLENS_EVAL_CASSETTE_DIR` (plus `ZLENS_EVAL_CASSETTE_MODE`, which is `replay` unless set to `record` or `live`). When its `/api/health` reports another mode, or none, the eval stops before any case runs and prints the command to start it. The flag also sets the mode for this process's own `--judge` calls |
| `--judge` | For `zlens agent eval`: score each answer with the LLM judge; needs a provider |
| `--min-judge-pass <0..1>` | For `zlens agent eval`: minimum LLM-judge pass rate (needs `--judge`) |
| `--max-false-refusal <0..1>` | For `zlens agent eval`: maximum share of answerable cases that refused |
| `--min-refusal-recall <0..1>` | For `zlens agent eval`: minimum share of must-refuse cases that refused |
| `--min-tool-requirement <0..1>` | For `zlens agent eval`: fail when cases with `expected.minToolCalls` fall below this pass rate |
| `--min-execution-match <0..1>` | For `zlens agent eval`: minimum expected-row execution match |
| `--min-grounded-narration <0..1>` | For `zlens agent eval`: minimum share of attempted verified-fact narrations that passed their fact check |
| `--max-wrong-certified <n>` | For `zlens agent eval`: maximum wrongly certified answers |
| `--max-provider-dispatches <n>` | For `zlens agent eval`: maximum provider round trips for the worst question |
| `--max-latency-p95-ms <ms>` | For `zlens agent eval`: maximum p95 latency for answerable cases |
| `--case-timeout-ms <ms>` | For `zlens agent eval`: how long one question may take before it is recorded as failed |
| `--trust-key <public.pem>` | For `zlens app verify`: require the snapshot to be signed by this public key |
| `--html <file>` | For `zlens app diff`: also write an HTML report |
| `--markdown <file>` | For `zlens app diff`: also write a pull request comment in Markdown |
| `--check` (with `zlens app diff`) | Exit 1 when a changed App file has problems |
| `--impact` | Include downstream impact in `zlens diff` |
| `--write-recertification` | Mark impacted semantic YAML pending recertification |

Every `<0..1>` flag takes a share between 0 and 1 (90% is `0.9`). A value
outside that range is an error and the command does not run. In `zlens eval`,
a threshold that no case measures (for example `--min-refusal` with no
`expectRefuse` case) is reported as n/a and not applied.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Success |
| `1` | Any failure: an error, an invalid flag value, a missed `eval`/`agent eval` threshold, drift found by `zlens verify`, an App that is not ready to publish in `zlens app check`, a failed `zlens app verify`, problems found by `zlens app diff --check`, or differences found by `zlens diff` (see its `--impact` rule above), `zlens fmt --check` or `zlens migrate format --check` |

There is no separate exit code for usage errors.
