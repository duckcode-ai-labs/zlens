# Connectors

ZLens uses a flat install. The CLI installs quickly and does not bundle
every database driver. Configure connections in `dql.config.json` or in
**Settings → Database** (see [Connect a database](../get-started/connect-database.md)).

## Active connectors

| Connector | Driver | Install model | Sign-in |
| --- | --- | --- | --- |
| Amazon Athena | `athena` | Project-local (`@aws-sdk/client-athena`) | AWS default credentials (SSO, environment, role), named profile, or access key |
| Amazon Redshift | `redshift` | Project-local (`pg`) | Password, or IAM (provisioned cluster or Serverless) |
| BigQuery | `bigquery` | Project-local (`@google-cloud/bigquery`) | Google sign-in (Application Default Credentials), service account key file or key JSON |
| ClickHouse | `clickhouse` | Built in (HTTP) | User and password; HTTPS for ClickHouse Cloud |
| Databricks SQL | `databricks` | Built in | Access token or OAuth bearer token |
| DuckDB | `duckdb` | Project-local (`duckdb`) | — |
| Files and lake | `file` | Project-local DuckDB (folders and buckets) | — |
| Microsoft Fabric | `fabric` | Project-local (`mssql`) | Microsoft Entra ID |
| MySQL / MariaDB | `mysql` | Project-local (`mysql2`) | User and password |
| PostgreSQL | `postgresql` | Project-local (`pg`) | Password, or RDS / Aurora IAM |
| Snowflake | `snowflake` | Project-local (`snowflake-sdk`) | Password, key pair, SSO, OAuth, PAT, MFA, workload identity |
| SQL Server / Azure SQL | `mssql` | Project-local (`mssql`) | SQL login, or Microsoft Entra ID (user, service principal, az login / managed identity) |
| SQLite | `sqlite` | Built in (read-only) | — |
| Trino / Starburst | `trino` | Built in (HTTP) | Password (HTTPS only) or JWT / OAuth token |

Every connector honours the same execution contract (Databricks SQL: see the
note below the list):

- the caller's deadline and cancel stop the statement on the server, not only in ZLens;
- results are capped at the requested row and byte limits, and a cut is reported as `truncated`;
- calendar dates come back as the `YYYY-MM-DD` the warehouse holds, never shifted by the machine's time zone;
- exact integers and decimals come back as numbers;
- a failed sign-in never repeats the password.

**Databricks SQL.** The driver uses the Statement Execution API. It sends the
row limit as `row_limit` and checks it again on every result chunk it reads,
and caps bytes in ZLens. The first request waits for an answer
(`wait_timeout`) no longer than the deadline, polling stops at the deadline,
and on a deadline or cancel ZLens asks Databricks to cancel the statement. A
cancel that comes before Databricks has answered the first request is sent as
soon as the statement's id arrives. Integers and decimals come back as text,
not numbers. None of this has been tested against a live Databricks workspace
yet: only unit tests with a stand-in API.

## Project-local driver install

Open **Settings → Database** and use **Install connector**; saving a
connection also installs what it needs. ZLens installs driver packages into:

```text
.dql/connectors/
```

`zlens notebook` and `zlens sync warehouse` also install the active
connection's driver on their own when it is missing. CLI equivalents, for
offline machines or CI:

```bash
npm install --prefix .dql/connectors '@duckdb/node-api@^1.5.6-r.1'   # DuckDB and local files
npm install --prefix .dql/connectors snowflake-sdk           # Snowflake
npm install --prefix .dql/connectors pg                      # PostgreSQL, Redshift
npm install --prefix .dql/connectors mysql2                  # MySQL, MariaDB
npm install --prefix .dql/connectors mssql                   # SQL Server, Azure SQL, Fabric
npm install --prefix .dql/connectors @google-cloud/bigquery  # BigQuery
npm install --prefix .dql/connectors @aws-sdk/client-athena  # Athena
```

The SSH client (`ssh2`) and the AWS IAM token packages
(`@aws-sdk/client-redshift`, `@aws-sdk/client-redshift-serverless`,
`@aws-sdk/rds-signer`) are installed the same way, only for a connection
that uses a tunnel or IAM sign-in.

This keeps the global CLI install small while still letting each project opt
into the database packages it actually uses.

**An install with no internet access.** In a container that cannot reach the
internet (an app inside Snowflake, an air-gapped server), set
`ZLENS_NO_EGRESS=1`. ZLens then reaches nothing on the internet by itself:
no update check against npm, no DuckDB extension downloads (as
`ZLENS_DUCKDB_AUTOINSTALL=off`), and no driver installs from npm, at startup or
from the Connections page, which shows a missing driver as not included.
Install the drivers with the image instead, in a folder named by
`ZLENS_CONNECTOR_PATH` (several folders are separated like `PATH`):

```bash
npm install --prefix /opt/zlens/drivers snowflake-sdk@^3.4.1
export ZLENS_CONNECTOR_PATH=/opt/zlens/drivers ZLENS_NO_EGRESS=1
```

ZLens looks for a driver in the project's `.dql/connectors` first, then in
`ZLENS_CONNECTOR_PATH`, then in the project.

Nothing installs at run time either: Settings offers no MetricFlow install and
no embedding model download. Nothing talks to an outside service: no dbt Cloud
Semantic Layer (metrics compile with ZLens's own engine), and schedules and
alerts send no Slack, email or webhook messages (the results stay in ZLens and
the project's `.dql/runs/notifications.log`). Model providers follow
`ZLENS_MODEL_PROVIDERS`.

Keep the `@^1.5.6-r.1` range on the DuckDB command (and the quotes, which
zsh needs): npm's `latest` for `@duckdb/node-api` is 2.0, whose database files
DuckDB 1.x cannot read.

**DuckDB's binary.** `@duckdb/node-api` gets its binary from a per-platform
optional dependency built on Node-API. One install loads on every Node from
20 up, nothing is compiled, and there is no install script, so npm 12 needs
no `allowScripts` entry for it. The binary is missing when optional
dependencies were skipped (`--omit=optional`) or the `.dql` folder was copied
from another operating system. ZLens then reinstalls the driver the next time
`zlens notebook` starts or `zlens sync warehouse` runs. By hand:

```bash
npm --prefix .dql/connectors install @duckdb/node-api --include=optional
```

A project set up with an older ZLens has the old `duckdb` package in
`.dql/connectors`. ZLens installs `@duckdb/node-api` next to it on the next
start, and you can delete `.dql/connectors/node_modules/duckdb`.

The other drivers have no install script either. `ssh2` has one, but it only
builds an optional speed-up, so it works with the script blocked.

## Credentials

Secrets typed in **Settings → Database** never go into `dql.config.json`. They
are written to `.dql/local/private/connection-secrets.json` (git-ignored,
readable only by your user, mode 0600), and the config keeps a reference in
their place:

```json
{ "driver": "postgresql", "host": "db.example.com", "username": "reader", "password": "${secret:warehouse.password}" }
```

The page never receives a saved secret back: it shows a mask, and
saving the mask keeps the stored value. A password already written literally
in an older config keeps working and moves to the private file the next time
the connection is saved from the page. `${ENV_VAR}` references keep working as
before and are the right choice for CI and servers.

Use a read-only database role for ZLens. Ask only runs single read-only
statements, but the database is the place that enforces it.

## Encryption in transit

Network databases take `sslMode`, named as in libpq:

| `sslMode` | Meaning |
| --- | --- |
| `disable` | No TLS |
| `require` | Encrypted; the certificate is not checked |
| `verify-ca` | Encrypted; the certificate must chain to a trusted CA |
| `verify-full` | Encrypted; the CA and the host name are both checked |

`sslRootCert` names a PEM bundle (a file path, or the PEM text) for private
CAs such as the RDS, Azure or Cloud SQL bundles. Defaults: Redshift `require`;
SQL Server and Fabric `verify-full` (set `trustServerCertificate` only for a
self-signed server on a network you trust); PostgreSQL and MySQL follow the
driver's default unless you choose. Trino and ClickHouse use `"ssl": true`
for HTTPS; Trino only accepts a password over HTTPS.

## SSH tunnels

PostgreSQL, Redshift, MySQL and SQL Server can be reached through an SSH
bastion. ZLens opens the tunnel when it connects and closes it when the
connection closes; TLS still checks the database's real host name.

```json
{
  "driver": "postgresql",
  "host": "10.0.3.17",
  "database": "analytics",
  "username": "reader",
  "password": "${secret:warehouse.password}",
  "sslMode": "verify-full",
  "sshTunnel": { "host": "bastion.example.com", "username": "ec2-user", "privateKeyPath": "~/.ssh/id_ed25519" }
}
```

## Common shape

```json
{
  "connections": {
    "default": {
      "driver": "databricks",
      "host": "${DATABRICKS_HOST}",
      "httpPath": "/sql/1.0/warehouses/${DATABRICKS_WAREHOUSE_ID}",
      "catalog": "main",
      "schema": "analytics",
      "token": "${DATABRICKS_TOKEN}"
    }
  }
}
```

Environment variables and `${secret:...}` references are resolved at
runtime, so secrets stay out of git.

## Databricks SQL

Use either a warehouse ID or the dbt/JDBC HTTP path. ZLens extracts the warehouse
ID from paths like `/sql/1.0/warehouses/<id>`.

```json
{
  "driver": "databricks",
  "host": "adb-123456789.0.azuredatabricks.net",
  "httpPath": "/sql/1.0/warehouses/9196548d010cf14d",
  "catalog": "main",
  "schema": "marts",
  "authMethod": "oauth",
  "token": "${DATABRICKS_TOKEN}",
  "waitTimeout": "50s",
  "byteLimit": 25000000
}
```

For automation, prefer an enterprise-approved OAuth token or service principal
token rather than a personal token.

## DuckDB and local files

```json
{
  "driver": "duckdb",
  "filepath": "./warehouse.duckdb"
}
```

For data in files (CSV, TSV, Parquet, JSON, Excel, Delta Lake, Iceberg), use
the `file` driver. It runs on DuckDB, so ZLens installs the DuckDB driver for
it. With `dataFolder`, everything that holds data in that folder is a table (a
view) named after it, so sync, Guided Setup and Ask see the folder as a
database:

```json
{
  "driver": "file",
  "filepath": ":memory:",
  "dataFolder": "./data"
}
```

```sql
select * from orders   -- reads ./data/orders.csv
```

| In the data folder | Read as |
|---|---|
| `orders.csv`, `.tsv`, `.parquet`, `.json`, `.jsonl` | one table per file |
| `targets.xlsx` | one table per visible sheet: `targets`, or `targets_<sheet>` when it has several |
| `customers/` holding `_delta_log/` | a Delta Lake table |
| `orders/` holding `metadata/*.metadata.json` | an Iceberg table, at its newest version (`version-hint.text`, else the highest version), read from its own folder even when it was written elsewhere |
| `events/year=2025/month=1/…` | one table over all its files; `year` and `month` are columns |
| `daily/` of CSV, TSV, Parquet or JSON files | one table over all its files, when they share their columns |
| `lake.ducklake`, `shop.duckdb`, `notes.sqlite` | attached read-only as a catalog named after the file: `select * from lake.main.orders` |

`dataFolder` is relative to the project. The data is read where it is, at
query time, and the tables follow the folder: a file, partition or Iceberg
commit added while ZLens runs is read, a removed table stops being one. Left
out: hidden files, folders a project or tool keeps (`node_modules`, `target`,
`notebooks`, ...), names with `*`, `?`, `[`, `]`, `{` or `}`, tool settings
such as `dql.config.json` and `package.json`, and, in the project's own
folder, every `.json` file and its `data/` folder. `zlens init` and
`zlens notebook` list what is read as a table and what is not, with the
reason (an Avro file, a folder of mixed formats, a folder whose files have
different columns). A table DuckDB cannot read is tried again once it changes.
Two tables with the same name (`orders.csv`, `orders.parquet`) become `orders`
and `orders_parquet`. With a real `filepath`, the views are temporary and
never written into that DuckDB file. `zlens notebook` on a folder of data
writes this connection for you.

Excel, Delta, Iceberg and DuckLake are read by DuckDB extensions, which DuckDB
downloads the first time they are needed (see
[Extension downloads](#extension-downloads)).

#### A lake in a bucket

`dataFolder` may be a bucket: `s3://`, `gs://`, `az://` (or `abfss://`) and
`r2://`. ZLens lists it once and reads it like a folder on disk: the same
tables, named the same way. The listing is reused for a minute (each one reads
every object name under the folder, which costs requests); a folder that
takes longer than 30 seconds to list is better named table by table in
`sources`.

```json
{
  "driver": "file",
  "dataFolder": "s3://acme-lake/sales/",
  "storage": { "s3": { "region": "us-east-1" } },
  "sources": [
    { "name": "orders", "path": "s3://acme-lake/warehouse/orders/", "format": "iceberg" },
    { "name": "events", "path": "s3://acme-lake/raw/events/**/*.parquet" },
    { "name": "targets", "path": "./finance/targets.xlsx", "sheet": "2026" }
  ]
}
```

`sources` names tables at any path or bucket URL, read where they are.
`format` is `auto` (from the path: a data file, a workbook, or a folder
holding a Delta table, an Iceberg table or data files), or one of `parquet`,
`csv`, `json`, `excel`, `delta`, `iceberg`. A source's name wins over a table
of the data folder with the same name, and a source that cannot be read is
listed with the reason while the others work.

`storage` says how buckets are reached. By default ZLens uses the cloud's own
sign-in, so nothing secret is written into the project:

| Store | Default sign-in | Instead |
|---|---|---|
| `s3` | the AWS credential chain: environment, `profile`, SSO, instance or task role | `accessKeyId` + `secretAccessKey` (+ `sessionToken`); `endpoint` for MinIO or another S3 API; `auth: "none"` for public data (an open-data bucket in `region`), read without signing in |
| `gcs` | Google application default credentials | `auth: "hmac"` with `keyId` + `secret` |
| `azure` | Azure CLI, environment or managed identity, with `accountName` | `connectionString` |
| `r2` | (keys only) | `accountId` + `keyId` + `secret` |

A key typed on the Connections page is kept in
`.dql/local/private/connection-secrets.json`, not in `dql.config.json`, like
every connection secret; `${ENV_VAR}` works in any of these values. DuckDB
holds the credentials in memory only. Buckets are not read yet when ZLens
serves people (`--lan`, Enterprise).

#### Catalogs

`catalogs` attaches catalogs read-only beside the connection's own database:
database files (DuckDB, DuckLake, SQLite, on disk or in a bucket) and catalog
services. Their tables are `name.schema.table`; nothing is ever written into
them, and they are in `zlens sync warehouse`'s scope by default.

```json
"catalogs": [
  { "name": "raw", "path": "./raw.duckdb" },
  { "name": "lake", "path": "s3://acme-lake/lake.ducklake" },
  { "name": "iceberg", "type": "iceberg", "endpoint": "https://catalog.example.com/catalog",
    "warehouse": "analytics", "clientId": "zlens", "clientSecret": "${ICEBERG_CLIENT_SECRET}" },
  { "name": "unity", "type": "unity", "endpoint": "http://unity.internal:8080", "catalog": "main" },
  { "name": "shared", "path": "postgres:dbname=lake host=db.internal user=zlens",
    "password": "${LAKE_PG_PASSWORD}", "dataPath": "s3://acme-lake/data/" }
]
```

| `type` | What it attaches | Settings |
|---|---|---|
| `duckdb`, `sqlite` | A database file | `path` (the type comes from the extension when left out) |
| `ducklake` | A DuckLake catalog: a `.ducklake` file, or its catalog in Postgres, MySQL or SQLite (`postgres:dbname=… host=…`) | `path`; `password`, `dataPath`, `metadataSchema` (several DuckLakes in one database) |
| `iceberg` | Any Iceberg REST catalog: Lakekeeper, Apache Polaris, Nessie, Cloudflare R2 Data Catalog | `endpoint`, `warehouse`; sign-in by `clientId` + `clientSecret` (OAuth2; `oauth2Url`, `scope` when needed), `token`, or none; `files` |
| `glue` | AWS Glue Data Catalog (its Iceberg tables) | `account`, `region` (or `storage.s3.region`); signs in with `storage.s3`, else your AWS sign-in |
| `s3_tables` | An Amazon S3 Tables bucket | `arn` (the region comes from it); signs in like `glue` |
| `unity` | Unity Catalog (its Delta tables) | `endpoint`, `catalog`; `token`, `region` (of the storage holding its tables) |

- **Table files of an Iceberg catalog**: `"files": "catalog"` (the default)
  reads them with the credentials the catalog hands out; `"files": "storage"`
  reads them with the connection's own `storage`, for a self-hosted catalog
  whose files are in MinIO or another S3 API that hands out none.
- **Large catalogs**: an Iceberg catalog lists its tables first and their
  columns only once each table is looked up. ZLens looks each one up after
  connecting (at most 1,000 tables, for 60 s at a time, and says when it
  stopped). `"namespaces": ["sales", "finance"]` reads only those, and limits
  the sync scope to them.
- **Secrets**: a `clientSecret`, `token` or `password` typed on the
  Connections page moves to `.dql/local/private/connection-secrets.json` (by
  the catalog's name); `${ENV_VAR}` works in any value. DuckDB holds them in
  memory only, and no message names them.
- **A catalog that cannot be reached** (a wrong address, warehouse or catalog
  name, a refused sign-in) is listed with what to check; the connection still
  opens and its other tables work.
- **Tested** against Lakekeeper, Unity Catalog OSS and DuckLake on Postgres in
  CI. AWS Glue, S3 Tables, R2 Data Catalog and OAuth2 sign-in follow DuckDB's
  documented settings but have not been run against the real services yet.
- Catalog services are not read yet when ZLens serves people (`--lan`,
  Enterprise).

Importing a dbt-duckdb profile brings these over too: its `s3_*` `settings`
and its `secrets` (S3, GCS, Azure, R2) become `storage`, and its `attach`
list (DuckDB, DuckLake (also in Postgres, with its `data_path` and
`metadata_schema` options) and SQLite databases) becomes `catalogs`. What is
not brought over (other settings, Postgres or MotherDuck attachments, other
secret types) is listed when you import.

A dbt-duckdb project's **sources with an `external_location`** (files or
tables read where they are, not tables in the database) are tables too: the
project's `duckdb` connection reads each one as
`dbt_sources.<source>.<table>`, so `source('shop', 'orders')` is
`dbt_sources.shop.orders` in Ask, notebooks and `zlens sync warehouse`. ZLens
reads the location dbt wrote into the manifest (run `dbt parse` or `dbt run`
after changing it): a path (CSV, Parquet, JSON, Excel, a Delta or Iceberg
folder; a relative path is relative to the dbt project) or a reader call such
as `read_csv('…', header = true)`. The reader finds its options itself; a list
of paths is not read yet. `dbt_sources` is an in-memory catalog of ZLens's own:
nothing is written into the DuckDB file.

`zlens doctor` says what the data folder and sources read, which catalogs it
attaches, how buckets sign in, and what is not read and why.

#### Large lakes

ZLens never reads a whole lake table on its own. `zlens sync warehouse`
records each lake table's size from metadata, never from the data: a folder
of Parquet files from its listing and the footers of its files (16 spread
across it when it has more than 64, so the size is an estimate and says so),
an Iceberg table from its manifests, a DuckLake table from its catalog, a
Delta or Unity Catalog table from its log.

```text
✓ Lake table sizes: 7 tables, about 5.6 TB, from file metadata (estimated from some of their files for 7); no data was read.
```

The checks ZLens runs by itself, such as Draft my models (keys, joins, row
identities, measured rules), read at most **256 MB or 64 files of a remote
table** and **4 GB of a local one** per statement, estimated from those sizes
(only the columns a statement names are read from Parquet; CSV and JSON files
are read whole; over the network many small files cost as much as many bytes).
A table over that is checked on whole files spread across it, as many as fit, and every fact measured on it says so ("Measured on a sample of
eth_transactions: 6 of 4,130 files"). A join checked on a sample is drafted
without validation evidence, so it is validated on the whole tables before it
can be certified. A check that would look values up in a table over the limit
is skipped and says why. `ZLENS_READ_BUDGET_MB` sets both byte limits and
`ZLENS_READ_BUDGET_FILES` the file limit.
Tables in the DuckDB file itself, and warehouse tables, are read as before.

A folder of more than 64 files is read with its first file's columns when 16
files spread across it have the same ones, so a statement opens one footer,
not every file's. A folder whose files differ (a column added later) is still
read by column name: its first statement reads every file's footer, which
ZLens then keeps in memory, and Setup and `zlens doctor` name it.

A `duckdb` connection also reads the project's `data/` folder (or `dataDir`
in `dql.config.json`) as tables, the same way but without attaching database
files: the views are temporary, nothing is written into the DuckDB file, and a
table or view it already has keeps its name.

Replacing a Dataset tile and aggregate Dataset rollups need a DuckDB
connection; a `file` connection refuses them with that reason.

Any file can also be read from SQL:

```sql
select * from read_csv_auto('./data/orders.csv')
```

### Extension downloads

By default DuckDB installs a known extension the first time a statement needs
it (for example `httpfs` to read a URL), downloading it from DuckDB's
extension repository at `extensions.duckdb.org`, and `INSTALL <name>` downloads
one on request. Set `ZLENS_DUCKDB_AUTOINSTALL=off` (the old name
`DQL_DUCKDB_AUTOINSTALL` is still read) to have DuckDB use only the extensions
already installed: every connection starts with `autoinstall_known_extensions`
and `autoload_known_extensions` off, an `INSTALL` that would download (from
DuckDB's repository, a named one or a URL) is refused before it reaches the
engine, and a statement that needs an extension this install does not have
fails with one plain sentence: "the httpfs extension is not installed and
extension downloads are off on this install (ZLENS_DUCKDB_AUTOINSTALL=off); ask
an administrator to bundle it". Nothing is requested from any repository. An
extension an administrator bundled into DuckDB's `extension_directory` still
loads with an explicit `LOAD <name>` (or `INSTALL <name> FROM '<local path>'`),
and the extensions built into the driver (`json`, `parquet`) work as before.
Hosts that must not fetch code at run time set this; unset or `on` keeps
DuckDB's default.

### When ZLens serves people through a host

When ZLens runs inside a host (RFC 0010), a
statement reaches the connection's tables and views and nothing else the
engine could reach. DuckDB and `file` connections open with external access
off and their settings locked, after the database itself is open: no file
outside the database is read or written (file readers, `FROM 'file.csv'`,
`COPY`, `ATTACH`, `EXPORT DATABASE`), no extension is installed or loaded,
and no `SET` or `PRAGMA` changes a setting. ZLens also refuses those statements
(and their counterparts on other engines) before they run.

A folder of data files a connection should still read, for example one
mounted for it, is named in `allowedDirectories` (none by default; relative
folders are inside the project):

```json
{
  "driver": "duckdb",
  "filepath": "./warehouse.duckdb",
  "allowedDirectories": ["./data"]
}
```

A file reader whose path is a plain string inside one of these folders then
runs. DuckDB 1.2 and later enforce the folders in the engine; DuckDB 1.1 has
no such setting, so a connection that names folders keeps external access on
in the engine (extensions stay out) and ZLens's statement check enforces them.
The driver ZLens pins today is 1.1.3, so the folders rest on that check until
the driver is 1.2 or later; none are listed by default, and then the engine
itself is closed. Without a host nothing changes: `zlens notebook` reads files
as before.

With a host the statement check is deliberately broad on every connection: a
statement that begins with `SET`, `RESET`, `USE`, `PREPARE`, `EXECUTE` or
`CALL` is refused, and so is one whose text holds what looks like a file
reader's call anywhere, a string literal included. The check reads each
statement the way its engine does (its strings, quoted names and comments,
under every setting that changes how the engine reads them) and refuses one
it cannot read that way. An Athena workgroup may run Athena's DuckDB engine,
which the connection does not declare, so on Athena a file named in `FROM`
(`FROM 's3://…'`) is refused too, and DuckDB's `E'…'` and `$$…$$` strings are
read both ways.

With a host, a statement a person or a model writes only reads, on every
connection: one `SELECT` (or `WITH`, `VALUES`, `TABLE`, `SHOW`, `DESCRIBE` or
`EXPLAIN` of one). A change to data, tables, settings or the session, or
several statements at once, is refused. ZLens's own statements (its views of
the project's data files, uploaded datasets) keep their shapes. Give
the warehouse account behind a hosted connection read-only grants all the
same: the check is a second layer, not a substitute for them. Without a host
nothing changes: a notebook cell may still write to your own DuckDB file.

Such a statement does not read the warehouse's own record of other sessions,
their queries, its users or its settings either: query-history, session and
activity views and their table functions, server settings and variables, and
SHOW of sessions, users, grants or settings. On each engine:

| Engine | Not read with a host |
|---|---|
| Snowflake | `ACCOUNT_USAGE` (and `ORGANIZATION_USAGE`) `QUERY_HISTORY`, `LOGIN_HISTORY`, `SESSIONS`, `ACCESS_HISTORY`; the `INFORMATION_SCHEMA` query- and login-history functions; `SHOW PARAMETERS`, `USERS`, `GRANTS` and the like |
| Databricks | `system.query.history`, `system.access.*`, `system.billing.*`; `SHOW GRANTS`, `USERS` and the like |
| BigQuery | `INFORMATION_SCHEMA.JOBS*`, `INFORMATION_SCHEMA.SESSIONS*` |
| Postgres, Redshift | `pg_stat_activity`, `pg_stat_statements`, `pg_settings`, `pg_locks` and the other activity, settings and role views, `current_setting`, the `pg_read_file` family; Redshift's `stl_*`, `svl_*`, `stv_*`, `sys_query_*` views; SHOW (Postgres: all; Redshift: anything but tables, columns, schemas, databases, views, datashares, models) |
| MySQL | `performance_schema.*`, `mysql.*`, `sys.*`, `information_schema.PROCESSLIST` and `INNODB_TRX`, `@@` variables; `SHOW PROCESSLIST`, `VARIABLES`, `STATUS`, `GRANTS` and the like |
| DuckDB | `duckdb_settings`, `duckdb_secrets`, `duckdb_extensions`, `duckdb_databases`, `pg_settings`, `current_setting` |
| ClickHouse | `system` logs, processes, settings, users, roles, grants, quotas; `SHOW PROCESSLIST`, `SETTINGS` and the like |
| Trino, Athena | `system.runtime.*` queries, tasks, nodes, transactions |
| SQL Server, Fabric | `sys.dm_exec_*`, `sys.dm_os_*`, `sys.dm_tran_*`, `sys.configurations`, logins and credentials, `@@` variables |
| SQLite | nothing beyond `PRAGMA` and `ATTACH`, refused already |

A name is matched however it is written (any case, quoted or not, qualified
or not); the same name as another schema's table, or as a column, is not
(`ops.pg_locks`, `t.stl_weight`). There is no setting to allow these: the
warehouse role's grants are the first control, so give it no grant on them.
ZLens's own statements are not affected; with a host, warehouse discovery does
not read query history.

Catalog lookups (a table's columns, the schema search) send schema and table
names to the warehouse as bound values on every engine, never inside the
statement's text. Databricks connections take `?` parameters, sent as the
statement API's named parameters.

## SQLite

```json
{ "driver": "sqlite", "filepath": "./data/app.sqlite" }
```

The file is opened read-only; ZLens never changes it.

## Snowflake

Password auth:

```json
{
  "driver": "snowflake",
  "account": "xy12345.us-east-1",
  "username": "${SNOWFLAKE_USER}",
  "authMethod": "password",
  "password": "${SNOWFLAKE_PASSWORD}",
  "warehouse": "ANALYTICS_WH",
  "database": "PROD",
  "schema": "MARTS",
  "role": "ANALYST"
}
```

Key-pair auth:

```json
{
  "driver": "snowflake",
  "account": "xy12345.us-east-1",
  "username": "${SNOWFLAKE_USER}",
  "authMethod": "key_pair",
  "privateKeyPath": "${SNOWFLAKE_PRIVATE_KEY_PATH}",
  "privateKeyPassphrase": "${SNOWFLAKE_PRIVATE_KEY_PASSPHRASE}",
  "warehouse": "ANALYTICS_WH",
  "database": "PROD",
  "schema": "MARTS",
  "role": "ANALYST"
}
```

Use either `privateKeyPath` or `privateKey`. The public key is configured on
the Snowflake user; ZLens only needs the private key material or file path.

Enterprise auth fields are passed through to the Snowflake Node driver:

```json
{
  "driver": "snowflake",
  "account": "xy12345.us-east-1",
  "username": "${SNOWFLAKE_USER}",
  "authMethod": "programmatic_access_token",
  "token": "${SNOWFLAKE_PAT}",
  "warehouse": "ANALYTICS_WH",
  "database": "PROD",
  "schema": "MARTS",
  "queryTag": "{\"team\":\"analytics\"}",
  "proxyHost": "${HTTPS_PROXY_HOST}",
  "proxyPort": 8080
}
```

Supported `authMethod` values include `password`, `mfa`, `key_pair`,
`external_browser`, `oauth`, `oauth_authorization_code`,
`oauth_client_credentials`, `programmatic_access_token`, and
`workload_identity`.

**A token from a file.** For `oauth`, `programmatic_access_token` and
`workload_identity`, `tokenFilePath` names a file holding the token instead of
`token`. ZLens reads it at every sign-in, so a token that is renewed in place
works: when Snowflake ends a session because its sign-in expired, ZLens signs
in again with the file's current token. Inside Snowflake (a Snowpark Container
Services service), Snowflake writes the service's own token to
`/snowflake/session/token`, renews it every few minutes, and sets
`SNOWFLAKE_ACCOUNT` and `SNOWFLAKE_HOST`. An OAuth token names its own user, so
`username` can be left out:

```json
{
  "driver": "snowflake",
  "authMethod": "oauth",
  "tokenFilePath": "/snowflake/session/token",
  "account": "${SNOWFLAKE_ACCOUNT}",
  "host": "${SNOWFLAKE_HOST}",
  "warehouse": "ANALYTICS_WH",
  "database": "PROD",
  "schema": "MARTS"
}
```

An unreadable or empty token file stops the sign-in with its path; the token
itself is never shown.

For dbt `profiles.yml`, ZLens imports Snowflake `private_key_path`,
`private_key`, `private_key_passphrase`, `authenticator`, `token`, proxy
fields, OAuth fields, workload identity fields, and query tags where present.

A read-only role is enough. Give ZLens a role with USAGE on the database,
schemas and a warehouse, and SELECT on the tables and views to model (for
semantic views, SELECT on the semantic view). `zlens sync warehouse` reads
view definitions with `SHOW VIEWS`, which a role that may select from a view
sees; `INFORMATION_SCHEMA.VIEWS` shows them only to the view's owner (a secure
view's stays hidden). Join checks, `zlens doctor` and Draft my models run with
that same role.

**Snowflake semantic views.** `zlens semantic import snowflake [path]`
reads every semantic view the role can see (`SHOW SEMANTIC VIEWS`, then
`DESC SEMANTIC VIEW`): each logical table becomes a model over its base table,
keyed on its primary key; each relationship a join; each dimension a dimension
(with its comment); each metric that aggregates one table's columns and facts
(`SUM(WINS)`, `SUM(seasons.points_scored)`) a metric, and `a / NULLIF(b, 0)`
over other metrics a ratio. Compiled queries read the base tables, so the role
needs SELECT on them too. A metric over two tables, or private facts and
metrics, are left out and named.

It also reads each view's YAML (`SYSTEM$READ_YAML_FROM_SEMANTIC_VIEW`) and,
for each metric, `SHOW SEMANTIC DIMENSIONS ... FOR METRIC`. All of these are
metadata commands; no table is scanned. `NON ADDITIVE BY` comes from DESC
(`NON_ADDITIVE_DIMENSIONS`), or from the YAML.

- A metric with `NON ADDITIVE BY` (an account balance, a stock level) is
  imported as `metricType: semi_additive` with no table, so it is never
  summed across the dimensions it does not add up across. Those dimensions
  are kept in `typeParams.non_additive_by`. A ratio over such a metric carries
  the same list.
- Each metric keeps the dimensions it may be broken down by in
  `typeParams.valid_dimensions`. These come from Snowflake's own list, or
  from the view's structure when that command does not answer: the metric's
  table and the tables it reaches many-to-one.
- An imported metric answers as From Metrics. It is Certified only after a
  person certifies a saved query built on it.
- Left out and named, never guessed: window function metrics, level-of-detail
  facts and metrics, metrics with a `USING` path, ASOF and range joins,
  relationships whose referenced columns are not a key (possibly
  many-to-many), SQL-query logical tables, view-level metrics over several
  tables, and any property or object kind the importer does not read.
  Verified queries and custom instructions are not imported.
- When the YAML cannot be read, the import says which checks came from DESC
  alone.

**Driver version.** ZLens installs `snowflake-sdk` 3.x. A project on 1.x
keeps working; `zlens doctor` says so and how to move to 3.x, which is needed
to sign in by workload identity, a token file or a programmatic access token.

**What ZLens tells Snowflake.** ZLens names itself `ZLens` in the
`application` connection setting, unless the connection sets its own. Every
statement carries a `QUERY_TAG` saying what sent it, so you can find ZLens's
queries and their cost in `QUERY_HISTORY`:

```json
{"zlens":{"purpose":"data","command":"notebook","action":"query.run","request":"e5f9cd91-…"}}
```

`purpose` is `data` or `metadata`; `command` is the CLI command; `action` and
`request` are the ZLens server's route action and request id. No data values
and no person's name. A connection's own `queryTag` is kept: a JSON object
keeps its keys and gains `zlens`; any other tag (`team=analytics`) is sent
exactly as written, without ZLens's. ZLens puts the tag on each statement
rather than on the session, so it applies on driver 1.x too, which ignored
`queryTag` before.

The Snowflake driver's own log is off; `ZLENS_SNOWFLAKE_LOG_LEVEL` (`ERROR`,
`WARN`, `INFO`, `DEBUG`, `TRACE`) turns it on.

## PostgreSQL

```json
{
  "driver": "postgresql",
  "host": "db.example.com",
  "port": 5432,
  "database": "analytics",
  "username": "dql_reader",
  "password": "${PG_PASSWORD}",
  "sslMode": "verify-full",
  "sslRootCert": "~/certs/rds-global-bundle.pem"
}
```

RDS and Aurora IAM sign-in: set `"authMethod": "aws_default"` (or
`aws_profile` with `profile`, or `aws_access_key`) and `region`; ZLens mints a
fresh token for each new connection. Row caps are applied with a cursor
inside a read-only transaction, so the server stops after the rows the
caller can take.

## Amazon Redshift

```json
{
  "driver": "redshift",
  "host": "analytics.abc123.us-east-1.redshift.amazonaws.com",
  "database": "dev",
  "authMethod": "aws_profile",
  "profile": "analytics",
  "clusterId": "analytics",
  "username": "dql_reader"
}
```

IAM sign-in uses GetClusterCredentials for a provisioned cluster
(`clusterId` and `username`) or GetCredentials for Serverless (`workgroup`).
Password sign-in takes `username` and `password`. TLS is on by default.

## MySQL / MariaDB

```json
{ "driver": "mysql", "host": "db.example.com", "database": "shop", "username": "dql_reader", "password": "${MYSQL_PASSWORD}", "sslMode": "verify-full" }
```

In MySQL a database is the schema: tables are named `shop.orders`.

## SQL Server, Azure SQL and Microsoft Fabric

```json
{ "driver": "mssql", "host": "myserver.database.windows.net", "database": "sales", "authMethod": "azure_default" }
```

`authMethod`: `password` (SQL login with `username`/`password`),
`azure_password`, `azure_service_principal` (`oauthClientId`,
`oauthClientSecret`, `tenantId`), or `azure_default` (az login, managed
identity, environment variables). Fabric (`"driver": "fabric"`) always
encrypts and defaults to `azure_default`. Descriptions set as
`MS_Description` extended properties are read into the modeling catalog.

## BigQuery

```json
{ "driver": "bigquery", "projectId": "acme-analytics", "location": "US", "schema": "marts", "authMethod": "application_default", "byteLimit": 10000000000 }
```

`authMethod`: `application_default` (run `gcloud auth application-default
login`, or a workload identity), `service_account_key_file` (`keyFilename`),
or `service_account_json` (`serviceAccountJson`). `byteLimit` becomes the
job's maximum bytes billed: BigQuery refuses a query that would scan more
instead of billing it.

## Trino / Starburst

```json
{ "driver": "trino", "host": "trino.example.com", "port": 443, "ssl": true, "catalog": "hive", "schema": "analytics", "username": "dql", "password": "${TRINO_PASSWORD}" }
```

Use `"authMethod": "token"` with `token` for JWT or OAuth access tokens.
Tables are named with their catalog: `hive.analytics.orders`.

## ClickHouse

```json
{ "driver": "clickhouse", "host": "abc123.us-east-1.aws.clickhouse.cloud", "ssl": true, "database": "analytics", "username": "dql_reader", "password": "${CLICKHOUSE_PASSWORD}" }
```

Row caps and deadlines are ClickHouse server settings (`max_result_rows`,
`max_execution_time`); a cancelled query is killed by its query id.

## Amazon Athena

```json
{ "driver": "athena", "region": "us-east-1", "workgroup": "analytics", "database": "sales", "outputLocation": "s3://acme-athena-results/dql/", "authMethod": "aws_default" }
```

`outputLocation` is needed unless the workgroup enforces one. A cancelled or
timed-out query is stopped with StopQueryExecution, so it stops scanning (and
billing).

### Athena's DuckDB engine

An Athena workgroup can run engine version 3 (Trino) or, in preview since
December 2026, the DuckDB engine. Both work, and there is no setting for it:
Athena says which engine ran each statement, and ZLens reads it from there.
ZLens writes DuckDB's SQL for a workgroup on the DuckDB engine, and a
notebook cell's or an Ask answer's run details say what the statement used:
`Athena (DuckDB engine) · 60 DPU · 13.1 s`, or
`Athena (engine v3) · 19.0 GB scanned`. The DPU count reaches Athena about
10 seconds after the result, so it is filled in when it arrives; until then
the line shows without it.
ZLens shows no prices.

- **`outputLocation`** is not needed on a workgroup with managed query
  results.
- **Cap the DPUs.** Set `max-dpu-count` on a DuckDB-engine workgroup. In our
  test with no cap, even small queries used 16–60 DPU and cost far more than
  on engine v3. With a 4-DPU cap, scans of 13–29 GB cost 78–94% less than on
  engine v3 but took 1.6–12 times as long. These are the preview's prices and
  behaviour, and they may change.
- **The preview's limits:** no Lake Formation tables, no Delta tables, and
  queries stop at 60 minutes.
- **The same SQL can give another number.** Integer division is the main
  case: `5 / 2` is 2.5 on the DuckDB engine and 2 on engine v3, so a ratio
  written as `100 * failed / total` changes when a workgroup is switched.

When a workgroup switches engine, ZLens notices it on the next statement and
says so on Ask and Apps: "This Athena workgroup now runs on the DuckDB engine.
12 certified blocks were last checked on engine v3." Certified blocks keep
their badge, with a "Not yet checked on the DuckDB engine" note, until they
are re-checked. **Re-check them** (or `zlens certify --recheck-engine
[--connection <name>]`) runs each certified block once on the new engine,
runs its tests, and compares the result with its last result on the engine
before. It prints one line per block: it matches, it differs (with the first
row and column that differ), or it could not run. A block with no earlier
result is checked by its tests only. A block that differs is flagged for its
owner; nothing is demoted.
