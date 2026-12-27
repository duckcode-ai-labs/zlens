# ZLens

Governed analytics in your Snowflake account. Every answer carries a label: Certified, From Metrics or
AI-generated. ZLens declines when the data cannot answer, and you can check a number against your old
report before you certify it. It also has a semantic layer and Apps. This free app serves **one person**.
ZLens runs here, reads only what you grant it, and keeps its projects on a volume in your account.

New to ZLens? Follow the [step-by-step setup guide with screenshots](https://zlens.app/guides/snowflake-get-started.html):
Get, set up, ask, review and certify, in 20 short steps.

When you get the app, Snowflake gives it what it needs to run: a small compute pool, its own address,
and an extra-small warehouse for its queries. ZLens starts by itself.

In the SQL below, replace `ZLENS_APP` with your app's name (Snowsight shows it under **Apps**), and
`MY_DB`, `MY_SCHEMA` with yours. Until setup is done, ZLens's own page shows these lines with your
app's name filled in.

## Quick start

Run these in Snowsight as ACCOUNTADMIN, or as the role that installed the app. Where a step shows
several lines, run each line, or select them all and press **Run**: Snowsight's Run runs only the
statement at the cursor.

1. **Name the person who uses ZLens.** Open **Apps** in Snowsight's left menu, then this app, then its
   **Configurations** tab. Pick a warehouse at the top of the page first (Snowsight needs one to save).
   Then find **Snowflake user who uses ZLens**, select its **Review**, enter that person's Snowflake
   user name, and **Save**. Snowsight may list **Stage for ZLens backups (optional)** above it: leave
   that one for now. It takes a stage name, not a user (see **Backups** below). When the user is
   saved, the tab shows a green **Configured** badge with the name. If it still shows **Review**, open
   Review and Save again. Or in SQL:

   ```sql
   ALTER APPLICATION ZLENS_APP SET CONFIGURATION ZLENS_USER VALUE = 'THEIR_USER';
   ```

2. **Grant the data ZLens may read.** Repeat the schema lines for each schema ZLens should read, and the
   database line for each database (ZLens reads every database granted to it; you choose the schemas
   it reads when you open it):

   ```sql
   GRANT USAGE ON DATABASE MY_DB TO APPLICATION ZLENS_APP;
   GRANT USAGE ON SCHEMA MY_DB.MY_SCHEMA TO APPLICATION ZLENS_APP;
   GRANT SELECT ON ALL TABLES IN SCHEMA MY_DB.MY_SCHEMA TO APPLICATION ZLENS_APP;
   GRANT SELECT ON ALL VIEWS IN SCHEMA MY_DB.MY_SCHEMA TO APPLICATION ZLENS_APP;
   ```

3. **Let that person open it.** The role that installed the app can open it already. For another role,
   add it on the app's **Access management** page, or:

   ```sql
   GRANT APPLICATION ROLE ZLENS_APP.app_user TO ROLE THEIR_ROLE;
   ```

4. **Open it.** Press **Launch app** on the app's page in Snowsight (next section).

There's usually nothing to grant for Ask: Snowflake gives apps access to Cortex. If ZLens says Ask isn't
ready, it shows the one line to run.

## Try it on Snowflake's sample data

ZLens ships no data. To try it without your own tables, copy four tables of Snowflake's TPC-H sample
data into a database you own (about 1.7 million rows), then grant that database instead of step 2.

1. **Copy the sample tables.** Select all the lines, then press **Run**:

   ```sql
   CREATE DATABASE IF NOT EXISTS ZLENS_SAMPLE COMMENT = 'ZLens: copy of TPC-H SF1 sample data';
   CREATE SCHEMA IF NOT EXISTS ZLENS_SAMPLE.TPCH;
   CREATE OR REPLACE TABLE ZLENS_SAMPLE.TPCH.REGION   AS SELECT * FROM SNOWFLAKE_SAMPLE_DATA.TPCH_SF1.REGION;
   CREATE OR REPLACE TABLE ZLENS_SAMPLE.TPCH.NATION   AS SELECT * FROM SNOWFLAKE_SAMPLE_DATA.TPCH_SF1.NATION;
   CREATE OR REPLACE TABLE ZLENS_SAMPLE.TPCH.CUSTOMER AS SELECT * FROM SNOWFLAKE_SAMPLE_DATA.TPCH_SF1.CUSTOMER;
   CREATE OR REPLACE TABLE ZLENS_SAMPLE.TPCH.ORDERS   AS SELECT * FROM SNOWFLAKE_SAMPLE_DATA.TPCH_SF1.ORDERS;
   ```

   No `SNOWFLAKE_SAMPLE_DATA` database in your account? Create it from Snowflake's sample share first:

   ```sql
   CREATE DATABASE SNOWFLAKE_SAMPLE_DATA FROM SHARE SFC_SAMPLES.SAMPLE_DATA;
   ```

2. **Grant it to ZLens.** Select all the lines, then press **Run**:

   ```sql
   GRANT USAGE ON DATABASE ZLENS_SAMPLE TO APPLICATION ZLENS_APP;
   GRANT USAGE ON SCHEMA ZLENS_SAMPLE.TPCH TO APPLICATION ZLENS_APP;
   GRANT SELECT ON ALL TABLES IN SCHEMA ZLENS_SAMPLE.TPCH TO APPLICATION ZLENS_APP;
   ```

3. **Open ZLens.** It asks which schemas to read. TPCH holds 4 tables, so it is ticked already: press
   **Read these tables**. In seconds it says **Ready to ask**; the data checks run in the background,
   and within a minute or two the strip at the top says it drafted 4 models and 3 joins. Review the
   drafts and accept the ones that passed.

4. **Ask** "Which 5 nations had the most order revenue in 1997?" The answer is labeled **AI-generated**:
   five rows, UNITED STATES first at 1,419,081,800.96. Ask "What was our payroll in 1997?" and ZLens
   says **Not in this data** and runs no query.

5. **Certify it.** On the first answer, select **Save as saved query**, check its name and owner, and
   **Save draft**. ZLens says **Saved as a draft. Review it**: select **Review it** (it is also on the
   **Drafts** tab of **Saved queries**). Press **Run** and look at the five rows, read **How it's worked
   out** and **Checks**, then select **Certify** and **I reviewed it — certify**. Ask the first question
   again: the answer is now **Certified**. It runs the saved query you reviewed, not SQL that AI wrote.

   Optional, before you certify: compare it with the report you trust today. In the saved query's **⋯**
   menu, select **Compare with an old report** and upload the file. For this sample, save these lines as
   `old-report.csv`:

   ```csv
   N_NATIONKEY,N_NAME,ORDER_REVENUE
   24,UNITED STATES,1419081800.96
   9,INDONESIA,1414884578.36
   6,FRANCE,1409569148.24
   19,ROMANIA,1408772241.42
   13,JORDAN,1396943500.98
   ```

   ZLens says **Matches: 5 of 5 rows, every value**. It matches the file's columns to the answer's by
   name, ignoring case, spaces and underscores; if the answer's columns are named differently, change
   the file's first line to match. When you then certify, the receipt records the match. A match is
   not needed to certify.

6. **Clean up** when you are done:

   ```sql
   DROP DATABASE ZLENS_SAMPLE;
   ```

## The first open: what to expect

- **Press Launch app.** It opens a small ZLens page inside Snowsight. If ZLens has stopped (it stops
  itself after 60 idle minutes), the page starts it and shows the time so far: a start usually
  takes 2 to 3 minutes, and up to 20 minutes the first time after an install or update. Once
  Snowflake reports ZLens ready, the page shows **Open ZLens** and ZLens's address. It never offers
  the address before then.
- **If Snowsight asks you to select a warehouse** before the page opens, pick `ZLENS_APP_WH` (your
  app's name followed by `_WH`), the app's own warehouse: the page runs on it. Snowflake may ask this
  before it opens a Streamlit page that runs on a warehouse, as this one does, for example when your
  user has no default warehouse. If it then says you are missing a default warehouse, that is about
  your own Snowflake user's settings, not ZLens.
- **The page says when it last checked** ("Checked at 16:38 PST", in your Snowflake session's time
  zone). Once ZLens is ready it checks again every minute for 10 minutes, so a ZLens that stops or
  restarts shows as it is, and a stopped one is started again. Then it stops checking, so its
  warehouse can suspend; **Check again** checks once more.
- **If the page says "Set up ZLens first"**, it names the step that is missing and checks again every
  10 seconds for 10 minutes, so it moves on by itself once you save the user. After that, press
  **Check again**.
- **If the page says "One step is missing: grant ZLens a database"**, ZLens can read none of your
  data yet: run step 2's lines (select them all, then **Run**). The page sees the grant at its next
  check and then names the databases ZLens can read, next to the person it serves.
- **If the page looks greyed out** with a **Start** button at the top, Snowsight has put it to
  sleep: press **Start**, then **Check again**.
- **Reopening the page** from the app can first show Snowsight's cached copy of it for a few
  seconds, with the time of that copy's last check. The live page follows, and faded lines from the
  copy can stay under it for up to a minute.
- **Snowflake asks you to sign in again.** Open ZLens opens ZLens's own address in a new tab, and
  Snowflake signs you in there too. The sign-in page names it `SNOWSERVICES_INGRESS`. This is
  Snowflake's own sign-in. A browser that blocks pop-ups blocks Open ZLens too: copy the address
  from the page instead.
- **Close the launcher tab** once ZLens is open. While it stays open it keeps two warehouses running:
  the page's own (the page names it), on which it checks ZLens again for 10 minutes, and the one
  Snowsight shows at the top of the page, usually your own, on which Snowsight's calls for an open
  page run. Snowflake keeps an open page's warehouses running for about 15 minutes after its last use.
- **Not set up yet, or someone else:** until step 1 is done the page shows the setup steps, and it
  tells anyone but the named user that ZLens serves someone else, before starting anything.
- **The address on its own** (a bookmark, a link shared from Snowsight, or a sign-in that finishes
  after ZLens has stopped itself) does not wait: opened while ZLens is stopped or starting, Snowflake
  shows a plain page that reads `"service is not yet running (serviceStatus=PENDING)"`, and each
  reload asks you to sign in again. Start from **Launch app** instead.
- **In SQL,** this does the same as the page: it starts ZLens if it has stopped, waits until it is
  ready (the call can run for up to 4 minutes), and then gives the address:

  ```sql
  CALL ZLENS_APP.app_public.app_url();
  ```

- **Before a demo or a meeting,** start ZLens a few minutes ahead:

  ```sql
  CALL ZLENS_APP.app_public.start_app();
  ```
- **People limited to Streamlit:** an account that allows some users only Streamlit pages
  (`ALLOWED_INTERFACES`) lets them see the launcher, but not open ZLens itself.

Until steps 1 and 2 are done, whoever opens ZLens sees which of them is still missing. ZLens picks up
changes within a minute, without a restart. Anyone but the named user is told the app is set up for
one person.

## What ZLens does first

ZLens asks first, then reads fast, and does the slow work in the background:

1. **Choose your data.** The first time you open ZLens, it lists the schemas of every database granted
   to it, each with its tables, rows, size and how many tables declare their keys, and two estimates:
   reading the names (seconds to minutes) and the background checks (time and credits). With 100
   tables or fewer in all, every schema is ticked already; otherwise start with one area, under 100
   tables, and add more later. A schema that is not listed needs a grant (step 2); the list shows the
   lines with this app's name filled in.
2. **Read these tables.** ZLens reads names, types, comments and declared keys: no table is scanned.
   The page shows the tables read so far, and **Stop** stops it within seconds. When it is done, ZLens
   is **Ready to ask**: answers are labeled **AI-generated** until you review the drafts.
3. **The data checks, in the background.** Unless you untick **Check the data in the background**,
   ZLens then checks the keys, joins and rules behind the drafted models, smallest tables first, and
   builds the search index. Tables over 10 million rows are checked on a block sample, and the drafts
   say "checked on a sample". Each check has a 60-second limit: a table that runs over is listed, not
   waited for, with **Check this table now**. A strip at the top shows the counts as they go ("Checking
   keys and joins: 312 of 1,240 tables"); when the checks end, it points to the drafts in
   **Modeling**. Nothing is saved until you review them.
4. **Setup page.** **Settings » Database** shows every stage with its counts, the time so far, an
   estimate of the time left and of the warehouse credits, and what could not be checked. **Pause**
   stops the checks; **Resume** picks up where they stopped, asking nothing again that was already
   answered. A restart, ZLens's own idle stop or an upgrade resumes them the same way.
5. **Check faster (optional).** Before reading, you can have the background checks run on a Small or
   Medium size of the app's own warehouse (`<app>_WH`): about the same credits, sooner. It goes back
   to extra-small when the checks end. If Snowflake refuses the resize, the checks run on extra-small
   and the Setup page says why.

The launcher page shows the same status before ZLens opens ("ZLens is ready to ask. Background checks:
25%."). An install that was set up before keeps its models: nothing is read or drafted again on an
upgrade.

**Tables added later.** The grants in step 2 cover the tables and views that exist when you run them.
After you add tables or schemas, run those grant lines again for them, then in ZLens open
**Settings » Database**, tick them and press **Read these tables**.

## AI: Claude through Snowflake Cortex

- **Model.** ZLens asks Anthropic's **Claude Sonnet 5.5** (Cortex model `claude-sonnet-5-5`) through
  Snowflake Cortex, inside Snowflake. **Settings » AI provider** shows the model in use; its advanced
  fields can name another Claude model that Cortex offers in your account.
- **How it reaches Cortex.** Through the Cortex REST API, signed in with the app's own Snowflake token.
  Where Snowflake does not allow the REST API for the account, ZLens asks Cortex through SQL instead
  (`AI_COMPLETE`, in the app's own Snowflake session). **Settings » AI provider » Test** says which one
  answers.
- **Search by meaning.** ZLens finds the tables, columns and metrics a question means, not only the
  ones that share its words, with Cortex embeddings (`AI_EMBED`, model `snowflake-arctic-embed-l-v2.0`),
  inside your account. Indexing costs about a cent of Snowflake credits for a small project (about
  $0.35 for one with hundreds of tables, the first time; after that only new text is embedded). Turn
  it off in **Settings » AI provider » Search**.
- **Usually nothing to grant.** Snowflake gives apps access to Cortex, so the app's **Permissions** tab
  usually shows the `CORTEX_USER` database role as granted. An admin can restrict it, and where Claude is
  not in your account's region, Cortex needs cross-region inference.
- **Ask checks itself.** When ZLens starts, it asks Cortex for one word. If that fails, Ask, Settings and
  the launcher say "Ask is not ready" with the one line an `ACCOUNTADMIN` runs: the `CORTEX_USER` grant with
  your app's name, or the account's cross-region setting. While Ask is not ready, ZLens checks again every
  few minutes for an hour; **Check again** over Ask checks at once. Where Snowflake keeps the Cortex REST API
  off for the account, a working `AI_COMPLETE` counts as ready: nothing to do.
- **When Claude Sonnet 5.5 is not offered to your account**, Ask uses the next Claude model Cortex offers
  you (`claude-opus-5-5`, then `claude-sonnet-4-6`, then `claude-sonnet-4-5`), and **Settings » AI provider**
  says "Ask uses" that model. A model you name there is never replaced.
- **When Ask stops waiting** (its time limit, or you press Stop), ZLens cancels the Cortex query still
  running on the app's warehouse, so the warehouse stops too.

## Operations

### Stopping and starting

After 60 minutes with no one using it, ZLens stops by itself. Its projects are kept, and opening it
again starts it. Its compute pool suspends 10 minutes after that.

Stop it now:

```sql
CALL ZLENS_APP.app_public.stop_app();
```

Start it without opening it:

```sql
CALL ZLENS_APP.app_public.start_app();
```

Its address. When ZLens is stopped this starts it, and it waits until ZLens is ready (up to 4
minutes) before it answers:

```sql
CALL ZLENS_APP.app_public.app_url();
```

The launcher page (**Launch app**) uses three short calls instead, so it can show progress: the
first reads ZLens's state, its address, the person it serves, and setup's status with whether Ask is ready, and starts nothing; the second
lists, by name only, the databases ZLens can read (at most 5), so the page can say when none is
granted yet; the third starts a stopped ZLens and returns at once. Any user of the app may call them:

```sql
CALL ZLENS_APP.app_public.launcher_status();
CALL ZLENS_APP.app_public.launcher_data();
CALL ZLENS_APP.app_public.launcher_start();
```

### Backups

ZLens backs up its projects once a day, as it stops for the day, and keeps the last 7. They are listed
in **Settings » Backups**, or:

```sql
CALL ZLENS_APP.app_public.backups();
```

Take a backup now (ready in about a minute):

```sql
CALL ZLENS_APP.app_public.back_up_now();
```

Put one back, with a name from the list. ZLens stops and starts again in about three minutes.
Snowflake keeps the replaced volume for 7 days (a `SYS_BACKUP_ON_DELETE...` backup), so a restore can be
undone the same way:

```sql
CALL ZLENS_APP.app_public.restore_backup('<name>');
```

These backups are inside the app: **uninstalling it removes them**. To keep a copy that outlives the
app, give ZLens a stage of your own and name it on the **Configurations** tab ("Stage for ZLens
backups", as `MY_DB.MY_SCHEMA.ZLENS_BACKUPS`):

```sql
CREATE STAGE MY_DB.MY_SCHEMA.ZLENS_BACKUPS;
GRANT USAGE ON DATABASE MY_DB TO APPLICATION ZLENS_APP;
GRANT USAGE ON SCHEMA MY_DB.MY_SCHEMA TO APPLICATION ZLENS_APP;
GRANT READ, WRITE ON STAGE MY_DB.MY_SCHEMA.ZLENS_BACKUPS TO APPLICATION ZLENS_APP;
```

ZLens then copies its projects there once a day when something changed (`zlens-<app>-<date>.tar.gz`,
the last 14 kept). A new install whose project is empty offers to restore the newest one.

### History

Every time a saved query, App or notebook is saved in ZLens, ZLens keeps that version, with the Snowflake
user who saved it (an answer Ask drafted shows as "AI (Ask)" with the person who asked). There is nothing
to commit. The **History** page in ZLens's left bar lists every change; each saved query, App and notebook
has a **History** tab to compare two versions and restore one. Restoring saves the old version as the next
version, as a draft: certified versions and their receipts never change, and certifying stays its own step.
Removed items stay in History and can be restored while the app is installed.

History is kept inside the app, on its volume in your account, with no Git program and no outside
connection; the backups above copy it with the projects. **Settings** shows how much room it takes.

ZLens also copies a log of the changes, without any SQL, values or file content, to a view the
`app_admin` role can read. It is written in batches while ZLens's warehouse is already running, and as
ZLens stops for the day:

```sql
SELECT changed_at, changed_by, item, kind, version, change, certified
FROM ZLENS_APP.app_public.history
ORDER BY changed_at DESC;
```

If ZLens cannot write this log, History itself keeps working and ZLens logs one warning. The log also gets
a row when the keep-right check holds a certified answer (`held:` and the reason) and when a later check
finds it fixed (`released`), written by the check itself, `Keep-right check` as who.

### Certified answers in Snowflake

ZLens also keeps the list of its certified answers inside the app, so they can be found and read in
Snowflake without opening ZLens. There is one row per certified saved query, for its current certified
version only: its name, the question it answers, a short description, its certified SQL, its inputs, the
version, who certified it and when, and the tables it reads. A row is added when a saved query is
certified or gets a new certified version. It is removed when the saved query is withdrawn, or changed
after it was certified (until it is certified again). Each time ZLens starts it brings the whole list up
to date. Drafts and saved queries waiting for review are never listed.

The list holds definitions, never data values. Anyone with the `app_user` application role can read it,
certified SQL and questions included, as they can on ZLens's Saved queries page:

```sql
SELECT name, question, version, approver, certified_at, offered, not_offered_reason
FROM ZLENS_APP.app_public.certified_answers
ORDER BY name;
```

In the certified SQL, each input is a `?` marker, and `binds` names the input for each marker, so a value
is passed separately and never written into the SQL. The one exception is a row count after `LIMIT`, which
Snowflake does not take as a bind: the run tool writes it in as a whole number it has checked, from 1 to 1000.
A certified answer whose inputs cannot be
passed that way, or that has no question, is listed with `offered` false and the reason. For the keep-right
check below, an offered answer's `checks` column names the tables and columns it reads, its joins, whether it uses a
relative date, and the latest date it filters on. If ZLens cannot write the list, certifying and withdrawing keep
working and ZLens logs one warning.

### Certified answers in your agents

Your agents in Snowflake can answer from ZLens's certified answers, and say so. The app holds two tools, as
procedures and in one MCP server, `ZLENS_APP.APP_PUBLIC.ZLENS_TOOLS`. A Cortex Agent can use the server, or name the
two procedures as its tools; MCP clients such as Claude reach the server through Snowflake's MCP endpoint.

- `find_certified_answers` takes the question as it was asked and returns up to 20 certified answers that share
  words with it: each one's name, question, description, inputs, version and who approved it. No SQL, no data. When
  none fits, it says so, and the agent answers as usual without calling the result certified.
- `run_certified_answer` runs one by name, with values for its inputs, and returns its rows (at most 50) with its
  Certified line, for example "Certified: Net sales by channel (v2), for year 2024. Approved by Finance lead, 10 Dec 2026."
  The line names the answer, its version, the inputs used, who approved it and the day. It names the answer, not its
  example question, which may state another year or count. The agent is told to give the number and that line word
  for word.

The tools run inside Snowflake, also while ZLens is stopped, and ZLens makes no AI call for them. The run tool runs
the certified SQL as the person asking (restricted caller's rights): a role that cannot read a table gets no number
from it, and row access policies and masking apply as they would to that person. It takes only the inputs the answer
declares (a year, a date or a row count), checks each one, and passes it as a bound value, never written into the
SQL. A tool's answer stays well under the 32 KB an agent reads of it, and says when rows were cut. Try them in SQL:

```sql
CALL ZLENS_APP.app_public.find_certified_answers('What were net sales by channel last year?');
CALL ZLENS_APP.app_public.run_certified_answer('Net sales by channel', '{"year": 2024}');
```

The roles you granted the app role (step 3 of the quick start) may use them. Because the run tool reads data as the
person asking, the app also needs caller grants on what the certified answers read, once. The list's `tables_read`
column names those tables:

```sql
GRANT CALLER USAGE ON DATABASE MY_DB TO APPLICATION ZLENS_APP;
GRANT CALLER USAGE ON SCHEMA MY_DB.MY_SCHEMA TO APPLICATION ZLENS_APP;
GRANT CALLER SELECT ON TABLE MY_DB.MY_SCHEMA.MY_TABLE TO APPLICATION ZLENS_APP;
```

**Their warehouse.** The tools run on the app's own extra-small warehouse, `ZLENS_APP_WH`, which the app lets
`app_user` use for them. To run them on one of yours instead, grant it to the app as a caller grant, then name it (as
`app_admin`). The app keeps the choice through upgrades and makes the MCP server again with it; an empty name goes
back to the app's own warehouse. The roles that ask need USAGE on your warehouse:

```sql
GRANT CALLER USAGE ON WAREHOUSE MY_WH TO APPLICATION ZLENS_APP;
CALL ZLENS_APP.app_public.set_agent_tools_warehouse('MY_WH');
```

Moving the tools to your warehouse takes back `app_user`'s use of `ZLENS_APP_WH`. So to move back later, run
`set_agent_tools_warehouse('')` while using a warehouse of your own, not `ZLENS_APP_WH`: on that one the call fails
with "No warehouse is selected".

**If a feature policy blocks MCP servers.** A Snowflake feature policy can stop apps from creating MCP servers. The
app then installs and upgrades as usual without its server, and an agent can still name the two procedures as its
tools.

**The "Use in your agents" page.** In ZLens, Saved queries » Certified » **Use in your agents** gives all of this
filled in for your app: the grants for your admin, with the caller grants for the tables your certified answers read,
the entries for your agent's spec (the MCP server first, then the two procedures by name), and the lines for its
instructions. It also says how many answers are in the list, which are not offered to agents and why, whether
Snowflake made the MCP server, and which warehouse the tools run on. ZLens applies none of it. It does not check the
app's caller grants; the page gives your admin the lines to check them.

The instruction lines tell the agent to call `find_certified_answers` before it answers with a number, and to give
a Certified line word for word: the run tool's, or one a result already carries in a column named `certified`. The
agent says an answer is not certified only when `find_certified_answers` was called and nothing fit. A question
worded exactly as a certified answer ZLens sent to one of your semantic views is answered from that view's verified
query, which carries the Certified line in that column; one sent before ZLens added the column has none until it is
sent again.

### The keep-right check

A certified answer is approved logic, not a frozen number. The keep-right check re-runs each certified answer
inside Snowflake, as the app, with the inputs it was certified with, and looks for a break in that logic. A number
that grows or dips never holds an answer. Only a break holds it:

- it stops running: a table it reads was dropped or its access removed, or a value is no longer recognized as the
  number or date it reads it as (division by zero, a number out of range or any other data error holds nothing);
- a column it references is gone, or changed from a number to text, a date or another kind of value (a change of
  size or precision does not count);
- a join key that was unique when it was approved now has duplicates, so the join counts rows twice;
- it returns nothing where it returned rows, for an answer about a past period (every date it filters on is before
  this month). An answer with no date, such as open tickets or overdue invoices, or about the current period, may be
  empty, and is never held for it.

An answer about a past period (every date it filters on is before this month) whose total moved by more than 1%, or
whose row count changed, is only a note to the approver, never a hold. A time-out, a warehouse problem or an error the
check cannot place holds nothing: the answer is "not checked" that time. When unsure, the check does not hold.

The first check of each certified version is its baseline: the type of each column it references, its join key
counts, whether it returned rows, and for a past period its row count and the total of each numeric column (numbers,
never rows). After that, an answer is re-run only when a table it reads changed, or once a week. The check runs at
most 100 answers at a time, the least recently checked first. It starts no new answer after 12 minutes and no new
query after 14, and a run stops after 15 minutes; an answer still running then is not checked that day, and the rest
go first next time. It needs no AI call. ZLens runs it when it starts (if the last check is over a day old), once a day while it runs, right after an
answer is certified, and from **Check now** on Saved queries. It runs while ZLens is stopped too, so you can run it
yourself as `app_admin`. ZLens calls it with a statement timeout of 900 seconds for that call only; when you call it,
your session's statement timeout applies, and the first line below gives it the same 15 minutes:

```sql
ALTER SESSION SET STATEMENT_TIMEOUT_IN_SECONDS = 900;
CALL ZLENS_APP.app_public.keep_right_check();
CALL ZLENS_APP.app_public.keep_right_check('Net sales by channel');
```

**A held answer** is not called certified anywhere ZLens controls. In ZLens, Ask, Apps and notebooks treat it as a
certified saved query edited after its certification: waiting to be certified again. Saved queries lists it under
Certified as held, with what broke and when, and **Edit**, **Certify again** and **Withdraw**. "What changed since your
last visit" lists it too, and **Use in your agents** counts the held answers. `find_certified_answers` still lists it, marked held with the reason, and `run_certified_answer` returns
status `held` with the reason, without running it: no number and no Certified line. Certifying it again (a new
version) clears the hold; so does a later check that finds it fixed. If it was sent to one of your semantic views,
ZLens offers the view's owner a removal script with the reason, and never runs it. The holds are readable by anyone
with `app_user`:

```sql
SELECT name, version, held, held_reason, held_since
FROM ZLENS_APP.app_public.certified_answer_holds
WHERE held;
```

A past-period note shows only on the answer's card in Saved queries and in "What changed", for its approver. Saved
queries shows the last check's time and its warehouse time beside **Check now**.

**On days nobody opens ZLens**, nothing runs the check unless your admin makes a daily task of their own that calls
it. **Use in your agents** gives the lines to make, pause and drop one, in a database of yours, on the app's
warehouse; they set `USER_TASK_TIMEOUT_MS = 900000`, the same 15 minutes ZLens's own call has. The task is yours: you see it, you pay for it and you stop it. The app owns no task and asks for no
task privilege.

It runs on the warehouse in use, and does nothing on a call within a day of the last full check when ZLens starts
or makes its daily call. The outcomes are kept in the app's own `core.keep_right` table, the baselines in
`core.keep_right_baselines` and each run in `core.keep_right_runs`; nobody is granted these tables. ZLens shows the
outcomes on its own pages.

### What it costs to run

The app is free. Snowflake bills your account for what it uses:

- its compute pool: one `CPU_X64_XS` node while ZLens runs (Snowflake's rate is about 0.06 credits an
  hour), and nothing once it has stopped and the pool has suspended;
- its warehouse: extra-small, and it suspends after 60 seconds with no queries. The launcher page
  runs on it too: an open launcher keeps that warehouse running while it checks (up to 10 minutes
  once ZLens is ready) and for about 15 minutes after that. Snowsight's own calls for the open page
  run on the warehouse shown at the top of the page, usually your own, for as long, so close the
  launcher tab once ZLens is open;
- the list of certified answers above: a short write on that warehouse when ZLens starts (none while
  there is no certified answer), and when a saved query is certified or withdrawn;
- the keep-right check, on the app's warehouse: once a day while ZLens runs, plus Check now and right after a
  certify. Each day it runs once each certified answer whose tables changed. On an active account tables change
  every day, so that is most of your certified answers. The first check of a new certified version also counts the
  rows of each join key it uses. A run stops after 15 minutes (an answer still running then is not checked that
  day), about a quarter credit at most on an extra-small warehouse. A quiet day, when no table changed, is about a minute. An
  answer whose tables did not change is re-run once a week. Nothing runs while there is no certified answer. Check
  now on Saved queries shows the warehouse time of the last check;
- the agent tools: a few short queries for each call, as the person asking, on the tools' warehouse (the
  app's own unless an admin set another); no compute pool and no AI call by ZLens. Opening the "Use in
  your agents" page reads one row of the app's own table on the app's warehouse;
- Cortex: the questions asked, and search by meaning;
- storage: the app's 10Gi block volume, the daily snapshots ZLens keeps of it (the newest 7), and
  any backups you copy to your own stage, all billed as Snowflake storage.

An open ZLens tab does not keep it running: ZLens stops after 60 minutes with no one using it.

## Privileges

The app asks for three account privileges, each shown on its **Permissions** tab: `BIND SERVICE
ENDPOINT` (its own address), `CREATE COMPUTE POOL` (one small pool) and `CREATE WAREHOUSE` (its own
extra-small warehouse). The tab usually also shows the `SNOWFLAKE.CORTEX_USER` database role for Claude
as granted: Snowflake gives apps access to Cortex, so there's usually nothing to grant for it. The app
creates no listings,
shares or external access integrations.

When you press **Get**, Snowflake's dialog also lists, under **Future upgrades**, privileges a later
version could be granted without asking again: `EXECUTE TASK`, `EXECUTE MANAGED TASK`,
`CREATE DATABASE`, `CREATE EXTERNAL ACCESS INTEGRATION`, `CREATE SECURITY INTEGRATION`,
`CREATE SHARE` and `CREATE LISTING`. Snowflake shows that list for every app that asks for its
privileges this way (manifest version 2, automatic grants), minus what the app already asks for.
ZLens asks for none of them, and we do not plan to: it reads only what you grant it, and writes only
inside its own app and to a backup stage you name. A patch cannot add one.

A Snowflake feature policy can stop the app from creating databases and tasks, two of the objects
in that list. It does not cover shares, listings or integrations. ZLens creates neither, so it
works the same with this policy attached. Run as ACCOUNTADMIN, with a database and schema of yours
to hold the policy:

```sql
CREATE FEATURE POLICY MY_DB.MY_SCHEMA.ZLENS_NO_NEW_OBJECTS
  BLOCKED_OBJECT_TYPES_FOR_CREATION = (DATABASES, TASKS);
ALTER APPLICATION ZLENS_APP SET FEATURE POLICY MY_DB.MY_SCHEMA.ZLENS_NO_NEW_OBJECTS;
```

Snowflake's documentation on feature policies for Native Apps has the details.

The app also creates one MCP server, for your agents (see **Certified answers in your agents**). A feature policy
that blocks MCP servers leaves the app working without it.

Its one Streamlit page, the launcher that **Launch app** opens, runs on that same warehouse and
calls only the app's own procedures `app_public.launcher_status()`, `app_public.launcher_data()` and
`app_public.launcher_start()`, and reads the app's name, the time, the name of the warehouse it runs
on and the names of the databases granted to the app; it reads none of your data.

## What ZLens reaches, sends, stores and logs

- **Endpoints.** One: `ui` (port 3474), ZLens's web page and its API, at the address the launcher page and `app_url()` give.
  Snowflake signs people in before any request reaches it, and ZLens serves only the user named on
  the Configurations tab. There is no other way in.
- **Internet.** None. The app asks for no external access integration, and ZLens runs with downloads,
  installs and update checks turned off: everything it runs is in the app's image, and it loads no code or
  models at run time. It calls no outside service (no dbt Cloud, no Git repository, no MCP servers or
  hosted connectors; no Slack, email or webhook deliveries).
  Nothing is sent to the app's provider.
- **Your data.** ZLens reads table and column descriptions and runs read-only queries, as the app, on only
  the database you granted, with its own warehouse. Every query carries a `QUERY_TAG` and shows in your `QUERY_HISTORY`.
- **AI.** Questions go to Claude (`claude-sonnet-5-5`) through Snowflake Cortex, inside Snowflake. A prompt
  holds the question, table and column names, metric definitions, and sometimes rows of a query result.
  Cortex may process it in another Snowflake region if your account allows cross-region inference. The
  app's provider never receives prompts or replies, and trains nothing on them.
- **Stored.** On the app's 10Gi block volume in your account: ZLens's project (connection settings,
  metrics, notebooks, Apps), every saved version of its saved queries, Apps and notebooks (History), the
  questions asked with their answers and SQL, run history, cached descriptions of your tables, and backups
  of the project from before each upgrade. In the app's own `core.history_log` table: the change log above.
  In its `core.certified_answers` table: the list of certified answers above, with their questions and
  certified SQL, and no data values. In its `core.agent_tools` table: the warehouse the agent tools use, and whether
  their MCP server was made. In its `core.keep_right`, `core.keep_right_baselines` and `core.keep_right_runs` tables:
  the keep-right check above, its outcomes, its baselines (column types, key counts, and for a past period its row
  count and totals; never rows) and its runs (with the first change token and the first column list each run could
  not read, as Snowflake's error names them). All of it stays until the app is uninstalled; uninstalling deletes it.
- **Agent tools.** The two procedures and the MCP server above run inside Snowflake and call nothing outside it.
  The run tool reads data as the person asking, never as the app. ZLens keeps no record of who asked what; your
  `QUERY_HISTORY` shows each query under the person's role.
- **Logged.** Start-up messages, warnings and errors, to your account's event table if you have one.
  Questions, SQL and query results are not logged.

How every part connects: [ARCHITECTURE.md](https://github.com/duckcode-ai-labs/zlens/blob/main/deploy/snowflake-app/ARCHITECTURE.md).
