# The ZLens app for Snowflake: architecture and data flow

ZLens runs as a Snowflake Native App with containers, entirely inside the customer's (consumer's)
Snowflake account. It has one container, one public endpoint, no external access integration, and no
connection to the provider. This page shows every component and every flow of information between
them. The files it describes are in this folder: [`app/manifest.yml`](app/manifest.yml),
[`app/marketplace.yml`](app/marketplace.yml) (the compute pool the app needs, shown on its listing),
[`app/setup.sql`](app/setup.sql), [`app/zlens.yaml`](app/zlens.yaml).

```mermaid
flowchart TB
  person(["Signed-in user (browser)"])
  admin(["Consumer admin (Snowsight / SQL)"])
  agents(["Their agents (Cortex Agents, MCP clients)"])

  subgraph consumer["Consumer's Snowflake account"]
    ingress["Snowflake ingress<br/>Snowflake sign-in + endpoint role check"]
    subgraph app["The installed application"]
      direction LR
      procs["Configurations tab (the person)<br/>start_app · stop_app · app_url<br/>backups · back_up_now · restore_backup"]
      zlens["Service core.zlens<br/>container zlens: ZLens server<br/>endpoint ui, port 3474<br/>on compute pool APP_POOL"]
      volume[("Block volume 10Gi<br/>/workspace<br/>project + history")]
      tools["MCP server app_public.zlens_tools<br/>find_certified_answers · run_certified_answer"]
    end
    subgraph objects["Snowflake services and the consumer's objects"]
      direction LR
      token["Service OAuth token<br/>/snowflake/session/token"]
      data[("Granted database<br/>SELECT only;<br/>the app's own warehouse")]
      cortex["Snowflake Cortex<br/>Claude models"]
      events[("Event table<br/>if the consumer has one")]
    end
  end

  outside["Provider (DuckCode AI Labs) and the internet"]

  person -- "1 HTTPS" --> ingress
  ingress -- "2 request + Sf-Context-Current-User" --> zlens
  admin -- "3 set · CALL" --> procs
  procs -- "4 create · resume · suspend" --> zlens
  zlens -- "5 reads" --> token
  zlens -- "6 read-only SQL" --> data
  zlens -- "7 prompts: REST API, or AI_COMPLETE in SQL" --> cortex
  zlens <-- "8 project files" --> volume
  zlens -- "9 stdout · stderr" --> events
  agents -- "10 tool calls, as the person asking" --> tools
  tools -- "10 certified SQL, as the person asking" --> data
  zlens -. "no connection" .-x outside
```

## The flows

| # | From → to | What moves | How it is controlled |
|---|---|---|---|
| 1 | User's browser → Snowflake ingress | Page and API requests to the app's address (`*.snowflakecomputing.app`) | HTTPS. Snowflake signs the user in and lets through only roles holding the service's endpoint role, which the app grants to application role `app_user`; the consumer grants `app_user` to their roles. The ingress ends a connection after 90 seconds without activity, so a long Ask answer's stream sends a keep-alive line every 15 seconds; if the stream still drops, the page follows the same run by its id ([`sse-keep-alive.ts`](../../apps/cli/src/sse-keep-alive.ts)) |
| 2 | Ingress → ZLens container (port 3474, endpoint `ui`) | The same requests, with `Sf-Context-Current-User` naming the signed-in user | The ingress sets that header and replaces any copy a client sends. ZLens trusts it only inside a Snowflake container (the token file below exists) and serves only the one user the admin entered on the app's Configurations tab (an application configuration value, read while running); anyone else gets 403. Until the person is entered and a database granted, it shows the steps instead ([`snowflake-ingress.ts`](../../apps/cli/src/snowflake-ingress.ts), [`snowflake-app-settings.ts`](../../apps/cli/src/snowflake-app-settings.ts)) |
| 3 | Consumer admin → the app | The person and the optional backup stage (Configurations tab); `start_app()`, `stop_app()`, `app_url()`, `backups()`, `back_up_now()`, `restore_backup()`, `set_agent_tools_warehouse()` | The configuration values and every procedure but `app_url()` (and the agent tools in flow 10) belong to application role `app_admin`; `app_url()` to `app_user`. `app_url()` reads the service's state (`SHOW SERVICES`): when ZLens is stopped it resumes the pool and the service, and while ZLens starts it waits until the service is ready (`SYSTEM$WAIT_FOR_SERVICES`, at most 240 seconds) before it gives the address, so the address does not open on Snowflake's "service is not yet running" page; still not ready by then, it says so, with the wait |
| 4 | Setup script and procedures → warehouse, compute pool, service | At install the setup script creates the app's own warehouse, the pool and `core.zlens` from `zlens.yaml`, and ZLens starts; an upgrade moves the service to the new version; `stop_app()` suspends; ZLens also suspends itself after 60 idle minutes (`idle_minutes` in `core.ensure_zlens`), and opening its address starts it again | The three privileges the manifest requests, which Snowflake grants at install (`manifest_version: 2`): `CREATE COMPUTE POOL`, `BIND SERVICE ENDPOINT`, `CREATE WAREHOUSE` |
| 5 | Container → `/snowflake/session/token` | The service's own OAuth token | Issued and refreshed by Snowflake; ZLens rereads it for each connection. No passwords or keys are stored |
| 6 | Container → the app's warehouse and the consumer's data | Read-only SQL: table and column metadata, and the queries that answer questions, on the app's own extra-small warehouse. Writes go only to the app's own tables. History's change log (V15) goes into `core.history_log`: who changed which item, when, its version and kind of change, never SQL, values or file content; in batches while that warehouse is already running, or at the daily stop. The list of certified answers for agents goes into `core.certified_answers`: one row per certified saved query, its current certified version only, with its name, question, short description, certified SQL (each input a `?` bind marker), inputs, version, approver, certification time and the tables it reads; never data values. A row is written when an answer is certified or gets a new certified version and removed when it is withdrawn or changed after certification, and the table is brought up to date each time ZLens starts (with no certified answers and an empty table, nothing is written). Anyone with application role `app_user` can read that list, certified SQL included, through the view `app_public.certified_answers`; nobody is granted the table itself. Every query carries a `QUERY_TAG` and the application name, visible in `QUERY_HISTORY` | Runs as the application, so it sees only what the consumer granted: `USAGE` on one database and its schemas, and `SELECT` on their tables and views. ZLens finds the database granted to it (`SHOW DATABASES` as the app) |
| 7 | Container → Snowflake Cortex | Prompts (questions, table and column names, the semantic model, and sometimes query results) and Claude's replies; model `claude-sonnet-5-5` unless the person names another Claude model in Settings. Search by meaning sends table, column and metric text to `AI_EMBED` (`snowflake-arctic-embed-l-v2.0`) | Two routes, both inside Snowflake. First the Cortex REST API, signed in with the service token. Where Snowflake refuses the REST API for the account (HTTP 403, error `003001`), ZLens asks Cortex through SQL instead: `AI_COMPLETE` in the app's own Snowflake session, on its warehouse, and tries REST again after 15 minutes ([`claude-cortex.ts`](../../packages/dql-agent/src/providers/claude-cortex.ts)). Steps that need tool calls have no SQL route and say so. The manifest requests the `SNOWFLAKE.CORTEX_USER` database role. Every app already holds it through Snowflake's `SNOWFLAKE.APP_PUBLIC` application role, so the consumer usually grants nothing: the app's Permissions tab usually shows it as granted, though `SHOW GRANTS TO APPLICATION` does not list it (V18 test: Ask was ready on a fresh install with no grant). If ZLens's own Cortex check fails, ZLens shows the one line an `ACCOUNTADMIN` runs. Cortex may process a prompt in another Snowflake region only if the consumer's account allows cross-region inference |
| 8 | Container ↔ block volume `/workspace` | The ZLens project: connection settings, semantic model, certified blocks, notebooks, Apps; and `.dql/`: the catalog cache, questions and answers with their SQL, run history, History (a version of every save of a saved query, App or notebook, in a repository of its own under `.dql/history`; no Git program), and the three latest pre-upgrade backups | The volume belongs to the service in the consumer's account. It survives suspend, resume and upgrades. Snowflake deletes it only when the service is dropped with `FORCE` (it refuses a plain `DROP SERVICE` while the volume holds data that has no snapshot) |
| 9 | Container → event table | Operational messages on stdout and stderr: start-up, warnings, errors | Collected only if the consumer has an event table. ZLens does not log question text, SQL or result rows; an error message can name a table or column |
| 10 | The consumer's agents → the app's agent tools | A question's words to `find_certified_answers`; an answer's name and its input values to `run_certified_answer`. Back: up to 20 certified answers (name, question, description, inputs, version, approver; no SQL, no data), or the answer's rows (at most 50) with its Certified line, which names the answer (not its example question), its version, the inputs used, who approved it and the day | Both procedures are granted to `app_user` and held by the MCP server `app_public.zlens_tools` (`GENERIC` procedure tools), which Cortex Agents use, and MCP clients through Snowflake's MCP endpoint; an agent can also name the procedures as its tools. `find_certified_answers` runs with the app's rights and reads only `core.certified_answers`. `run_certified_answer` is `EXECUTE AS RESTRICTED CALLER`: it runs the certified SQL as the person asking, within the caller grants the consumer gave the app, so a role that cannot read a table gets no number, and row access policies and masking apply. Such code cannot read `core`, so it reads the list through the view `app_public.certified_answers`. Inputs are only the declared ones, checked (a year, a date or a row count, within limits) and bound with `EXECUTE IMMEDIATE ... USING`, never written into the SQL. A result stays well under the 32 KB an agent reads. The server is made at install and upgrade on the tools' warehouse: the app's own `<app>_WH`, on which `app_user` is granted USAGE, unless an admin set another with `set_agent_tools_warehouse()`; the choice is kept in `core.agent_tools`. Another warehouse takes back `app_user`'s USAGE on `<app>_WH`, so the call that moves back must run on a warehouse of the admin's own. If Snowflake refuses the server (a feature policy can block MCP servers), setup records it in `core.agent_tools` and carries on, and the procedures still work by name. No ZLens container and no model call; nothing leaves Snowflake. ZLens's "Use in your agents" page shows what to copy for this (the grants, including caller grants on the tables `tables_read` names, the agent spec, the instruction lines) and applies none of it; it reads row 1 of `core.agent_tools` when opened, and does not check the app's caller grants |
| – | Container → provider, internet | Nothing | No external access integration is requested, so the service has no outbound internet. The image also runs with `ZLENS_NO_EGRESS=1`: no update checks, nothing downloaded or installed at run time (the Snowflake driver is in the image; no MetricFlow, no embedding models), no dbt Cloud, no Git repository or remote, no MCP servers or hosted connectors, no Slack, email or webhook deliveries. The server refuses those settings, and Settings does not offer them ([`deployment-locks.ts`](../../apps/cli/src/deployment-locks.ts)) |

## Components

| Component | What it is |
|---|---|
| Container `zlens` | The ZLens server (Node.js 24 on distroless `gcr.io/distroless/nodejs24-debian13`, pinned by digest: no shell, package manager or build tools), running as an unprivileged user (uid 1000), built from the `snowflake-app` stage of this repository's [`Dockerfile`](../../Dockerfile) with the Snowflake Node.js driver included. Code in the image: `/opt/dql` (server and CLI), `/opt/dql/templates/starter`, `/opt/zlens/drivers`, `/opt/zlens/snowflake-entrypoint.mjs` (start-up). It runs no other program: the daily copy to the backup stage is a .tar.gz written and unpacked in Node ([`project-archive.ts`](../../apps/cli/src/project-archive.ts)), and [`scan-image.sh`](scan-image.sh) fails an image whose code runs a program it lacks ([`check-programs.mjs`](check-programs.mjs)) |
| Service `core.zlens` | One container; one endpoint `ui` on port 3474 (`public: true`, reached only through the ingress); readiness probe `GET /api/health` on port 3474, called by Snowflake inside the service |
| Compute pool `<application name>_POOL` (`APP_POOL` in the diagram) | `CPU_X64_XS`, one node, created at install and listed in `marketplace.yml`; suspends 10 minutes after its service stops (`stop_app()`, or ZLens stopping itself after 60 idle minutes) |
| Warehouse `<application name>_WH` | The app's own, created at install: `XSMALL`, suspends after 60 seconds idle. Also the agent tools' warehouse unless an admin sets another; while it is theirs, `app_user` is granted USAGE on it |
| MCP server `app_public.zlens_tools` | The agent tools `find_certified_answers` and `run_certified_answer`, for the consumer's agents (flow 10). Made by `core.make_agent_tools()` at install and upgrade, with USAGE granted again to `app_user` each time; whether Snowflake made it is recorded in `core.agent_tools` |
| Block volume | 10Gi at `/workspace` |
| Application roles | `app_admin` (includes `app_user`) and `app_user` |
| Schemas | `core` (the service, `ensure_zlens`, `make_agent_tools`, and the tables `history_log`, `setup_status`, `certified_answers` and `agent_tools`) and the versioned `app_public` (`start_app`, `stop_app`, `app_url`, `backups`, `back_up_now`, `restore_backup`, `find_certified_answers`, `run_certified_answer`, `set_agent_tools_warehouse`, the views `history` and `certified_answers`, and the MCP server `zlens_tools`) |

The app has no UDFs, no external functions, no external access integrations, and no network rules.
It reads no data from the provider's account.
