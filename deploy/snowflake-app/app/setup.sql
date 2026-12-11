-- ZLens for Snowflake: the free, one-person app, set up in Snowsight. Snowflake grants it a compute
-- pool, its address and a warehouse at install (manifest_version 2); the admin enters the person on
-- the Configurations tab and grants it one database. ZLens starts at install, reads both while it
-- runs, and stops itself after 60 idle minutes (opening it starts it again).
CREATE APPLICATION ROLE IF NOT EXISTS app_admin;
CREATE APPLICATION ROLE IF NOT EXISTS app_user;
GRANT APPLICATION ROLE app_user TO APPLICATION ROLE app_admin;

CREATE SCHEMA IF NOT EXISTS core;
GRANT USAGE ON SCHEMA core TO APPLICATION ROLE app_user;
CREATE OR ALTER VERSIONED SCHEMA app_public;
GRANT USAGE ON SCHEMA app_public TO APPLICATION ROLE app_user;

-- Who uses ZLens: entered on the app's Configurations tab (or ALTER APPLICATION ... SET CONFIGURATION
-- zlens_user VALUE = '...'). ZLens reads it on every sign-in; until it is set, ZLens shows the steps.
--
-- Snowsight does not list the configurations in the order this script defines them: it shows
-- ZLENS_BACKUP_STAGE above ZLENS_USER, as SHOW CONFIGURATIONS does (by name, it seems; Snowflake documents no
-- order and no way to set one). In the V18 test a first-time admin typed the user into the backup stage.
-- Renaming either would lose the values installed apps hold, so each description says first whether it is
-- required, and the README and the launcher name the user's row. The stage's description stays no longer than the
-- 224 characters V18 installed with (Snowflake documents no limit for it; privilege descriptions stop at 200).
ALTER APPLICATION SET CONFIGURATION DEFINITION zlens_user
  TYPE = STRING
  LABEL = 'Snowflake user who uses ZLens'
  DESCRIPTION = 'Required. The one Snowflake user this free app serves (their user name, for example JSMITH). Anyone else who opens ZLens is refused.'
  APPLICATION_ROLES = (app_admin)
  SENSITIVE = FALSE;

-- Optional: a stage the customer owns where ZLens puts a daily copy of its projects, which outlives
-- an uninstall. The admin creates it, grants the app USAGE on its database and schema and READ, WRITE
-- on the stage (the three grants in the README), and names it here.
ALTER APPLICATION SET CONFIGURATION DEFINITION zlens_backup_stage
  TYPE = STRING
  LABEL = 'Stage for ZLens backups (optional)'
  DESCRIPTION = 'Optional: leave it empty unless you made a backup stage. A stage name, not a user: MY_DB.MY_SCHEMA.ZLENS_BACKUPS. Grant this app USAGE on its database, USAGE on its schema, and READ, WRITE on the stage.'
  APPLICATION_ROLES = (app_admin)
  SENSITIVE = FALSE;

-- ZLens's own warehouse, compute pool and service: created at install, moved to the new version at
-- an upgrade (a stopped service stays stopped), and started when resume is TRUE.
--
-- idle_minutes: ZLens stops its own service after this many minutes with no one using it (projects
-- are kept; opening it starts it again). The compute pool then suspends AUTO_SUSPEND_SECS later.
-- Longer costs more: the pool's one CPU_X64_XS node bills about 0.06 credits an hour while it runs.
-- Shorter means more cold starts: each usually takes 2 to 3 minutes, with the pool suspended or not
-- (V13 test, 1.7 to 2.6 minutes), and up to 20 minutes the first time after an install or update,
-- likely while Snowflake fetches the new image (14 and 15 minutes after an update in our tests; a fresh install
-- about 8). An upgrade applies a new value here; the pool's own settings are set only when it is
-- created.
CREATE OR REPLACE PROCEDURE core.ensure_zlens(resume BOOLEAN)
RETURNS VARCHAR
LANGUAGE SQL
AS
$$
DECLARE
  app VARCHAR;
  pool VARCHAR;
  wh VARCHAR;
  env VARCHAR;
  idle_minutes VARCHAR DEFAULT '60';
BEGIN
  app := CURRENT_DATABASE();
  pool := app || '_POOL';
  wh := app || '_WH';
  EXECUTE IMMEDIATE 'CREATE WAREHOUSE IF NOT EXISTS ' || :wh
    || ' WAREHOUSE_SIZE = XSMALL AUTO_SUSPEND = 60 AUTO_RESUME = TRUE INITIALLY_SUSPENDED = TRUE';
  env := REPLACE(TO_JSON(OBJECT_CONSTRUCT(
    'ZLENS_SNOWFLAKE_WAREHOUSE', :wh,
    'ZLENS_SNOWFLAKE_APP_SETTINGS', '1',
    'ZLENS_SNOWFLAKE_APP_USER_CONFIGURATION', 'ZLENS_USER',
    'ZLENS_SNOWFLAKE_APP_NAME', :app,
    'ZLENS_SNOWFLAKE_SERVICE', :app || '.CORE.ZLENS',
    'ZLENS_SNOWFLAKE_IDLE_SUSPEND_MINUTES', :idle_minutes,
    'ZLENS_MODEL_PROVIDERS', 'cortex',
    -- Meaning-based search through Cortex (AI_EMBED), unless the person turns it off in Settings.
    'ZLENS_EMBEDDINGS', 'cortex')), '''', '');
  CREATE COMPUTE POOL IF NOT EXISTS IDENTIFIER(:pool)
    MIN_NODES = 1 MAX_NODES = 1 INSTANCE_FAMILY = CPU_X64_XS
    AUTO_RESUME = TRUE AUTO_SUSPEND_SECS = 600;
  EXECUTE IMMEDIATE 'CREATE SERVICE IF NOT EXISTS core.zlens IN COMPUTE POOL ' || :pool
    || ' FROM SPECIFICATION_TEMPLATE_FILE = ''zlens.yaml'' USING (env => ''' || :env || ''')';
  EXECUTE IMMEDIATE 'ALTER SERVICE core.zlens FROM SPECIFICATION_TEMPLATE_FILE = ''zlens.yaml'' USING (env => ''' || :env || ''')';
  IF (resume) THEN
    BEGIN
      ALTER COMPUTE POOL IDENTIFIER(:pool) RESUME;
    EXCEPTION WHEN OTHER THEN NULL;  -- already running
    END;
    BEGIN
      ALTER SERVICE core.zlens RESUME;
    EXCEPTION WHEN OTHER THEN NULL;  -- already running
    END;
  END IF;
  GRANT SERVICE ROLE core.zlens!ALL_ENDPOINTS_USAGE TO APPLICATION ROLE app_user;
  RETURN 'ok';
END;
$$;

CALL core.ensure_zlens(FALSE);

-- Starts ZLens again after stop_app() (opening its address also starts it).
CREATE OR REPLACE PROCEDURE app_public.start_app()
RETURNS VARCHAR
LANGUAGE SQL
AS
$$
BEGIN
  CALL core.ensure_zlens(TRUE);
  RETURN 'ZLens is starting: usually 2 to 3 minutes, and up to 20 minutes the first time after an install or update. CALL app_public.app_url() waits until it is ready, then gives its address.';
END;
$$;
GRANT USAGE ON PROCEDURE app_public.start_app() TO APPLICATION ROLE app_admin;

-- Stops ZLens and its compute pool; projects and history stay on its volume. start_app() resumes.
CREATE OR REPLACE PROCEDURE app_public.stop_app()
RETURNS VARCHAR
LANGUAGE SQL
AS
$$
DECLARE
  pool VARCHAR;
BEGIN
  pool := CURRENT_DATABASE() || '_POOL';
  ALTER SERVICE IF EXISTS core.zlens SUSPEND;
  ALTER COMPUTE POOL IF EXISTS IDENTIFIER(:pool) SUSPEND;
  RETURN 'ZLens stopped. Its projects are kept; opening it, or CALL app_public.start_app(), starts it again.';
END;
$$;
GRANT USAGE ON PROCEDURE app_public.stop_app() TO APPLICATION ROLE app_admin;

-- ZLens's address in the browser (Snowflake signs the person in there). Opening the address while
-- ZLens is stopped or starting shows Snowflake's own "service is not yet running" page, and each
-- reload of that page asks the person to sign in again. So when ZLens is stopped this starts it,
-- and while it starts this waits until it is ready (SYSTEM$WAIT_FOR_SERVICES, at most 4 minutes; a
-- start usually takes 2 to 3, and up to 20 the first time after an install or update), then gives
-- the address. Still not ready by then: it says so, with an honest wait. An unknown state gives the
-- address, as before.
CREATE OR REPLACE PROCEDURE app_public.app_url()
RETURNS VARCHAR
LANGUAGE SQL
AS
$$
DECLARE
  url VARCHAR DEFAULT '';
  svc_status VARCHAR DEFAULT '';
  pool VARCHAR;
  wait_result VARCHAR DEFAULT '';
  endpoints RESULTSET;
  services RESULTSET;
  services_after RESULTSET;
BEGIN
  pool := CURRENT_DATABASE() || '_POOL';
  BEGIN
    services := (EXECUTE IMMEDIATE 'SHOW SERVICES LIKE ''ZLENS'' IN SCHEMA core');
    LET sc CURSOR FOR services;
    FOR svc IN sc DO
      svc_status := UPPER(svc."status");
    END FOR;
  EXCEPTION WHEN OTHER THEN
    NULL;  -- the state could not be read: fall back to the address
  END;
  -- Still stopping: it cannot be started until it has stopped, a moment later.
  IF (svc_status = 'SUSPENDING') THEN
    RETURN 'ZLens is stopping (it stops itself when no one has used it for a while; your projects are kept). Run CALL app_public.app_url() again in a minute: it starts ZLens and waits until it is ready.';
  END IF;
  -- Stopped (by itself after its idle minutes, or by stop_app()): start it, as opening its address would.
  IF (svc_status = 'SUSPENDED') THEN
    BEGIN
      ALTER COMPUTE POOL IDENTIFIER(:pool) RESUME;
    EXCEPTION WHEN OTHER THEN NULL;  -- already running, or it resumes with the service
    END;
    BEGIN
      ALTER SERVICE core.zlens RESUME;
    EXCEPTION WHEN OTHER THEN NULL;  -- already starting
    END;
  END IF;
  -- Starting: wait until it is ready, so the address opens ZLens rather than Snowflake's page.
  -- SYSTEM$WAIT_FOR_SERVICES returns once the service is READY (or FAILED) and fails after 240 seconds.
  IF (svc_status IN ('SUSPENDED', 'PENDING')) THEN
    BEGIN
      SELECT SYSTEM$WAIT_FOR_SERVICES(240, 'core.zlens') INTO :wait_result;
    EXCEPTION WHEN OTHER THEN
      NULL;  -- not ready within 4 minutes: the state read below says so
    END;
    BEGIN
      services_after := (EXECUTE IMMEDIATE 'SHOW SERVICES LIKE ''ZLENS'' IN SCHEMA core');
      LET sa CURSOR FOR services_after;
      FOR svc IN sa DO
        svc_status := UPPER(svc."status");
      END FOR;
    EXCEPTION WHEN OTHER THEN
      NULL;
    END;
  END IF;
  endpoints := (EXECUTE IMMEDIATE 'SHOW ENDPOINTS IN SERVICE core.zlens');
  LET c CURSOR FOR endpoints;
  FOR endpoint IN c DO
    -- Endpoints move from *.snowflakecomputing.app to *.snowflake.app (Snowflake behavior change 2451).
    IF (endpoint."ingress_url" LIKE '%.snowflakecomputing.app%' OR endpoint."ingress_url" LIKE '%.snowflake.app%') THEN
      url := 'https://' || endpoint."ingress_url";
    END IF;
  END FOR;
  IF (url = '') THEN
    RETURN 'ZLens is starting, and Snowflake has not given it an address yet. A start usually takes 2 to 3 minutes, and up to 20 minutes the first time after an install or update. Run CALL app_public.app_url() again in a minute: it waits until ZLens is ready, then gives the address.';
  END IF;
  IF (svc_status IN ('FAILED', 'INTERNAL_ERROR')) THEN
    RETURN 'ZLens did not start (Snowflake reports ' || svc_status || '). An admin can run CALL app_public.start_app() to try again. Its address: ' || url;
  END IF;
  IF (svc_status = 'SUSPENDED') THEN
    RETURN 'ZLens has not started yet (Snowflake still reports it stopped). Run CALL app_public.app_url() again in a minute; if this comes back again, an admin can run CALL app_public.start_app(). Its address: ' || url;
  END IF;
  IF (svc_status = 'PENDING') THEN
    RETURN 'ZLens is still starting. A start usually takes 2 to 3 minutes, and up to 20 minutes the first time after an install or update. '
      || 'Wait, then open the address once: ' || url || ' '
      || '(Opened before ZLens is ready, it shows the Snowflake page "service is not yet running", and each reload asks you to sign in again. '
      || 'Or run CALL app_public.app_url() again: it waits until ZLens is ready.)';
  END IF;
  RETURN url;
END;
$$;
GRANT USAGE ON PROCEDURE app_public.app_url() TO APPLICATION ROLE app_user;

-- Backups: ZLens snapshots its volume once a day (keeping 7) as it stops for the day. These list
-- them, take one now, and put one back.
CREATE OR REPLACE PROCEDURE app_public.backups()
RETURNS TABLE (name VARCHAR, state VARCHAR, created_on VARCHAR)
LANGUAGE SQL
AS
$$
DECLARE
  snapshots RESULTSET;
BEGIN
  snapshots := (EXECUTE IMMEDIATE 'SHOW SNAPSHOTS IN SCHEMA core ->> SELECT "name"::VARCHAR AS name, "state"::VARCHAR AS state, TO_VARCHAR("created_on", ''YYYY-MM-DD HH24:MI TZH:TZM'') AS created_on FROM $1 WHERE STARTSWITH("name", ''ZLENS_BACKUP_'') OR STARTSWITH("name", ''SYS_BACKUP'') ORDER BY "created_on" DESC');
  RETURN TABLE(snapshots);
END;
$$;
GRANT USAGE ON PROCEDURE app_public.backups() TO APPLICATION ROLE app_admin;

CREATE OR REPLACE PROCEDURE app_public.back_up_now()
RETURNS VARCHAR
LANGUAGE SQL
AS
$$
DECLARE
  snapshot VARCHAR;
BEGIN
  snapshot := 'ZLENS_BACKUP_' || TO_CHAR(SYSDATE(), 'YYYYMMDD_HH24MISS');
  EXECUTE IMMEDIATE 'CREATE SNAPSHOT core.' || :snapshot || ' FROM SERVICE core.zlens VOLUME "workspace" INSTANCE 0 COMMENT = ''ZLens backup''';
  RETURN 'Backup ' || :snapshot || ' started; it is ready in about a minute (CALL app_public.backups()).';
END;
$$;
GRANT USAGE ON PROCEDURE app_public.back_up_now() TO APPLICATION ROLE app_admin;

-- Puts the projects back as they were in a backup: ZLens stops, its volume is restored, and it
-- starts again in about three minutes. Snowflake keeps the replaced volume for 7 days
-- (SYS_BACKUP_ON_DELETE...), so this can be undone the same way.
CREATE OR REPLACE PROCEDURE app_public.restore_backup(backup VARCHAR)
RETURNS VARCHAR
LANGUAGE SQL
AS
$$
DECLARE
  name VARCHAR;
BEGIN
  name := UPPER(TRIM(:backup));
  IF (NOT REGEXP_LIKE(:name, '(ZLENS_BACKUP_[0-9]{8}_[0-9]{6})|(SYS_BACKUP_ON_DELETE[A-Z0-9_]+)')) THEN
    RETURN 'Not a ZLens backup: ' || :backup || '. CALL app_public.backups() lists them.';
  END IF;
  ALTER SERVICE core.zlens SUSPEND;
  EXECUTE IMMEDIATE 'ALTER SERVICE core.zlens RESTORE VOLUME "workspace" INSTANCES 0 FROM SNAPSHOT core.' || :name;
  RETURN 'Restoring ' || :name || ': ZLens starts again in about three minutes.';
END;
$$;
GRANT USAGE ON PROCEDURE app_public.restore_backup(VARCHAR) TO APPLICATION ROLE app_admin;

-- History (V15): ZLens keeps a version of every saved query, App and notebook each time it is saved,
-- inside this app (on its volume; no Git program, no outside connection). It also copies a log of the
-- changes here, in batches, without any SQL, values or file content: when, who, which item, its kind
-- and version, what kind of change, and whether it was a certification. The table is kept through
-- upgrades; commit_id lets ZLens write a batch again without doubling it.
CREATE TABLE IF NOT EXISTS core.history_log (
  commit_id VARCHAR,
  changed_at TIMESTAMP_TZ,
  changed_by VARCHAR,
  item VARCHAR,
  kind VARCHAR,
  version NUMBER,
  change VARCHAR,
  certified BOOLEAN
);
CREATE OR REPLACE VIEW app_public.history AS
  SELECT changed_at, changed_by, item, kind, version, change, certified
  FROM core.history_log;
GRANT SELECT ON VIEW app_public.history TO APPLICATION ROLE app_admin;

-- Setup's status (onboarding design P5): while ZLens reads the chosen schemas and checks the data in the
-- background, the container keeps one row here (stage, one line, a percent), so the launcher page can say
-- "ZLens is ready to ask. Background checks: 25%." before ZLens opens. No data, no SQL, no names of the
-- person's tables: the stage and counts only. Written only while setup works; kept through upgrades.
CREATE TABLE IF NOT EXISTS core.setup_status (
  id NUMBER,
  updated_at TIMESTAMP_TZ,
  stage VARCHAR,
  line VARCHAR,
  percent NUMBER
);
-- Ask's readiness (fix plan risk 3) rides in the same row: whether Ask's Snowflake Cortex is set up, as ZLens last
-- checked it with one tiny Cortex call, and the one line an ACCOUNTADMIN runs when it is not (the CORTEX_USER grant
-- with this app's name, or the account's cross-region setting). Its words, the fix line, the model and the time:
-- never SQL, questions, rows or the customer's data. Added to an existing table on upgrade.
ALTER TABLE core.setup_status ADD COLUMN IF NOT EXISTS ask_readiness VARIANT;

-- Certified answers for agents: the ZLens container keeps one row here per certified saved query, so the app's
-- agent tools can find a certified answer and run it inside Snowflake, also while ZLens is stopped. Only the current
-- certified version is listed: a row is written when an answer is certified or gets a new certified version, removed
-- when it is withdrawn or changed after certification, and the whole table is brought up to date each time ZLens
-- starts. Drafts never come here.
-- It holds definitions, never data values: the name, the certified question, a short description, the certified
-- SQL, its inputs, the version, who approved it and when, and the tables it reads. This is the one table of the app
-- that holds SQL text. Kept through upgrades; a later column is added with ADD COLUMN IF NOT EXISTS. There is no
-- grant on the table itself: it is read through app_public.certified_answers below.
CREATE TABLE IF NOT EXISTS core.certified_answers (
  name VARCHAR,
  question VARCHAR,
  description VARCHAR,
  sql_text VARCHAR,
  binds VARIANT,
  inputs VARIANT,
  version NUMBER,
  approver VARCHAR,
  certified_at TIMESTAMP_TZ,
  tables_read VARIANT,
  offered BOOLEAN,
  not_offered_reason VARCHAR,
  written_at TIMESTAMP_TZ
);
-- What the keep-right check (below) watches in each answer, worked out by ZLens from its certified SQL when it writes
-- the row: the columns it references per table, its equality joins per side, whether it uses a relative date, and the
-- latest date it filters up to with its inputs at their defaults. Names and one date, never data values. Added to an
-- existing table on upgrade.
ALTER TABLE core.certified_answers ADD COLUMN IF NOT EXISTS checks VARIANT;
-- The stored form, for the tools that bind inputs (set on every install and upgrade, so it always matches this
-- version). The certified SQL keeps every character as certified except each input place, which is a ? bind marker.
ALTER TABLE core.certified_answers SET COMMENT = 'Certified answers for agents, one row per certified saved query, written by the ZLens container. Definitions only, never data values. sql_text: the certified SQL with each input place as a ? bind marker: TO_NUMBER(?) for a year, TO_DATE(?, ''YYYY-MM-DD'') for a date, and a bare ? after LIMIT for a row count. binds: the input name for each ?, in order (an input used twice is named twice; at most 8). The run tool binds a year or a date as text (VARCHAR: digits, or YYYY-MM-DD) and a row count as a number (NUMBER); a row count in more than one place is not offered. Values are never written into sql_text. inputs: each input in declared order, with name, kind (year, date or row_count), type, min, max, required, default and description. offered FALSE: a certified answer the tools must not run, with not_offered_reason and no sql_text. checks: what the keep-right check watches (tables and the columns it references, joins by side, relative, latestDate), or {"parsed": false} when ZLens could not read the SQL.';

-- What the agent tools read. The run tool runs with the asker's own rights (restricted caller's rights), and such code
-- cannot read the app's core schema, so it reads this view, granted to app_user. Everyone with the app role can
-- therefore see the list of certified answers, their questions and their certified SQL, as ZLens's Saved queries page
-- shows them; never their data.
CREATE OR REPLACE VIEW app_public.certified_answers AS
  SELECT name, question, description, sql_text, binds, inputs, version, approver, certified_at, tables_read, offered,
    not_offered_reason, written_at
  FROM core.certified_answers;
GRANT SELECT ON VIEW app_public.certified_answers TO APPLICATION ROLE app_user;

-- Certified answers as tools in the customer's agents: two procedures, and an MCP server that holds them. Their
-- agents (Cortex Agents, and MCP clients through Snowflake's MCP endpoint) find a certified answer that fits a
-- question and run it here, with no AI call by ZLens and also while ZLens is stopped. A run comes back with its
-- Certified line, which the agent is told to give word for word. Anyone with app_user may call them; the customer's
-- admin grants that role, and the caller grants on the data the answers read, once.

-- The tools' settings and the state of their MCP server: one row (id 1), kept through upgrades. chosen_warehouse: the
-- one an admin set for the tools (app_public.set_agent_tools_warehouse), NULL for the app's own <app>_WH. server_status:
-- created, or refused (Snowflake would not make it, for example under a feature policy that stops apps from creating
-- MCP servers; the procedures still work by name), with Snowflake's message in server_error. server_warehouse: the
-- warehouse the server was last made with. warehouse_grant: granted, or why not, while the tools use the app's own
-- warehouse. checked_at: when setup or an admin last made the server, or tried to. No data; no grant on it.
CREATE TABLE IF NOT EXISTS core.agent_tools (
  id NUMBER,
  chosen_warehouse VARCHAR,
  chosen_at TIMESTAMP_TZ,
  server_status VARCHAR,
  server_warehouse VARCHAR,
  server_error VARCHAR,
  warehouse_grant VARCHAR,
  checked_at TIMESTAMP_TZ
);

-- Find: the certified answers that share words with the question, best first; the agent's model picks one. It reads
-- only the list, never the customer's data, so it runs with the app's own rights and reads the table itself. At most
-- 20 answers, fewer when they are long, to stay well under the 32 KB an agent reads of a tool's result: the name,
-- question, description, inputs, version and approver of each, never its SQL. Answers not offered are left out. An
-- answer the keep-right check holds (below) stays listed, marked held with what broke, so the agent does not run it
-- or call a result certified.
CREATE OR REPLACE PROCEDURE app_public.find_certified_answers(asked VARCHAR)
RETURNS VARIANT
LANGUAGE SQL
EXECUTE AS OWNER
AS
$$
DECLARE
  res ARRAY;
  total INTEGER;
BEGIN
  SELECT ARRAY_AGG(m.answer) WITHIN GROUP (ORDER BY m.score DESC, m.name), MAX(m.total)
    INTO :res, :total
    FROM (
      SELECT s.name, s.score, s.answer,
             COUNT(*) OVER () AS total,
             ROW_NUMBER() OVER (ORDER BY s.score DESC, s.name) AS pos,
             SUM(OCTET_LENGTH(TO_JSON(s.answer))) OVER (ORDER BY s.score DESC, s.name
               ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS running_bytes
        FROM (
          SELECT s0.name, s0.score,
                 IFF(h.line IS NULL, s0.answer, OBJECT_INSERT(s0.answer::OBJECT, 'held', h.line)) AS answer
            FROM (
          SELECT c.name, COUNT(DISTINCT w.value) AS score,
                 ANY_VALUE(OBJECT_CONSTRUCT('name', c.name, 'question', c.question, 'description', c.description,
                   'inputs', c.inputs, 'version', c.version, 'approver', c.approver)) AS answer
            FROM core.certified_answers c,
                 LATERAL SPLIT_TO_TABLE(REGEXP_REPLACE(LOWER(:asked), '[^a-z0-9]+', ' '), ' ') w
           WHERE COALESCE(c.offered, FALSE)
             AND LENGTH(w.value) >= 3
             AND w.value NOT IN ('the', 'and', 'what', 'was', 'were', 'for', 'how', 'much', 'did', 'our', 'with', 'are',
               'last', 'this', 'that', 'give', 'show', 'per', 'from', 'many', 'all', 'can', 'you', 'tell', 'about')
             AND CONTAINS(' ' || REGEXP_REPLACE(LOWER(c.name || ' ' || COALESCE(c.question, '') || ' '
               || COALESCE(c.description, '')), '[^a-z0-9]+', ' ') || ' ', ' ' || w.value)
           GROUP BY c.name
            ) s0
            LEFT JOIN (
              SELECT k.name, k.version, 'Held since ' || TO_VARCHAR(DAY(CONVERT_TIMEZONE('UTC', k.found_at))) || ' '
                       || TO_CHAR(CONVERT_TIMEZONE('UTC', k.found_at), 'Mon YYYY') || ': ' || COALESCE(k.detail, 'its logic changed.')
                       || ' It is not certified now. Do not run it, and do not call a result certified.' AS line
                FROM core.keep_right k
               WHERE k.outcome = 'held'
            ) h ON h.name = s0.name AND h.version = s0.answer:version::NUMBER
        ) s
    ) m
   WHERE m.pos <= 20 AND (m.pos = 1 OR m.running_bytes <= 24000);
  IF (res IS NULL OR ARRAY_SIZE(res) = 0) THEN
    RETURN OBJECT_CONSTRUCT('status', 'none', 'line', 'No certified answer for this question. Answer as usual, and do not call the result certified.');
  END IF;
  RETURN OBJECT_CONSTRUCT('status', 'found', 'answers', res,
    'more', IFF(total > ARRAY_SIZE(res), 'Only the best ' || TO_VARCHAR(ARRAY_SIZE(res)) || ' of ' || TO_VARCHAR(total) || ' matching answers are listed.', NULL),
    'next', 'Pick the answer whose question matches what was asked, then call run_certified_answer with its name and values for its inputs. If none matches, answer as usual and do not call the result certified.');
EXCEPTION
  WHEN OTHER THEN
    RETURN OBJECT_CONSTRUCT('status', 'error', 'message', 'The list of certified answers could not be read. Answer as usual, and do not call the result certified.', 'detail', SQLERRM);
END;
$$;
GRANT USAGE ON PROCEDURE app_public.find_certified_answers(VARCHAR) TO APPLICATION ROLE app_user;

-- Run: one certified answer, by name, with values for its inputs. It runs as the person asking (restricted caller's
-- rights): a role that cannot read a table gets no_access and no number, and row access policies and masking apply
-- as they would to that person. Such code cannot read the core schema, so it reads the list through the view
-- app_public.certified_answers, never core.
--
-- Inputs: only the ones the answer declares, each checked against its kind and limits (a year or a row count is a
-- whole number, a date is YYYY-MM-DD), with its default when it is left out; anything else is refused. Dates and years
-- are bound as text with EXECUTE IMMEDIATE ... USING (s1 to s8; the stored SQL casts them with TO_DATE(?, 'YYYY-MM-DD')
-- and TO_NUMBER(?)) and never written into the SQL. USING takes a fixed list of variables, so there is one branch per
-- count of markers (0 to 8). A row count is the one exception: Snowflake takes no bind marker after LIMIT ("Invalid row
-- count '?' in limit clause", live check 11 Dec 2026), so its one LIMIT ? place is written as LIMIT and the checked
-- whole number, made again from a NUMBER (digits only, 1 to 1000), and its marker leaves the bound list. A row count
-- in two places, or a stored SQL without exactly one LIMIT ? place for it, is refused (ZLens lists the first as not
-- offered).
--
-- Caps: the SQL is wrapped to return at most 51 rows, and at most 50 come back, with rows_cut. Rows are also cut so the
-- whole result stays under about 24 KB, well under the 32 KB an agent reads of a tool's result, and cut_note says so.
-- The Certified line names the answer (its name in ZLens, not its example question, which may state another year or
-- count), its version, the inputs used, who approved it and the day: "Certified: Top customers by net sales in a year
-- (v2), for year 2024, top_n 5. Approved by DATA_LEAD, 11 Dec 2026."
CREATE OR REPLACE PROCEDURE app_public.run_certified_answer(answer_name VARCHAR, inputs VARCHAR DEFAULT '{}')
RETURNS VARIANT
LANGUAGE SQL
EXECUTE AS RESTRICTED CALLER
AS
$$
DECLARE
  ans_txt VARCHAR;
  ans VARIANT;
  given VARIANT;
  declared VARIANT;
  bind_names VARIANT;
  names ARRAY;
  unknown ARRAY;
  checked OBJECT DEFAULT OBJECT_CONSTRUCT();
  kinds OBJECT DEFAULT OBJECT_CONSTRUCT();
  vals ARRAY DEFAULT ARRAY_CONSTRUCT();
  last_input INTEGER;
  inp VARIANT;
  input_name VARCHAR;
  input_kind VARCHAR;
  raw VARIANT;
  txt VARCHAR;
  whole NUMBER(20, 4);
  as_date DATE;
  for_inputs VARCHAR DEFAULT '';
  k INTEGER;
  r INTEGER DEFAULT 0;
  s1 VARCHAR;
  s2 VARCHAR;
  s3 VARCHAR;
  s4 VARCHAR;
  s5 VARCHAR;
  s6 VARCHAR;
  s7 VARCHAR;
  s8 VARCHAR;
  row_limit NUMBER;
  sql_text VARCHAR;
  line VARCHAR;
  budget INTEGER;
  wrapped VARCHAR;
  rs RESULTSET;
  seen INTEGER DEFAULT 0;
  used_bytes INTEGER DEFAULT 0;
  row_bytes INTEGER;
  cols ARRAY DEFAULT ARRAY_CONSTRUCT();
  rows_out ARRAY DEFAULT ARRAY_CONSTRUCT();
  cut VARCHAR DEFAULT '';
  held_reason VARCHAR;
  held_since VARCHAR;
BEGIN
  -- The answer, from the view.
  BEGIN
    SELECT TO_JSON(ANY_VALUE(OBJECT_CONSTRUCT('question', a.question, 'sql_text', a.sql_text, 'binds', a.binds,
             'inputs', a.inputs, 'version', a.version, 'approver', a.approver,
             'certified_on', TO_VARCHAR(DAY(a.certified_at)) || ' ' || TO_CHAR(a.certified_at, 'Mon YYYY'),
             'offered', a.offered, 'reason', a.not_offered_reason)))
      INTO :ans_txt
      FROM app_public.certified_answers a
     WHERE a.name = :answer_name;
  EXCEPTION
    WHEN OTHER THEN
      RETURN OBJECT_CONSTRUCT('status', 'error', 'message', 'The list of certified answers could not be read. Answer as usual, and do not call the result certified.', 'detail', SQLERRM);
  END;
  IF (ans_txt IS NULL) THEN
    RETURN OBJECT_CONSTRUCT('status', 'unknown_answer', 'message', 'No certified answer has this name. Call find_certified_answers first.');
  END IF;
  ans := PARSE_JSON(ans_txt);
  IF (NOT COALESCE(GET(ans, 'offered')::BOOLEAN, FALSE) OR GET(ans, 'sql_text') IS NULL) THEN
    RETURN OBJECT_CONSTRUCT('status', 'refused', 'message', 'This certified answer is not offered to agents. '
      || COALESCE(GET(ans, 'reason')::VARCHAR, '') || ' Answer as usual, and do not call the result certified.');
  END IF;

  -- Held by the keep-right check: its logic broke since it was approved. Nothing runs, and no number comes back.
  BEGIN
    SELECT MAX(h.held_reason), MAX(TO_VARCHAR(DAY(CONVERT_TIMEZONE('UTC', h.held_since))) || ' ' || TO_CHAR(CONVERT_TIMEZONE('UTC', h.held_since), 'Mon YYYY'))
      INTO :held_reason, :held_since
      FROM app_public.certified_answer_holds h
     WHERE h.name = :answer_name AND h.version = GET(PARSE_JSON(:ans_txt), 'version')::NUMBER AND h.held;
  EXCEPTION
    WHEN OTHER THEN
      held_reason := NULL;
  END;
  IF (held_reason IS NOT NULL) THEN
    RETURN OBJECT_CONSTRUCT('status', 'held', 'answer', answer_name, 'reason', held_reason, 'held_since', held_since,
      'message', 'This certified answer is held: its logic broke since it was approved. ' || held_reason
        || ' It is not certified now. Answer as usual, and do not call the result certified.');
  END IF;

  -- The inputs: a JSON object with only declared names.
  given := TRY_PARSE_JSON(COALESCE(NULLIF(TRIM(inputs), ''), '{}'));
  IF (given IS NULL OR NOT IS_OBJECT(given)) THEN
    RETURN OBJECT_CONSTRUCT('status', 'refused', 'message', 'inputs must be a JSON object, for example {"year": 2024}, or {}.');
  END IF;
  declared := COALESCE(GET(ans, 'inputs'), PARSE_JSON('[]'));
  bind_names := COALESCE(GET(ans, 'binds'), PARSE_JSON('[]'));
  SELECT COALESCE(ARRAY_AGG(f.value:name), ARRAY_CONSTRUCT()) INTO :names
    FROM TABLE(FLATTEN(INPUT => PARSE_JSON(:ans_txt):inputs)) f;
  unknown := ARRAY_EXCEPT(OBJECT_KEYS(given::OBJECT), names);
  IF (ARRAY_SIZE(unknown) > 0) THEN
    RETURN OBJECT_CONSTRUCT('status', 'refused', 'message', 'This certified answer has no input named '
      || LEFT(ARRAY_TO_STRING(unknown, ', '), 200) || '. Its inputs: ' || COALESCE(NULLIF(ARRAY_TO_STRING(names, ', '), ''), 'none') || '.');
  END IF;

  -- Each declared input: given, else its default; then checked against its kind and limits, as text.
  last_input := ARRAY_SIZE(declared) - 1;
  IF (last_input >= 0) THEN
    FOR i IN 0 TO last_input DO
      inp := GET(declared, i);
      input_name := GET(inp, 'name')::VARCHAR;
      input_kind := GET(inp, 'kind')::VARCHAR;
      raw := GET(given, input_name);
      IF (raw IS NULL OR IS_NULL_VALUE(raw)) THEN
        raw := GET(inp, 'default');
      END IF;
      IF (raw IS NULL OR IS_NULL_VALUE(raw)) THEN
        RETURN OBJECT_CONSTRUCT('status', 'refused', 'message', 'This certified answer needs the input ' || input_name || '. '
          || COALESCE(GET(inp, 'description')::VARCHAR, ''));
      END IF;
      txt := NULL;
      IF (IS_VARCHAR(raw) OR IS_INTEGER(raw) OR IS_DECIMAL(raw) OR IS_DOUBLE(raw)) THEN
        txt := TRIM(raw::VARCHAR);
      END IF;
      IF (input_kind = 'date') THEN
        as_date := NULL;
        IF (REGEXP_LIKE(COALESCE(txt, ''), '[0-9]{4}-[0-9]{2}-[0-9]{2}')) THEN
          as_date := TRY_TO_DATE(txt, 'YYYY-MM-DD');
        END IF;
        IF (as_date IS NULL OR TO_CHAR(as_date, 'YYYY-MM-DD') <> txt
            OR as_date < TRY_TO_DATE(GET(inp, 'min')::VARCHAR, 'YYYY-MM-DD')
            OR as_date > TRY_TO_DATE(GET(inp, 'max')::VARCHAR, 'YYYY-MM-DD')) THEN
          RETURN OBJECT_CONSTRUCT('status', 'refused', 'message', input_name || ' must be a date written YYYY-MM-DD, from '
            || COALESCE(GET(inp, 'min')::VARCHAR, '?') || ' to ' || COALESCE(GET(inp, 'max')::VARCHAR, '?') || '.');
        END IF;
        txt := TO_CHAR(as_date, 'YYYY-MM-DD');
      ELSEIF (input_kind = 'year' OR input_kind = 'row_count') THEN
        whole := TRY_TO_DECIMAL(txt, 20, 4);
        IF (whole IS NULL OR whole <> FLOOR(whole)
            OR whole < GET(inp, 'min')::NUMBER OR whole > GET(inp, 'max')::NUMBER) THEN
          RETURN OBJECT_CONSTRUCT('status', 'refused', 'message', input_name || ' must be a whole number from '
            || COALESCE(GET(inp, 'min')::VARCHAR, '?') || ' to ' || COALESCE(GET(inp, 'max')::VARCHAR, '?') || '.');
        END IF;
        txt := TO_VARCHAR(whole::NUMBER);
      ELSE
        RETURN OBJECT_CONSTRUCT('status', 'refused', 'message', 'This certified answer has an input this tool cannot pass: '
          || COALESCE(input_name, '?') || '. Answer as usual, and do not call the result certified.');
      END IF;
      checked := OBJECT_INSERT(checked, input_name, txt::VARIANT, TRUE);
      kinds := OBJECT_INSERT(kinds, input_name, input_kind::VARIANT, TRUE);
      for_inputs := for_inputs || IFF(for_inputs = '', ', for ', ', ') || input_name || ' ' || txt;
    END FOR;
  END IF;

  -- The value for each bind marker, in order: text in s1 to s8; the row count kept apart, as a number.
  k := ARRAY_SIZE(bind_names);
  IF (k > 8) THEN
    RETURN OBJECT_CONSTRUCT('status', 'refused', 'message', 'This certified answer has more than 8 input places in its SQL, more than this tool can pass. Answer as usual, and do not call the result certified.');
  END IF;
  IF (k > 0) THEN
    FOR p IN 1 TO k DO
      input_name := GET(bind_names, p - 1)::VARCHAR;
      txt := GET(checked, input_name)::VARCHAR;
      IF (txt IS NULL) THEN
        RETURN OBJECT_CONSTRUCT('status', 'error', 'message', 'Its SQL has an input place for ' || COALESCE(input_name, '?')
          || ', which is not one of its inputs. Answer as usual, and do not call the result certified.');
      END IF;
      IF (GET(kinds, input_name)::VARCHAR = 'row_count') THEN
        IF (r > 0) THEN
          RETURN OBJECT_CONSTRUCT('status', 'refused', 'message', 'Its row count is in more than one place in its SQL, which this tool cannot pass. Answer as usual, and do not call the result certified.');
        END IF;
        r := p;
        row_limit := TO_NUMBER(txt);
      ELSE
        vals := ARRAY_APPEND(vals, txt::VARIANT);
      END IF;
    END FOR;
  END IF;
  s1 := GET(vals, 0)::VARCHAR;
  s2 := GET(vals, 1)::VARCHAR;
  s3 := GET(vals, 2)::VARCHAR;
  s4 := GET(vals, 3)::VARCHAR;
  s5 := GET(vals, 4)::VARCHAR;
  s6 := GET(vals, 5)::VARCHAR;
  s7 := GET(vals, 6)::VARCHAR;
  s8 := GET(vals, 7)::VARCHAR;

  -- The answer's own name (its row was found by it), never its example question, which may state another year or N.
  line := 'Certified: ' || answer_name || ' (v' || COALESCE(GET(ans, 'version')::VARCHAR, '?') || ')'
    || for_inputs || '. Approved by ' || COALESCE(GET(ans, 'approver')::VARCHAR, '?') || ', '
    || COALESCE(GET(ans, 'certified_on')::VARCHAR, '?') || '.';
  budget := 24000 - OCTET_LENGTH(TO_JSON(OBJECT_CONSTRUCT('answer', answer_name, 'question', GET(ans, 'question'),
    'inputs', checked, 'line', line)));

  -- The certified SQL as stored; a row count goes in its one LIMIT ? place as the checked whole number (see above).
  sql_text := GET(ans, 'sql_text')::VARCHAR;
  IF (r > 0) THEN
    IF (REGEXP_COUNT(sql_text, 'LIMIT[[:space:]]+[?]', 1, 'i') <> 1) THEN
      RETURN OBJECT_CONSTRUCT('status', 'refused', 'message', 'Its row count place could not be found in its SQL, so this tool cannot pass it. Answer as usual, and do not call the result certified.');
    END IF;
    sql_text := REGEXP_REPLACE(sql_text, 'LIMIT[[:space:]]+[?]', 'LIMIT ' || TO_VARCHAR(row_limit::INTEGER), 1, 0, 'i');
    k := k - 1;
  END IF;
  -- Wrapped: a line end on each side, so a last line that is a comment ends there.
  wrapped := 'SELECT OBJECT_CONSTRUCT_KEEP_NULL(*) AS answer_row FROM (' || CHR(10) || sql_text || CHR(10) || ') LIMIT 51';
  BEGIN
    CASE (k)
      WHEN 0 THEN rs := (EXECUTE IMMEDIATE :wrapped);
      WHEN 1 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1));
      WHEN 2 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1, s2));
      WHEN 3 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1, s2, s3));
      WHEN 4 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1, s2, s3, s4));
      WHEN 5 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1, s2, s3, s4, s5));
      WHEN 6 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1, s2, s3, s4, s5, s6));
      WHEN 7 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1, s2, s3, s4, s5, s6, s7));
      WHEN 8 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1, s2, s3, s4, s5, s6, s7, s8));
      ELSE
        RETURN OBJECT_CONSTRUCT('status', 'error', 'message', 'This tool cannot pass these inputs. Answer as usual, and do not call the result certified.');
    END CASE;
    LET c CURSOR FOR rs;
    FOR rec IN c DO
      seen := seen + 1;
      IF (seen > 50) THEN
        cut := 'rows';
        BREAK;
      END IF;
      IF (seen = 1) THEN
        cols := OBJECT_KEYS(rec.answer_row::OBJECT);
        used_bytes := OCTET_LENGTH(TO_JSON(cols));
      END IF;
      row_bytes := OCTET_LENGTH(TO_JSON(rec.answer_row));
      IF (used_bytes + row_bytes > budget) THEN
        cut := 'size';
        BREAK;
      END IF;
      rows_out := ARRAY_APPEND(rows_out, rec.answer_row::VARIANT);
      used_bytes := used_bytes + row_bytes;
    END FOR;
  EXCEPTION
    WHEN OTHER THEN
      IF (SQLERRM ILIKE '%no active warehouse%' OR SQLERRM ILIKE '%operate on warehouse%') THEN
        RETURN OBJECT_CONSTRUCT('status', 'error', 'message', 'The certified answer could not run on the warehouse set for these tools. Ask your Snowflake admin to check it. Answer as usual, and do not call the result certified.', 'detail', SQLERRM);
      END IF;
      IF (SQLERRM ILIKE '%not authorized%' OR SQLERRM ILIKE '%insufficient privileges%' OR SQLERRM ILIKE '%does not exist%') THEN
        RETURN OBJECT_CONSTRUCT('status', 'no_access', 'line', 'A certified answer exists, but your role cannot read its data.', 'detail', SQLERRM);
      END IF;
      RETURN OBJECT_CONSTRUCT('status', 'error', 'message', 'The certified answer could not run. Answer as usual, and do not call the result certified.', 'code', SQLCODE, 'detail', SQLERRM);
  END;
  IF (cut = 'size' AND ARRAY_SIZE(rows_out) = 0) THEN
    RETURN OBJECT_CONSTRUCT('status', 'error', 'message', 'Its first row alone is more than an agent can read of a tool result, so no number is returned. Answer as usual, and do not call the result certified.');
  END IF;
  RETURN OBJECT_CONSTRUCT('status', 'certified', 'answer', answer_name, 'question', GET(ans, 'question'),
    'inputs', checked, 'line', line, 'columns', cols, 'rows', rows_out, 'rows_cut', cut <> '',
    'cut_note', IFF(cut = 'rows', 'Only the first 50 rows are here: the answer has more.',
      IFF(cut = 'size', 'Only the first ' || TO_VARCHAR(ARRAY_SIZE(rows_out)) || ' rows are here, to stay under the 32 KB an agent reads of a tool result.', NULL)),
    'note', 'Give the user the number and this Certified line word for word.');
END;
$$;
GRANT USAGE ON PROCEDURE app_public.run_certified_answer(VARCHAR, VARCHAR) TO APPLICATION ROLE app_user;

-- Makes the MCP server app_public.zlens_tools that holds both tools, on the tools' warehouse, and records how it went
-- in core.agent_tools (the "Use in your agents" page reads it). The warehouse name is the app's own, so the server is
-- made with EXECUTE IMMEDIATE. With the app's own warehouse, app_user is granted USAGE on it so the people who ask can
-- run the tools there; with another warehouse that grant is taken back once the server is made with it, and the
-- customer grants their own. Replacing
-- the server drops its grants, so USAGE is granted again at once. If Snowflake refuses the server (a feature policy can
-- stop apps from creating MCP servers), the refusal is recorded and nothing else changes: the procedures still work by
-- name.
CREATE OR REPLACE PROCEDURE core.make_agent_tools()
RETURNS VARCHAR
LANGUAGE SQL
AS
$$
DECLARE
  app_wh VARCHAR;
  chosen VARCHAR;
  wh VARCHAR;
  wh_grant VARCHAR DEFAULT NULL;
  spec VARCHAR;
  stmt VARCHAR;
  dollars VARCHAR DEFAULT REPEAT('$', 2);
  made VARCHAR DEFAULT 'created';
  why VARCHAR DEFAULT NULL;
BEGIN
  app_wh := UPPER(CURRENT_DATABASE() || '_WH');
  BEGIN
    SELECT ANY_VALUE(chosen_warehouse) INTO :chosen FROM core.agent_tools WHERE id = 1;
  EXCEPTION
    WHEN OTHER THEN
      chosen := NULL;
  END;
  wh := UPPER(COALESCE(NULLIF(TRIM(chosen), ''), app_wh));
  IF (wh = app_wh) THEN
    BEGIN
      EXECUTE IMMEDIATE 'GRANT USAGE ON WAREHOUSE ' || :app_wh || ' TO APPLICATION ROLE app_user';
      wh_grant := 'granted';
    EXCEPTION
      WHEN OTHER THEN
        wh_grant := 'refused: ' || SQLERRM;
    END;
  END IF;
  spec := '
tools:
  - name: "find_certified_answers"
    identifier: "app_public.find_certified_answers"
    type: "GENERIC"
    description: "Finds certified answers: numbers that a named person in the company reviewed and approved. Call this first for any question that asks for a number, with the question as the user asked it. It returns up to 20 candidates with their question, inputs, version and approver, or says there is none. One marked held is not certified now, so do not run it. If one fits, call run_certified_answer with its name. If none fits, answer as usual and do not call the result certified."
    config:
      type: "procedure"
      warehouse: "<WAREHOUSE>"
      input_schema:
        type: "object"
        properties:
          asked:
            type: "string"
            description: "The question as the user asked it."
        required: ["asked"]
  - name: "run_certified_answer"
    identifier: "app_public.run_certified_answer"
    type: "GENERIC"
    description: "Runs one certified answer by its name from find_certified_answers, with values for its inputs, as the person asking. It returns the rows and a Certified line, or status held with the reason when its logic broke. Give the user the number and the Certified line word for word. If its status is not certified, give no number from it and do not call any answer certified."
    config:
      type: "procedure"
      warehouse: "<WAREHOUSE>"
      input_schema:
        type: "object"
        properties:
          answer_name:
            type: "string"
            description: "The name of one answer from find_certified_answers."
          inputs:
            type: "string"
            description: ''Values for its inputs, as a JSON object of input names and values, for example {"year": 2024} or {"start_date": "2024-01-01", "top_n": 10}. Use {} when it has none.''
        required: ["answer_name"]
';
  BEGIN
    IF (NOT REGEXP_LIKE(wh, '[A-Z_][A-Z0-9_$]*') OR CONTAINS(wh, dollars)) THEN
      made := 'refused';
      why := 'The warehouse name ' || wh || ' cannot be written into the server.';
    ELSE
      stmt := 'CREATE OR REPLACE MCP SERVER app_public.zlens_tools FROM SPECIFICATION ' || dollars || REPLACE(spec, '<WAREHOUSE>', wh) || dollars;
      EXECUTE IMMEDIATE :stmt;
      EXECUTE IMMEDIATE 'GRANT USAGE ON MCP SERVER app_public.zlens_tools TO APPLICATION ROLE app_user';
    END IF;
  EXCEPTION
    WHEN OTHER THEN
      made := 'refused';
      why := SQLERRM;
  END;
  -- Another warehouse: the app's own is no longer needed for the tools, once the server no longer names it.
  IF (wh <> app_wh AND made = 'created') THEN
    BEGIN
      EXECUTE IMMEDIATE 'REVOKE USAGE ON WAREHOUSE ' || :app_wh || ' FROM APPLICATION ROLE app_user';
    EXCEPTION
      WHEN OTHER THEN
        NULL;
    END;
  END IF;
  BEGIN
    MERGE INTO core.agent_tools t
      USING (SELECT 1 AS id) s ON t.id = s.id
      WHEN MATCHED THEN UPDATE SET server_status = :made, server_error = :why,
        server_warehouse = IFF(:made = 'created', :wh, t.server_warehouse), warehouse_grant = :wh_grant,
        checked_at = CURRENT_TIMESTAMP()
      WHEN NOT MATCHED THEN INSERT (id, server_status, server_error, server_warehouse, warehouse_grant, checked_at)
        VALUES (1, :made, :why, IFF(:made = 'created', :wh, NULL), :wh_grant, CURRENT_TIMESTAMP());
  EXCEPTION
    WHEN OTHER THEN
      NULL;
  END;
  RETURN made;
END;
$$;

-- For an admin: the warehouse the agent tools run on. An empty name (or NULL) goes back to the app's own <app>_WH.
-- The choice is kept in core.agent_tools, so upgrades keep it, and the MCP server is made again with it at once.
-- Moving to another warehouse takes back app_user's USAGE on <app>_WH, so the call that moves back fails with "No
-- warehouse is selected" (090240) when it runs on <app>_WH (live check, 11 Dec 2026). The answer to a move says so.
CREATE OR REPLACE PROCEDURE app_public.set_agent_tools_warehouse(warehouse_name VARCHAR)
RETURNS VARCHAR
LANGUAGE SQL
AS
$$
DECLARE
  app_wh VARCHAR;
  wh VARCHAR;
  made VARCHAR;
  why VARCHAR;
BEGIN
  app_wh := UPPER(CURRENT_DATABASE() || '_WH');
  wh := UPPER(TRIM(COALESCE(warehouse_name, '')));
  IF (wh = app_wh) THEN
    wh := '';
  END IF;
  IF (wh <> '' AND NOT REGEXP_LIKE(wh, '[A-Z_][A-Z0-9_]{0,254}')) THEN
    RETURN 'Not a warehouse name: ' || COALESCE(warehouse_name, '') || '. Give its name as SHOW WAREHOUSES lists it (letters, digits and _), or an empty string for the app''s own warehouse, ' || app_wh || '.';
  END IF;
  MERGE INTO core.agent_tools t
    USING (SELECT 1 AS id) s ON t.id = s.id
    WHEN MATCHED THEN UPDATE SET chosen_warehouse = NULLIF(:wh, ''), chosen_at = CURRENT_TIMESTAMP()
    WHEN NOT MATCHED THEN INSERT (id, chosen_warehouse, chosen_at) VALUES (1, NULLIF(:wh, ''), CURRENT_TIMESTAMP());
  CALL core.make_agent_tools();
  SELECT ANY_VALUE(server_status), ANY_VALUE(server_error) INTO :made, :why FROM core.agent_tools WHERE id = 1;
  IF (made = 'created' AND wh = '') THEN
    RETURN 'The agent tools run on the app''s own warehouse, ' || app_wh || '.';
  END IF;
  IF (made = 'created') THEN
    RETURN 'The agent tools now run on ' || wh || '. Grant it to the roles that ask, and to the app as a caller grant: GRANT CALLER USAGE ON WAREHOUSE ' || wh || ' TO APPLICATION ' || CURRENT_DATABASE() || ';'
      || ' To move back later, run set_agent_tools_warehouse('''') while using a warehouse of your own, not ' || app_wh || '.';
  END IF;
  RETURN 'Saved: the agent tools are to run on ' || IFF(wh = '', app_wh, wh) || '. Snowflake did not make their MCP server again now ('
    || COALESCE(why, 'no reason given') || '). The app tries again at its next upgrade. Agents that name the two procedures as their tools are not affected.';
END;
$$;
GRANT USAGE ON PROCEDURE app_public.set_agent_tools_warehouse(VARCHAR) TO APPLICATION ROLE app_admin;

-- The MCP server, made at every install and upgrade once both procedures exist. Nothing here may stop an install or
-- an upgrade: a failure is recorded in core.agent_tools, and setup carries on.
EXECUTE IMMEDIATE $$
DECLARE
  why VARCHAR;
BEGIN
  CALL core.make_agent_tools();
  RETURN 'ok';
EXCEPTION
  WHEN OTHER THEN
    why := SQLERRM;
    BEGIN
      MERGE INTO core.agent_tools t
        USING (SELECT 1 AS id) s ON t.id = s.id
        WHEN MATCHED THEN UPDATE SET server_status = 'refused', server_error = :why, checked_at = CURRENT_TIMESTAMP()
        WHEN NOT MATCHED THEN INSERT (id, server_status, server_error, checked_at) VALUES (1, 'refused', :why, CURRENT_TIMESTAMP());
    EXCEPTION
      WHEN OTHER THEN
        NULL;
    END;
    RETURN 'The agent tools server was not made: ' || why;
END;
$$;

-- The keep-right check: a certified answer is approved logic (these tables, these columns, these joins, these
-- filters), not a frozen number. The check re-runs each certified answer inside Snowflake, as the app, with the inputs
-- it was certified with, and looks for a break in that logic. A number that grows or dips never holds an answer. Only
-- a break holds it, and only when the check is sure:
--   stopped_running  the re-run fails to compile (a table dropped, access removed: SQLSTATE class 42), or fails to
--                    read a value as the type it reads it as (22018, a value not recognized as a number; 22007, a
--                    date or time not recognized). Any other data error (division by zero, a number out of range,
--                    ...), a time-out, a warehouse problem or an error it cannot place holds nothing: not checked.
--   column_changed   a column it references is gone, or its type family changed (number, text, date or time, boolean,
--                    other). Precision or length is not a break, and a column it does not read never counts.
--   join_doubles     a join key side that was unique when it was approved now has duplicates (NULL keys ignored), so
--                    the join counts rows twice. Only a many-to-one join it does not also filter is watched.
--   now_empty        no rows, or one row of empty values, where it had rows. Only for an answer about a past period
--                    (no relative date, every date before this month, UTC), at the baseline and now: an answer with
--                    no date, or about the current period (open tickets, overdue invoices, this month), may be empty.
-- One change only tells the approver, as a note, and never holds: an answer about a past period (no relative date,
-- every date before this month, UTC) whose row count changed or a numeric column's total moved by more than 1%.
-- Everything else is ok. The check needs no AI call, and no privilege the app does not have.
--
-- Three tables, kept through upgrades, with no grant on any of them; ZLens shows their outcomes in its own pages.
-- What the approver's version looked like, per answer name and version, taken at its first check (right after it is
-- certified): for each table it reads, the columns it references and their type family; each join key side, with its
-- row and distinct key counts and whether the check watches it; whether it returned rows; the change token of each
-- table; and, for an answer about a past period only, its row count and the total of each numeric column (numbers,
-- never rows).
CREATE TABLE IF NOT EXISTS core.keep_right_baselines (
  name VARCHAR,
  version NUMBER,
  taken_at TIMESTAMP_TZ,
  column_types VARIANT,
  join_keys VARIANT,
  ran BOOLEAN,
  had_rows BOOLEAN,
  tokens VARIANT,
  past BOOLEAN,
  row_count NUMBER,
  totals VARIANT
);
-- The latest outcome per answer: unchanged (nothing it reads changed), ok, first_check (its baseline was taken),
-- held, note, or not_checked (it could not be checked this time; a hold or a note stays as it was). For held, the
-- reason (stopped_running, column_changed, join_doubles, now_empty) and a plain-words detail; for note, the reason
-- past_changed with the old and new totals. found_at: when the current hold or note was first found. rerun_at and
-- tokens: the last full re-run and the change tokens it saw.
CREATE TABLE IF NOT EXISTS core.keep_right (
  name VARCHAR,
  version NUMBER,
  checked_at TIMESTAMP_TZ,
  outcome VARCHAR,
  reason VARCHAR,
  detail VARCHAR,
  tables_changed VARIANT,
  old_totals VARIANT,
  new_totals VARIANT,
  found_at TIMESTAMP_TZ,
  rerun_at TIMESTAMP_TZ,
  tokens VARIANT,
  run_id VARCHAR
);
-- Each run: when it started and ended, what started it (start, daily, check_now, task, certify), how many answers it
-- looked at and re-ran, how many it held and noted, its elapsed time and the time its queries ran on the warehouse,
-- the first change token and the first column list it could not read (each judged as nothing), and an error if the
-- run failed.
CREATE TABLE IF NOT EXISTS core.keep_right_runs (
  run_id VARCHAR,
  started_at TIMESTAMP_TZ,
  ended_at TIMESTAMP_TZ,
  run_trigger VARCHAR,
  only_name VARCHAR,
  looked_at NUMBER,
  rerun NUMBER,
  held NUMBER,
  noted NUMBER,
  elapsed_ms NUMBER,
  query_ms NUMBER,
  stopped_early BOOLEAN,
  token_error VARCHAR,
  error VARCHAR,
  column_error VARCHAR
);
ALTER TABLE core.keep_right_runs ADD COLUMN IF NOT EXISTS column_error VARCHAR;

-- Each listed answer's hold, for the agent tools: held or not, what broke in plain words, and when it was found. Only
-- for the version listed now, so certifying again clears it. No totals and no other values. The run tool runs as the
-- person asking and cannot read core, so it reads this view, granted to app_user, before it runs anything.
CREATE OR REPLACE VIEW app_public.certified_answer_holds AS
  SELECT c.name, c.version, COALESCE(k.outcome = 'held', FALSE) AS held,
    IFF(k.outcome = 'held', k.detail, NULL) AS held_reason, IFF(k.outcome = 'held', k.found_at, NULL) AS held_since
  FROM core.certified_answers c
  LEFT JOIN core.keep_right k ON k.name = c.name AND k.version = c.version;
GRANT SELECT ON VIEW app_public.certified_answer_holds TO APPLICATION ROLE app_user;

-- The judge: what the facts of one check mean, against the baseline. A pure function of the numbers and names it is
-- given (no SQL, no rows); ZLens's tests run this same text. Holds come first, most specific first; then a note for a
-- past period; else ok. When unsure, it does not hold.
CREATE OR REPLACE FUNCTION core.keep_right_judge(base_facts VARCHAR, now_facts VARCHAR, checks VARCHAR)
RETURNS VARIANT
LANGUAGE JAVASCRIPT
AS
$$
// keep-right-judge: start
const read = (value) => {
  if (value === undefined || value === null) return {};
  if (typeof value === 'string') {
    try { return JSON.parse(value) || {}; } catch (e) { return {}; }
  }
  return value;
};
const base = read(BASE_FACTS);
const now = read(NOW_FACTS);
const watch = read(CHECKS);
const parsed = watch.parsed === true;
const run = now.run || { state: 'skipped' };
const shortName = (table) => {
  const parts = String(table).match(/"(?:[^"]|"")+"|[^."]+/g) || [String(table)];
  return parts[parts.length - 1].replace(/^"|"$/g, '').replace(/""/g, '"');
};
const familyWords = { number: 'a number', text: 'text', 'date or time': 'a date or time', boolean: 'true or false', other: 'another type' };
const held = (reason, detail) => ({ outcome: 'held', reason: reason, detail: detail });
// The error's own words for a compile error (names only), never for a data error (its message can quote a value).
const errorWords = (r) => String(r.message || '')
  .replace(/SQL compilation error:?/gi, ' ')
  .replace(/error line \d+ at position \d+/gi, ' ')
  .replace(/\s+/g, ' ')
  .trim()
  .slice(0, 300);
const sqlstate = String(run.sqlstate || '');
const environment = /warehouse|resource monitor|quota|time ?out|timeout|cancel|incident|internal error|lock|too many|concurren|suspend|session/i;
// A break in its logic: it no longer compiles (class 42: a table dropped, access removed, a name gone), or a value is
// no longer read as the type it reads it as (22018: not recognized as a number; 22007: not a date or time). Any other
// data error (22012 division by zero, 22003 a number out of range, ...) can come from live data or growth: not a hold.
const valueNoLongerFits = sqlstate === '22018' || sqlstate === '22007';
const logicBreak = run.state === 'error' && (sqlstate.slice(0, 2) === '42' || valueNoLongerFits)
  && !environment.test(String(run.message || ''));
// Text without the dots and spaces at its end; a loop, so a long run of them costs no more than its length.
const trimEnd = (text) => {
  let end = text.length;
  while (end > 0 && (text[end - 1] === '.' || /\s/.test(text[end - 1]))) end -= 1;
  return text.slice(0, end);
};

// 1. A column it references is gone, or its type family changed.
if (parsed && base.column_types && now.column_types) {
  for (const table of Object.keys(base.column_types)) {
    const before = base.column_types[table];
    const after = now.column_types[table];
    if (!before || !after) continue;
    for (const column of Object.keys(before)) {
      const was = before[column];
      if (!was || was === 'absent') continue;
      const is = after[column];
      if (is === undefined || is === null) continue;
      if (is === 'absent') return held('column_changed', 'Column ' + column + ' in ' + shortName(table) + ' is gone.');
      if (is !== was) return held('column_changed', 'Column ' + column + ' in ' + shortName(table) + ' is now ' + (familyWords[is] || is) + '.');
    }
  }
}

// 2. It stops running, where it ran when it was approved.
if (logicBreak && base.ran === true) {
  const words = sqlstate.slice(0, 2) === '42' ? errorWords(run) : '';
  return held('stopped_running', words
    ? 'It stopped running: ' + trimEnd(words) + '.'
    : 'It stopped running: a value in the data it reads no longer fits how it reads it (Snowflake error ' + (run.code || sqlstate) + ').');
}

// 3. A join key that was unique now has duplicates.
if (parsed && Array.isArray(base.join_keys) && Array.isArray(now.join_keys)) {
  for (let j = 0; j < base.join_keys.length; j += 1) {
    const sides = (base.join_keys[j] && base.join_keys[j].sides) || [];
    const nowSides = (now.join_keys[j] && now.join_keys[j].sides) || [];
    for (let s = 0; s < sides.length; s += 1) {
      const side = sides[s];
      const current = nowSides[s];
      if (!side || side.watch !== true || !current) continue;
      if (typeof current.n !== 'number' || typeof current.d !== 'number') continue;
      if (current.n > current.d) {
        return held('join_doubles', 'The join on ' + (side.columns || []).join(', ') + ' in ' + shortName(side.table)
          + ' now matches more than one row, so it can count rows twice.');
      }
    }
  }
}

// Not run this time (a time-out, the warehouse, an error it cannot place): nothing more to judge.
if (run.state === 'timeout') return { outcome: 'not_checked', detail: 'Not checked this time: it did not finish.' };
if (run.state === 'error') {
  return { outcome: 'not_checked', detail: 'Not checked this time: Snowflake could not run it (error ' + (run.code || sqlstate || '?') + ').' };
}

// 4. It returns nothing, where it returned rows: only for an answer about a past period, then and now. An answer with
//    no date, or about the current period, may be legitimately empty (open tickets, overdue invoices, this month).
if (parsed && watch.relative !== true && base.past === true && now.past === true && run.state === 'ok' && base.had_rows === true) {
  const rows = Number(run.rows);
  if (rows === 0 || (rows === 1 && Number(run.filled) === 0)) {
    return held('now_empty', 'It returns nothing now, where it returned rows when it was approved.');
  }
}

// A note for the approver, never a hold: a past period moved by more than 1%, or its row count changed.
if (base.past === true && now.past === true && run.state === 'ok' && base.totals && run.totals) {
  const oldTotals = { rows: Number(base.row_count) };
  const newTotals = { rows: Number(run.rows) };
  let moved = oldTotals.rows !== newTotals.rows;
  for (const column of Object.keys(base.totals)) {
    if (!(column in run.totals)) continue;
    const was = Number(base.totals[column]);
    const is = Number(run.totals[column]);
    if (!isFinite(was) || !isFinite(is)) continue;
    oldTotals[column] = was;
    newTotals[column] = is;
    const change = was === 0 ? (is === 0 ? 0 : Infinity) : Math.abs(is - was) / Math.abs(was);
    if (change > 0.01) moved = true;
  }
  if (moved) {
    return { outcome: 'note', reason: 'past_changed', detail: 'A past period changed since it was approved.', old_totals: oldTotals, new_totals: newTotals };
  }
}
return { outcome: 'ok' };
// keep-right-judge: end
$$;

-- The check. For each certified answer offered to agents (or the one named), least recently checked first, at most
-- 100 per run, one run at a time, no new answer after 12 minutes and no new query after 14, and a run stops after 15
-- minutes (about a quarter credit at most on an X-Small warehouse; the rest go first next time):
-- 1. No baseline for its current version: take it (a re-run with its certified inputs, its columns, its key counts,
--    the change tokens, the totals when it is about a past period). first_check: never judged on a first check.
-- 2. The change test: SYSTEM$LAST_CHANGE_COMMIT_TIME of each table it reads. None moved and its last full re-run is
--    under 7 days old: unchanged, no re-run. A token that cannot be read counts as moved, with a re-run at most once a
--    day, and the run records it.
-- 3. The re-run: its certified SQL with its default inputs, bound as values the way run_certified_answer binds them,
--    then the judge above.
-- The 15 minutes: its caller bounds the run. ZLens calls it with a statement timeout of 900 seconds for that call
-- only; the daily task the agents page offers sets USER_TASK_TIMEOUT_MS = 900000. Each query runs in turn, as a plain
-- EXECUTE IMMEDIATE: an app's setup refuses to create a procedure that reads SYSTEM$GET_RESULTSET_STATUS, so a query
-- cannot be watched and cancelled from here, and an owner's rights procedure cannot set STATEMENT_TIMEOUT_IN_SECONDS
-- (it uses the caller's). Before an answer's queries run, it is recorded as not checked ("it did not finish"), each
-- statement committing by itself (no transaction is opened here); its outcome then replaces that. So a run stopped
-- mid-answer leaves that answer not checked that day, at the back of the queue, never held; a hold or a note stays.
-- Run by ZLens when it starts (if the last run is over a day old), once a day while it runs, right after an answer is
-- certified (certify: only answers with no baseline), from Check now on Saved queries, and by a daily task an admin
-- may make in their own database (task). start and daily do nothing when a run ended in the last 23 hours. It runs on
-- the warehouse in use: ZLens's is the app's own; a task's is the one the task names. With no certified answers it
-- returns at once, without a warehouse. Granted to app_admin only: it spends warehouse time.
CREATE OR REPLACE PROCEDURE app_public.keep_right_check(only_name VARCHAR DEFAULT NULL, run_trigger VARCHAR DEFAULT 'check_now')
RETURNS VARIANT
LANGUAGE SQL
EXECUTE AS OWNER
AS
$$
DECLARE
  trig VARCHAR;
  this_run VARCHAR;
  first_run VARCHAR;
  run_start TIMESTAMP_TZ;
  last_full TIMESTAMP_TZ;
  listed NUMBER DEFAULT NULL;
  shown RESULTSET;
  todo ARRAY;
  last_answer INTEGER;
  looked INTEGER DEFAULT 0;
  reran INTEGER DEFAULT 0;
  held_count INTEGER DEFAULT 0;
  note_count INTEGER DEFAULT 0;
  query_ms INTEGER DEFAULT 0;
  stopped_early BOOLEAN DEFAULT FALSE;
  token_error VARCHAR DEFAULT NULL;
  column_error VARCHAR DEFAULT NULL;
  run_error VARCHAR;
  name_pattern VARCHAR DEFAULT '("([^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)[.]("([^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)[.]("([^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)';
  -- One answer.
  ans VARIANT;
  aname VARCHAR;
  aversion NUMBER;
  checks VARIANT;
  parsed BOOLEAN;
  is_past BOOLEAN;
  prev VARIANT;
  baseline VARIANT;
  tables_read ARRAY;
  tname VARCHAR;
  tok VARCHAR;
  tokens OBJECT;
  token_failed BOOLEAN;
  prev_tokens VARIANT;
  changed ARRAY;
  rerun_ms NUMBER;
  now_ms NUMBER;
  due BOOLEAN;
  -- What the re-run found.
  cur_cols OBJECT;
  all_cols OBJECT;
  table_cols OBJECT;
  check_tables ARRAY;
  refs ARRAY;
  cname VARCHAR;
  dtype VARCHAR;
  keys_now ARRAY;
  key_sides ARRAY;
  side VARIANT;
  side_cols ARRAY;
  watched BOOLEAN;
  col_list VARCHAR;
  not_null VARCHAR;
  -- Jobs: the re-run first (when it can run), then each key count; each runs in turn.
  jobs ARRAY;
  results ARRAY;
  job VARIANT;
  q VARCHAR;
  job_binds INTEGER;
  res RESULTSET;
  job_value VARIANT;
  job_start TIMESTAMP_TZ;
  job_out VARIANT;
  -- The certified inputs at their defaults, bound as run_certified_answer binds them.
  declared VARIANT;
  bind_names VARIANT;
  defaults OBJECT;
  kinds OBJECT;
  vals ARRAY;
  missing_default BOOLEAN;
  input_name VARCHAR;
  row_places INTEGER;
  row_limit NUMBER;
  sql_text VARCHAR;
  wrapped VARCHAR;
  s1 VARCHAR;
  s2 VARCHAR;
  s3 VARCHAR;
  s4 VARCHAR;
  s5 VARCHAR;
  s6 VARCHAR;
  s7 VARCHAR;
  s8 VARCHAR;
  run_facts VARIANT;
  run_value VARIANT;
  counts OBJECT;
  side_a VARIANT;
  side_b VARIANT;
  count_a VARIANT;
  count_b VARIANT;
  watch_a BOOLEAN;
  watch_b BOOLEAN;
  cur_cols_txt VARCHAR;
  keys_txt VARCHAR;
  totals_txt VARCHAR;
  baseline_txt VARCHAR;
  now_txt VARCHAR;
  checks_txt VARCHAR;
  -- The outcome.
  verdict VARIANT;
  outcome VARCHAR;
  reason VARCHAR;
  detail VARCHAR;
  old_totals_txt VARCHAR;
  new_totals_txt VARCHAR;
  changed_txt VARCHAR;
  tokens_txt VARCHAR;
  keep_verdict BOOLEAN;
  did_rerun BOOLEAN;
  had_rows BOOLEAN;
  row_count NUMBER;
  ran BOOLEAN;
  answer_error VARCHAR;
BEGIN
  trig := LOWER(TRIM(COALESCE(run_trigger, 'check_now')));
  IF (trig NOT IN ('start', 'daily', 'check_now', 'task', 'certify')) THEN
    RETURN OBJECT_CONSTRUCT('status', 'refused', 'message', 'run_trigger must be start, daily, check_now, task or certify.');
  END IF;

  -- No certified answers: nothing to check, and the warehouse is not woken for it (SHOW needs none).
  BEGIN
    shown := (EXECUTE IMMEDIATE 'SHOW TABLES LIKE ''CERTIFIED_ANSWERS'' IN SCHEMA core');
    LET sc CURSOR FOR shown;
    FOR shown_row IN sc DO
      listed := shown_row."rows";
    END FOR;
  EXCEPTION
    WHEN OTHER THEN
      listed := NULL;
  END;
  IF (listed = 0) THEN
    RETURN OBJECT_CONSTRUCT('status', 'nothing', 'message', 'There are no certified answers to check.');
  END IF;

  -- start and daily: once a day is enough, whoever ran it (ZLens, Check now, or an admin's task).
  IF (trig IN ('start', 'daily')) THEN
    SELECT MAX(started_at) INTO :last_full
      FROM core.keep_right_runs
     WHERE ended_at IS NOT NULL AND error IS NULL AND only_name IS NULL AND run_trigger <> 'certify';
    IF (last_full IS NOT NULL AND last_full > DATEADD('hour', -23, CURRENT_TIMESTAMP())) THEN
      RETURN OBJECT_CONSTRUCT('status', 'skipped', 'message', 'The last check ran less than a day ago.',
        'last_run_at', TO_VARCHAR(CONVERT_TIMEZONE('UTC', last_full), 'YYYY-MM-DD"T"HH24:MI:SS.FF3"Z"'));
    END IF;
  END IF;

  -- One run at a time: the earliest unfinished run of the last 3 hours goes on, a later one gives way.
  this_run := UUID_STRING();
  run_start := CURRENT_TIMESTAMP();
  INSERT INTO core.keep_right_runs (run_id, started_at, run_trigger, only_name) VALUES (:this_run, :run_start, :trig, :only_name);
  SELECT ANY_VALUE(r.run_id) INTO :first_run
    FROM (SELECT run_id FROM core.keep_right_runs
           WHERE ended_at IS NULL AND started_at > DATEADD('hour', -3, CURRENT_TIMESTAMP())
           ORDER BY started_at, run_id LIMIT 1) r;
  IF (first_run IS NOT NULL AND first_run <> this_run) THEN
    DELETE FROM core.keep_right_runs WHERE run_id = :this_run;
    RETURN OBJECT_CONSTRUCT('status', 'busy', 'message', 'A check is already running. One runs at a time; this one did not start.');
  END IF;

  -- Housekeeping: outcomes and baselines of answers no longer certified as they were, and runs older than 90 days.
  DELETE FROM core.keep_right WHERE name NOT IN (SELECT name FROM core.certified_answers WHERE name IS NOT NULL);
  DELETE FROM core.keep_right_baselines b
   WHERE NOT EXISTS (SELECT 1 FROM core.certified_answers c WHERE c.name = b.name AND c.version = b.version);
  DELETE FROM core.keep_right_runs WHERE started_at < DATEADD('day', -90, CURRENT_TIMESTAMP());

  -- The answers to look at: least recently checked first, at most 100. certify: only those with no baseline yet.
  SELECT ARRAY_AGG(t.item) WITHIN GROUP (ORDER BY t.pos) INTO :todo
    FROM (
      SELECT ROW_NUMBER() OVER (ORDER BY k.checked_at ASC NULLS FIRST, a.name) AS pos,
             OBJECT_CONSTRUCT('name', a.name, 'version', a.version, 'sql_text', a.sql_text, 'binds', a.binds,
               'inputs', a.inputs, 'tables_read', a.tables_read, 'checks', a.checks,
               'prev', IFF(k.name IS NULL, NULL, OBJECT_CONSTRUCT('version', k.version, 'outcome', k.outcome,
                 'reason', k.reason, 'rerun_ms', DATE_PART(EPOCH_MILLISECOND, k.rerun_at), 'tokens', k.tokens)),
               'baseline', IFF(b.name IS NULL, NULL, OBJECT_CONSTRUCT('column_types', b.column_types,
                 'join_keys', b.join_keys, 'ran', b.ran, 'had_rows', b.had_rows, 'tokens', b.tokens, 'past', b.past,
                 'row_count', b.row_count, 'totals', b.totals))) AS item
        FROM core.certified_answers a
        LEFT JOIN core.keep_right k ON k.name = a.name
        LEFT JOIN core.keep_right_baselines b ON b.name = a.name AND b.version = a.version AND COALESCE(b.ran, TRUE)
       WHERE COALESCE(a.offered, FALSE) AND a.sql_text IS NOT NULL AND a.version IS NOT NULL
         AND (:only_name IS NULL OR a.name = :only_name)
         AND (:trig <> 'certify' OR b.name IS NULL)
      QUALIFY pos <= 100
    ) t;
  last_answer := COALESCE(ARRAY_SIZE(todo), 0) - 1;

  IF (last_answer >= 0) THEN
  FOR i IN 0 TO last_answer DO
    -- After 12 minutes no new answer starts; the rest go first next time.
    IF (DATEDIFF('second', run_start, CURRENT_TIMESTAMP()) > 720) THEN
      stopped_early := TRUE;
      BREAK;
    END IF;
    ans := GET(todo, i);
    aname := GET(ans, 'name')::VARCHAR;
    aversion := GET(ans, 'version')::NUMBER;
    looked := looked + 1;
    BEGIN
      checks := GET(ans, 'checks');
      parsed := COALESCE(GET(checks, 'parsed')::BOOLEAN, FALSE);
      -- About a past period: no relative date, and every date it filters on is before this month (UTC).
      is_past := parsed AND NOT COALESCE(GET(checks, 'relative')::BOOLEAN, FALSE)
        AND COALESCE(TRY_TO_DATE(GET(checks, 'latestDate')::VARCHAR, 'YYYY-MM-DD')
          < DATE_TRUNC('MONTH', CONVERT_TIMEZONE('UTC', CURRENT_TIMESTAMP())::DATE), FALSE);
      prev := GET(ans, 'prev');
      IF (prev IS NOT NULL AND GET(prev, 'version')::NUMBER <> aversion) THEN
        prev := NULL;  -- a new version: its old outcome no longer applies
      END IF;
      baseline := GET(ans, 'baseline');
      -- The tables it reads, as its checks name them (quoted where a name needs it); else as the list names them.
      IF (parsed AND GET(checks, 'tables') IS NOT NULL AND ARRAY_SIZE(OBJECT_KEYS(GET(checks, 'tables')::OBJECT)) > 0) THEN
        tables_read := OBJECT_KEYS(GET(checks, 'tables')::OBJECT);
      ELSE
        tables_read := COALESCE(GET(ans, 'tables_read')::ARRAY, ARRAY_CONSTRUCT());
      END IF;

      -- 1. The change tokens of what it reads.
      tokens := OBJECT_CONSTRUCT();
      token_failed := FALSE;
      IF (ARRAY_SIZE(tables_read) > 0) THEN
        FOR t IN 0 TO ARRAY_SIZE(tables_read) - 1 DO
          tname := GET(tables_read, t)::VARCHAR;
          BEGIN
            SELECT SYSTEM$LAST_CHANGE_COMMIT_TIME(:tname)::VARCHAR INTO :tok;
            tokens := OBJECT_INSERT(tokens, tname, TO_VARIANT(tok), TRUE);
          EXCEPTION
            WHEN OTHER THEN
              token_failed := TRUE;
              token_error := COALESCE(token_error, LEFT(SQLERRM, 300));
          END;
        END FOR;
      END IF;
      prev_tokens := GET(prev, 'tokens');
      rerun_ms := GET(prev, 'rerun_ms')::NUMBER;
      now_ms := DATE_PART(EPOCH_MILLISECOND, CURRENT_TIMESTAMP());
      changed := NULL;
      IF (baseline IS NULL) THEN
        due := TRUE;
      ELSEIF (token_failed OR prev_tokens IS NULL) THEN
        due := (rerun_ms IS NULL OR now_ms - rerun_ms >= 86400000);
      ELSE
        changed := ARRAY_CONSTRUCT();
        IF (ARRAY_SIZE(tables_read) > 0) THEN
          FOR t IN 0 TO ARRAY_SIZE(tables_read) - 1 DO
            tname := GET(tables_read, t)::VARCHAR;
            IF (COALESCE(GET(prev_tokens, tname)::VARCHAR, '') <> COALESCE(GET(tokens, tname)::VARCHAR, '')) THEN
              changed := ARRAY_APPEND(changed, tname);
            END IF;
          END FOR;
        END IF;
        due := (ARRAY_SIZE(changed) > 0 OR rerun_ms IS NULL OR now_ms - rerun_ms >= 7 * 86400000);
      END IF;
      changed_txt := TO_JSON(changed);
      tokens_txt := TO_JSON(tokens);
      old_totals_txt := NULL;
      new_totals_txt := NULL;
      reason := NULL;
      detail := NULL;

      IF (NOT due) THEN
        outcome := 'unchanged';
        did_rerun := FALSE;
      ELSE
        -- Before its queries: not checked, "it did not finish", committed at once (no transaction is open). If the run
        -- stops before this answer's outcome is written (its caller's 15 minutes), it stays so: not checked that day,
        -- at the back of the queue, never held. A hold or a note stays as it is, as for any not checked.
        IF (COALESCE(GET(prev, 'outcome')::VARCHAR, '') IN ('held', 'note')) THEN
          UPDATE core.keep_right SET checked_at = CURRENT_TIMESTAMP(), run_id = :this_run WHERE name = :aname;
        ELSE
          MERGE INTO core.keep_right t
            USING (SELECT :aname AS name) s ON t.name = s.name
            WHEN MATCHED THEN UPDATE SET version = :aversion, checked_at = CURRENT_TIMESTAMP(), outcome = 'not_checked',
              reason = NULL, detail = 'Not checked this time: it did not finish.', tables_changed = PARSE_JSON(:changed_txt),
              old_totals = NULL, new_totals = NULL, found_at = NULL, run_id = :this_run
            WHEN NOT MATCHED THEN INSERT (name, version, checked_at, outcome, detail, tables_changed, run_id)
              VALUES (:aname, :aversion, CURRENT_TIMESTAMP(), 'not_checked', 'Not checked this time: it did not finish.',
                PARSE_JSON(:changed_txt), :this_run);
        END IF;
        -- 2. Its columns, as Snowflake lists them (SHOW COLUMNS needs no warehouse). Not listed: not judged on its
        --    columns, never held for it; the run records the first such error.
        cur_cols := OBJECT_CONSTRUCT();
        IF (parsed AND GET(checks, 'tables') IS NOT NULL) THEN
          check_tables := OBJECT_KEYS(GET(checks, 'tables')::OBJECT);
          IF (ARRAY_SIZE(check_tables) > 0) THEN
            FOR t IN 0 TO ARRAY_SIZE(check_tables) - 1 DO
              tname := GET(check_tables, t)::VARCHAR;
              refs := COALESCE(GET(GET(checks, 'tables'), tname)::ARRAY, ARRAY_CONSTRUCT());
              IF (ARRAY_SIZE(refs) > 0 AND REGEXP_LIKE(tname, name_pattern)) THEN
                BEGIN
                  all_cols := OBJECT_CONSTRUCT();
                  LET col_rs RESULTSET := (EXECUTE IMMEDIATE 'SHOW COLUMNS IN ' || :tname);
                  LET cc CURSOR FOR col_rs;
                  FOR col IN cc DO
                    dtype := UPPER(COALESCE(GET(TRY_PARSE_JSON(col."data_type"), 'type')::VARCHAR, ''));
                    all_cols := OBJECT_INSERT(all_cols, col."column_name",
                      TO_VARIANT(IFF(dtype IN ('FIXED', 'REAL', 'NUMBER', 'FLOAT', 'DECFLOAT'), 'number',
                        IFF(dtype IN ('TEXT', 'VARCHAR', 'STRING'), 'text',
                        IFF(dtype IN ('DATE', 'TIME', 'TIMESTAMP', 'TIMESTAMP_LTZ', 'TIMESTAMP_NTZ', 'TIMESTAMP_TZ'), 'date or time',
                        IFF(dtype = 'BOOLEAN', 'boolean', 'other'))))), TRUE);
                  END FOR;
                  IF (ARRAY_SIZE(OBJECT_KEYS(all_cols)) > 0) THEN
                    table_cols := OBJECT_CONSTRUCT();
                    FOR r IN 0 TO ARRAY_SIZE(refs) - 1 DO
                      cname := GET(refs, r)::VARCHAR;
                      table_cols := OBJECT_INSERT(table_cols, cname, COALESCE(GET(all_cols, cname), TO_VARIANT('absent')), TRUE);
                    END FOR;
                    cur_cols := OBJECT_INSERT(cur_cols, tname, table_cols, TRUE);
                  END IF;
                EXCEPTION
                  WHEN OTHER THEN
                    column_error := COALESCE(column_error, LEFT(:tname || ': ' || SQLERRM, 300));
                END;
              END IF;
            END FOR;
          END IF;
        END IF;

        -- 3. The jobs. The re-run: the certified SQL with each input at its default, bound as a value.
        jobs := ARRAY_CONSTRUCT();
        missing_default := FALSE;
        declared := COALESCE(GET(ans, 'inputs'), PARSE_JSON('[]'));
        bind_names := COALESCE(GET(ans, 'binds'), PARSE_JSON('[]'));
        defaults := OBJECT_CONSTRUCT();
        kinds := OBJECT_CONSTRUCT();
        vals := ARRAY_CONSTRUCT();
        row_places := 0;
        row_limit := NULL;
        IF (ARRAY_SIZE(declared) > 0) THEN
          FOR p IN 0 TO ARRAY_SIZE(declared) - 1 DO
            input_name := GET(GET(declared, p), 'name')::VARCHAR;
            IF (GET(GET(declared, p), 'default') IS NULL OR IS_NULL_VALUE(GET(GET(declared, p), 'default'))) THEN
              missing_default := TRUE;
            ELSE
              defaults := OBJECT_INSERT(defaults, input_name, TO_VARIANT(GET(GET(declared, p), 'default')::VARCHAR), TRUE);
              kinds := OBJECT_INSERT(kinds, input_name, GET(GET(declared, p), 'kind'), TRUE);
            END IF;
          END FOR;
        END IF;
        sql_text := GET(ans, 'sql_text')::VARCHAR;
        IF (NOT missing_default AND ARRAY_SIZE(bind_names) <= 8) THEN
          IF (ARRAY_SIZE(bind_names) > 0) THEN
            FOR p IN 0 TO ARRAY_SIZE(bind_names) - 1 DO
              input_name := GET(bind_names, p)::VARCHAR;
              IF (GET(defaults, input_name) IS NULL) THEN
                missing_default := TRUE;
              ELSEIF (GET(kinds, input_name)::VARCHAR = 'row_count') THEN
                row_places := row_places + 1;
                row_limit := TRY_TO_NUMBER(GET(defaults, input_name)::VARCHAR);
              ELSE
                vals := ARRAY_APPEND(vals, GET(defaults, input_name));
              END IF;
            END FOR;
          END IF;
          IF (row_places > 0) THEN
            IF (row_places = 1 AND row_limit IS NOT NULL AND REGEXP_COUNT(sql_text, 'LIMIT[[:space:]]+[?]', 1, 'i') = 1) THEN
              sql_text := REGEXP_REPLACE(sql_text, 'LIMIT[[:space:]]+[?]', 'LIMIT ' || TO_VARCHAR(row_limit::INTEGER), 1, 0, 'i');
            ELSE
              missing_default := TRUE;
            END IF;
          END IF;
        ELSE
          missing_default := TRUE;
        END IF;
        IF (NOT missing_default) THEN
          -- One row back: the row count, how many values its first row has, and for a past period each numeric
          -- column's total. Never a row.
          wrapped := 'WITH zlens_keep_right AS (SELECT OBJECT_CONSTRUCT_KEEP_NULL(*) AS o FROM (' || CHR(10) || sql_text || CHR(10) || '))'
            || ' SELECT OBJECT_CONSTRUCT(''rows'', (SELECT COUNT(*) FROM zlens_keep_right),'
            || ' ''filled'', (SELECT COUNT_IF(NOT IS_NULL_VALUE(f.value)) FROM (SELECT o FROM zlens_keep_right LIMIT 1) x, LATERAL FLATTEN(INPUT => x.o) f)'
            || IFF(is_past, ', ''totals'', (SELECT OBJECT_AGG(s.k, s.total::VARIANT) FROM (SELECT f.key AS k, SUM(f.value::FLOAT) AS total'
              || ' FROM zlens_keep_right, LATERAL FLATTEN(INPUT => zlens_keep_right.o) f'
              || ' WHERE IS_INTEGER(f.value) OR IS_DECIMAL(f.value) OR IS_DOUBLE(f.value) GROUP BY f.key) s)', '')
            || ') AS v';
          jobs := ARRAY_APPEND(jobs, OBJECT_CONSTRUCT('kind', 'run', 'q', wrapped, 'binds', ARRAY_SIZE(vals)));
        END IF;
        s1 := GET(vals, 0)::VARCHAR;
        s2 := GET(vals, 1)::VARCHAR;
        s3 := GET(vals, 2)::VARCHAR;
        s4 := GET(vals, 3)::VARCHAR;
        s5 := GET(vals, 4)::VARCHAR;
        s6 := GET(vals, 5)::VARCHAR;
        s7 := GET(vals, 6)::VARCHAR;
        s8 := GET(vals, 7)::VARCHAR;

        -- The key counts: every side at the baseline; after that only the sides the check watches.
        key_sides := ARRAY_CONSTRUCT();
        IF (parsed) THEN
          IF (baseline IS NULL) THEN
            IF (GET(checks, 'joins') IS NOT NULL AND ARRAY_SIZE(GET(checks, 'joins')::ARRAY) > 0) THEN
              FOR j IN 0 TO ARRAY_SIZE(GET(checks, 'joins')::ARRAY) - 1 DO
                key_sides := ARRAY_APPEND(key_sides, GET(GET(GET(checks, 'joins'), j), 'sides'));
              END FOR;
            END IF;
          ELSEIF (GET(baseline, 'join_keys') IS NOT NULL AND ARRAY_SIZE(GET(baseline, 'join_keys')::ARRAY) > 0) THEN
            FOR j IN 0 TO ARRAY_SIZE(GET(baseline, 'join_keys')::ARRAY) - 1 DO
              key_sides := ARRAY_APPEND(key_sides, GET(GET(GET(baseline, 'join_keys'), j), 'sides'));
            END FOR;
          END IF;
          IF (ARRAY_SIZE(key_sides) > 0) THEN
            FOR j IN 0 TO ARRAY_SIZE(key_sides) - 1 DO
              FOR s IN 0 TO 1 DO
                side := GET(GET(key_sides, j), s);
                tname := GET(side, 'table')::VARCHAR;
                side_cols := COALESCE(GET(side, 'columns')::ARRAY, ARRAY_CONSTRUCT());
                watched := (baseline IS NULL OR COALESCE(GET(side, 'watch')::BOOLEAN, FALSE));
                IF (watched AND tname IS NOT NULL AND REGEXP_LIKE(tname, name_pattern) AND ARRAY_SIZE(side_cols) BETWEEN 1 AND 8) THEN
                  col_list := '';
                  not_null := '';
                  FOR c IN 0 TO ARRAY_SIZE(side_cols) - 1 DO
                    cname := '"' || REPLACE(GET(side_cols, c)::VARCHAR, '"', '""') || '"';
                    col_list := col_list || IFF(c = 0, '', ', ') || cname;
                    not_null := not_null || IFF(c = 0, '', ' AND ') || cname || ' IS NOT NULL';
                  END FOR;
                  jobs := ARRAY_APPEND(jobs, OBJECT_CONSTRUCT('kind', 'key', 'join', j, 'side', s, 'binds', 0,
                    'q', 'SELECT OBJECT_CONSTRUCT(''n'', COUNT_IF(' || not_null || '), ''d'', COUNT(DISTINCT ' || col_list || ')) AS v FROM ' || tname));
                END IF;
              END FOR;
            END FOR;
          END IF;
        END IF;

        -- Each job in turn. Its caller's timeout (15 minutes) is the only one: see the top of this procedure.
        results := ARRAY_CONSTRUCT();
        IF (ARRAY_SIZE(jobs) > 0) THEN
          FOR jb IN 0 TO ARRAY_SIZE(jobs) - 1 DO
            job := GET(jobs, jb);
            q := GET(job, 'q')::VARCHAR;
            job_binds := GET(job, 'binds')::INTEGER;
            job_value := NULL;
            job_start := CURRENT_TIMESTAMP();
            -- After 14 minutes no new query starts: not run, so not judged (its caller stops the run at 15).
            IF (DATEDIFF('second', run_start, CURRENT_TIMESTAMP()) > 840) THEN
              stopped_early := TRUE;
              job_out := OBJECT_CONSTRUCT('state', 'timeout');
            ELSE
            BEGIN
              CASE (job_binds)
                WHEN 0 THEN res := (EXECUTE IMMEDIATE :q);
                WHEN 1 THEN res := (EXECUTE IMMEDIATE :q USING (s1));
                WHEN 2 THEN res := (EXECUTE IMMEDIATE :q USING (s1, s2));
                WHEN 3 THEN res := (EXECUTE IMMEDIATE :q USING (s1, s2, s3));
                WHEN 4 THEN res := (EXECUTE IMMEDIATE :q USING (s1, s2, s3, s4));
                WHEN 5 THEN res := (EXECUTE IMMEDIATE :q USING (s1, s2, s3, s4, s5));
                WHEN 6 THEN res := (EXECUTE IMMEDIATE :q USING (s1, s2, s3, s4, s5, s6));
                WHEN 7 THEN res := (EXECUTE IMMEDIATE :q USING (s1, s2, s3, s4, s5, s6, s7));
                ELSE res := (EXECUTE IMMEDIATE :q USING (s1, s2, s3, s4, s5, s6, s7, s8));
              END CASE;
              LET jc CURSOR FOR res;
              FOR jr IN jc DO
                job_value := jr.v;
              END FOR;
              job_out := OBJECT_CONSTRUCT('state', 'ok', 'v', job_value);
            EXCEPTION
              WHEN OTHER THEN
                job_out := OBJECT_CONSTRUCT('state', 'error', 'code', SQLCODE, 'sqlstate', SQLSTATE, 'message', LEFT(SQLERRM, 1000));
            END;
            END IF;
            query_ms := query_ms + DATEDIFF('millisecond', job_start, CURRENT_TIMESTAMP());
            results := ARRAY_APPEND(results, OBJECT_INSERT(job_out::OBJECT, 'job', job, TRUE));
          END FOR;
        END IF;

        -- The facts, from the jobs.
        run_facts := OBJECT_CONSTRUCT('state', 'skipped');
        counts := OBJECT_CONSTRUCT();
        IF (ARRAY_SIZE(results) > 0) THEN
          FOR jb IN 0 TO ARRAY_SIZE(results) - 1 DO
            job_out := GET(results, jb);
            IF (GET(GET(job_out, 'job'), 'kind')::VARCHAR = 'run') THEN
              run_value := GET(job_out, 'v');
              run_facts := OBJECT_CONSTRUCT('state', GET(job_out, 'state'), 'rows', GET(run_value, 'rows'),
                'filled', GET(run_value, 'filled'), 'totals', GET(run_value, 'totals'), 'code', GET(job_out, 'code'),
                'sqlstate', GET(job_out, 'sqlstate'), 'message', GET(job_out, 'message'));
              reran := reran + 1;
            ELSEIF (GET(job_out, 'state')::VARCHAR = 'ok') THEN
              counts := OBJECT_INSERT(counts, TO_VARCHAR(GET(GET(job_out, 'job'), 'join')::INTEGER) || ':'
                || TO_VARCHAR(GET(GET(job_out, 'job'), 'side')::INTEGER), GET(job_out, 'v'), TRUE);
            END IF;
          END FOR;
        END IF;
        -- Each join's two sides with their counts. At the baseline a side is watched when it was unique, the other
        -- side had duplicates (a many-to-one join), and the answer does not also filter its table.
        keys_now := ARRAY_CONSTRUCT();
        IF (ARRAY_SIZE(key_sides) > 0) THEN
          FOR j IN 0 TO ARRAY_SIZE(key_sides) - 1 DO
            side_a := GET(GET(key_sides, j), 0);
            side_b := GET(GET(key_sides, j), 1);
            count_a := GET(counts, TO_VARCHAR(j) || ':0');
            count_b := GET(counts, TO_VARCHAR(j) || ':1');
            IF (baseline IS NULL) THEN
              watch_a := COALESCE(GET(count_a, 'n')::NUMBER > 0 AND GET(count_a, 'n')::NUMBER = GET(count_a, 'd')::NUMBER
                AND GET(count_b, 'n')::NUMBER > GET(count_b, 'd')::NUMBER AND NOT COALESCE(GET(side_a, 'filtered')::BOOLEAN, FALSE), FALSE);
              watch_b := COALESCE(GET(count_b, 'n')::NUMBER > 0 AND GET(count_b, 'n')::NUMBER = GET(count_b, 'd')::NUMBER
                AND GET(count_a, 'n')::NUMBER > GET(count_a, 'd')::NUMBER AND NOT COALESCE(GET(side_b, 'filtered')::BOOLEAN, FALSE), FALSE);
            ELSE
              watch_a := COALESCE(GET(side_a, 'watch')::BOOLEAN, FALSE);
              watch_b := COALESCE(GET(side_b, 'watch')::BOOLEAN, FALSE);
            END IF;
            keys_now := ARRAY_APPEND(keys_now, OBJECT_CONSTRUCT('sides', ARRAY_CONSTRUCT(
              OBJECT_CONSTRUCT('table', GET(side_a, 'table'), 'columns', GET(side_a, 'columns'), 'filtered', GET(side_a, 'filtered'),
                'watch', watch_a, 'n', GET(count_a, 'n'), 'd', GET(count_a, 'd')),
              OBJECT_CONSTRUCT('table', GET(side_b, 'table'), 'columns', GET(side_b, 'columns'), 'filtered', GET(side_b, 'filtered'),
                'watch', watch_b, 'n', GET(count_b, 'n'), 'd', GET(count_b, 'd')))));
          END FOR;
        END IF;
        cur_cols_txt := TO_JSON(cur_cols);
        keys_txt := TO_JSON(keys_now);
        totals_txt := TO_JSON(GET(run_facts, 'totals'));

        IF (baseline IS NULL) THEN
          -- 4a. The baseline.
          ran := IFF(GET(run_facts, 'state')::VARCHAR = 'ok', TRUE, IFF(GET(run_facts, 'state')::VARCHAR = 'skipped', NULL, FALSE));
          row_count := GET(run_facts, 'rows')::NUMBER;
          had_rows := IFF(ran, row_count > 0 AND NOT (row_count = 1 AND GET(run_facts, 'filled')::NUMBER = 0), NULL);
          MERGE INTO core.keep_right_baselines t
            USING (SELECT :aname AS name, :aversion AS version) s ON t.name = s.name AND t.version = s.version
            WHEN MATCHED THEN UPDATE SET taken_at = CURRENT_TIMESTAMP(), column_types = PARSE_JSON(:cur_cols_txt),
              join_keys = PARSE_JSON(:keys_txt), ran = :ran, had_rows = :had_rows, tokens = PARSE_JSON(:tokens_txt),
              past = :is_past, row_count = IFF(:is_past, :row_count, NULL), totals = IFF(:is_past, PARSE_JSON(:totals_txt), NULL)
            WHEN NOT MATCHED THEN INSERT (name, version, taken_at, column_types, join_keys, ran, had_rows, tokens, past, row_count, totals)
              VALUES (:aname, :aversion, CURRENT_TIMESTAMP(), PARSE_JSON(:cur_cols_txt), PARSE_JSON(:keys_txt), :ran, :had_rows,
                PARSE_JSON(:tokens_txt), :is_past, IFF(:is_past, :row_count, NULL), IFF(:is_past, PARSE_JSON(:totals_txt), NULL));
          DELETE FROM core.keep_right_baselines WHERE name = :aname AND version <> :aversion;
          outcome := 'first_check';
          did_rerun := COALESCE(ran, TRUE);
          IF (NOT did_rerun) THEN
            detail := IFF(GET(run_facts, 'state')::VARCHAR = 'timeout',
              'Its first check did not finish. ZLens tries again at the next check.',
              'Its first check could not run it. ZLens tries again at the next check.');
          END IF;
        ELSE
          -- 4b. The judge.
          baseline_txt := TO_JSON(baseline);
          now_txt := TO_JSON(OBJECT_CONSTRUCT('column_types', cur_cols, 'join_keys', keys_now, 'run', run_facts, 'past', is_past));
          checks_txt := TO_JSON(checks);
          SELECT core.keep_right_judge(:baseline_txt, :now_txt, :checks_txt) INTO :verdict;
          outcome := GET(verdict, 'outcome')::VARCHAR;
          reason := GET(verdict, 'reason')::VARCHAR;
          detail := GET(verdict, 'detail')::VARCHAR;
          old_totals_txt := TO_JSON(GET(verdict, 'old_totals'));
          new_totals_txt := TO_JSON(GET(verdict, 'new_totals'));
          did_rerun := (outcome <> 'not_checked');
        END IF;
      END IF;

      -- 5. The outcome. Unchanged or not checked leaves a hold or a note as it was.
      keep_verdict := (outcome IN ('unchanged', 'not_checked') AND COALESCE(GET(prev, 'outcome')::VARCHAR, '') IN ('held', 'note'));
      IF (keep_verdict) THEN
        outcome := GET(prev, 'outcome')::VARCHAR;
      END IF;
      held_count := held_count + IFF(outcome = 'held', 1, 0);
      note_count := note_count + IFF(outcome = 'note', 1, 0);
      -- History's change log: a row when an answer is held, and when a check finds a held one fixed (released).
      IF (NOT keep_verdict AND ((outcome = 'held' AND (COALESCE(GET(prev, 'outcome')::VARCHAR, '') <> 'held'
            OR COALESCE(GET(prev, 'reason')::VARCHAR, '') <> COALESCE(reason, '')))
          OR (outcome IN ('ok', 'note') AND COALESCE(GET(prev, 'outcome')::VARCHAR, '') = 'held'))) THEN
        BEGIN
          INSERT INTO core.history_log (commit_id, changed_at, changed_by, item, kind, version, change, certified)
            VALUES (:this_run, CURRENT_TIMESTAMP(), 'Keep-right check', :aname, 'saved_query', :aversion,
              IFF(:outcome = 'held', 'held: ' || COALESCE(:reason, ''), 'released'), FALSE);
        EXCEPTION
          WHEN OTHER THEN
            NULL;
        END;
      END IF;
      IF (keep_verdict) THEN
        UPDATE core.keep_right SET checked_at = CURRENT_TIMESTAMP(), run_id = :this_run WHERE name = :aname;
      ELSE
        MERGE INTO core.keep_right t
          USING (SELECT :aname AS name) s ON t.name = s.name
          WHEN MATCHED THEN UPDATE SET version = :aversion, checked_at = CURRENT_TIMESTAMP(), outcome = :outcome,
            reason = :reason, detail = :detail, tables_changed = PARSE_JSON(:changed_txt),
            old_totals = PARSE_JSON(:old_totals_txt), new_totals = PARSE_JSON(:new_totals_txt),
            found_at = IFF(:outcome IN ('held', 'note'),
              IFF(t.version = :aversion AND t.outcome = :outcome AND COALESCE(t.reason, '') = COALESCE(:reason, '') AND t.found_at IS NOT NULL,
                t.found_at, CURRENT_TIMESTAMP()), NULL),
            rerun_at = IFF(:did_rerun, CURRENT_TIMESTAMP(), t.rerun_at),
            tokens = IFF(:did_rerun, PARSE_JSON(:tokens_txt), t.tokens), run_id = :this_run
          WHEN NOT MATCHED THEN INSERT (name, version, checked_at, outcome, reason, detail, tables_changed, old_totals,
              new_totals, found_at, rerun_at, tokens, run_id)
            VALUES (:aname, :aversion, CURRENT_TIMESTAMP(), :outcome, :reason, :detail, PARSE_JSON(:changed_txt),
              PARSE_JSON(:old_totals_txt), PARSE_JSON(:new_totals_txt), IFF(:outcome IN ('held', 'note'), CURRENT_TIMESTAMP(), NULL),
              IFF(:did_rerun, CURRENT_TIMESTAMP(), NULL), IFF(:did_rerun, PARSE_JSON(:tokens_txt), NULL), :this_run);
      END IF;
    EXCEPTION
      WHEN OTHER THEN
        -- A failure in one answer is recorded on it, never as a hold, and the run moves on.
        answer_error := LEFT(SQLERRM, 300);
        BEGIN
          MERGE INTO core.keep_right t
            USING (SELECT :aname AS name) s ON t.name = s.name
            WHEN MATCHED AND t.version = :aversion AND t.outcome IN ('held', 'note') THEN UPDATE SET checked_at = CURRENT_TIMESTAMP(), run_id = :this_run
            WHEN MATCHED THEN UPDATE SET version = :aversion, checked_at = CURRENT_TIMESTAMP(), outcome = 'not_checked', reason = NULL,
              detail = 'Not checked this time: ' || :answer_error, tables_changed = NULL, old_totals = NULL, new_totals = NULL,
              found_at = NULL, run_id = :this_run
            WHEN NOT MATCHED THEN INSERT (name, version, checked_at, outcome, detail, run_id)
              VALUES (:aname, :aversion, CURRENT_TIMESTAMP(), 'not_checked', 'Not checked this time: ' || :answer_error, :this_run);
        EXCEPTION
          WHEN OTHER THEN
            NULL;
        END;
    END;
  END FOR;
  END IF;

  UPDATE core.keep_right_runs
     SET ended_at = CURRENT_TIMESTAMP(), looked_at = :looked, rerun = :reran, held = :held_count, noted = :note_count,
         elapsed_ms = DATEDIFF('millisecond', started_at, CURRENT_TIMESTAMP()), query_ms = :query_ms,
         stopped_early = :stopped_early, token_error = :token_error, column_error = :column_error
   WHERE run_id = :this_run;
  RETURN OBJECT_CONSTRUCT('status', 'done', 'run_id', this_run, 'trigger', trig, 'looked_at', looked, 'rerun', reran,
    'held', held_count, 'notes', note_count, 'query_ms', query_ms, 'stopped_early', stopped_early,
    'token_error', token_error, 'column_error', column_error);
EXCEPTION
  WHEN OTHER THEN
    run_error := LEFT(SQLERRM, 1000);
    BEGIN
      UPDATE core.keep_right_runs
         SET ended_at = CURRENT_TIMESTAMP(), looked_at = :looked, rerun = :reran, query_ms = :query_ms, error = :run_error,
             elapsed_ms = DATEDIFF('millisecond', started_at, CURRENT_TIMESTAMP()), column_error = :column_error
       WHERE run_id = :this_run;
    EXCEPTION
      WHEN OTHER THEN
        NULL;
    END;
    RETURN OBJECT_CONSTRUCT('status', 'error', 'message', 'The keep-right check did not finish. Nothing was held because of it.', 'detail', run_error);
END;
$$;
GRANT USAGE ON PROCEDURE app_public.keep_right_check(VARCHAR, VARCHAR) TO APPLICATION ROLE app_admin;

-- Launch app (V2): Snowsight's Launch app button opens this page (manifest default_streamlit). It
-- starts ZLens when it has stopped, waits until Snowflake reports it READY, and only then offers
-- Open ZLens and its address, so no one lands on Snowflake's "service is not yet running" page. It
-- reads no customer data and calls nothing outside Snowflake: only the two procedures below. It runs
-- on the app's own extra-small warehouse, or on the one a viewer picked when Snowsight asked for one
-- (the ready page names it), which an open page keeps running (about 15 minutes after its last use).
-- Once ZLens is ready it checks again every minute for 10 minutes, then stops so the warehouse can
-- suspend, and every state says when it was checked. app_url() stays for SQL.

-- The state the launcher shows: the service status, its address, the configured ZLens user, and setup's
-- status when there is one (onboarding design P5), with Ask's readiness in it. Starts nothing. READY means the service is RUNNING and its container reports READY (a service
-- reports RUNNING; READY is its container's state); RUNNING with a container not ready yet is PENDING.
CREATE OR REPLACE PROCEDURE app_public.launcher_status()
RETURNS VARIANT
LANGUAGE SQL
AS
$$
DECLARE
  svc_status VARCHAR DEFAULT '';
  url VARCHAR DEFAULT '';
  zlens_user VARCHAR DEFAULT '';
  setup VARIANT DEFAULT NULL;
  ready_containers INTEGER DEFAULT 0;
  other_containers INTEGER DEFAULT 0;
  services RESULTSET;
  containers RESULTSET;
  endpoints RESULTSET;
BEGIN
  BEGIN
    services := (EXECUTE IMMEDIATE 'SHOW SERVICES LIKE ''ZLENS'' IN SCHEMA core');
    LET sc CURSOR FOR services;
    FOR svc IN sc DO
      svc_status := UPPER(svc."status");
    END FOR;
  EXCEPTION WHEN OTHER THEN
    NULL;
  END;
  IF (svc_status = 'RUNNING') THEN
    BEGIN
      containers := (EXECUTE IMMEDIATE 'SHOW SERVICE CONTAINERS IN SERVICE core.zlens');
      LET cc CURSOR FOR containers;
      FOR ctr IN cc DO
        IF (UPPER(ctr."status") = 'READY') THEN
          ready_containers := ready_containers + 1;
        ELSE
          other_containers := other_containers + 1;
        END IF;
      END FOR;
    EXCEPTION WHEN OTHER THEN
      NULL;
    END;
    svc_status := IFF(ready_containers > 0 AND other_containers = 0, 'READY', 'PENDING');
  END IF;
  BEGIN
    endpoints := (EXECUTE IMMEDIATE 'SHOW ENDPOINTS IN SERVICE core.zlens');
    LET c CURSOR FOR endpoints;
    FOR endpoint IN c DO
      IF (endpoint."ingress_url" LIKE '%.snowflakecomputing.app%' OR endpoint."ingress_url" LIKE '%.snowflake.app%') THEN
        url := 'https://' || endpoint."ingress_url";
      END IF;
    END FOR;
  EXCEPTION WHEN OTHER THEN
    NULL;
  END;
  BEGIN
    SELECT COALESCE(SYS_CONTEXT('SNOWFLAKE$APPLICATION', 'GET_CONFIGURATION_VALUE', 'ZLENS_USER'), '') INTO :zlens_user;
  EXCEPTION WHEN OTHER THEN
    NULL;
  END;
  BEGIN
    SELECT OBJECT_CONSTRUCT('stage', stage, 'line', line, 'percent', percent, 'updated_at', updated_at, 'ask_readiness', ask_readiness)
      INTO :setup
      FROM core.setup_status
      ORDER BY updated_at DESC
      LIMIT 1;
  EXCEPTION WHEN OTHER THEN
    NULL;
  END;
  RETURN OBJECT_CONSTRUCT('status', :svc_status, 'url', :url, 'zlens_user', :zlens_user, 'setup', :setup);
END;
$$;
GRANT USAGE ON PROCEDURE app_public.launcher_status() TO APPLICATION ROLE app_user;

-- Starts ZLens when it has stopped and returns at once (the launcher then reads the state every few
-- seconds). Anything else (starting, stopping, ready) is left alone. The same start as app_url().
CREATE OR REPLACE PROCEDURE app_public.launcher_start()
RETURNS VARCHAR
LANGUAGE SQL
AS
$$
DECLARE
  svc_status VARCHAR DEFAULT '';
  pool VARCHAR;
  services RESULTSET;
BEGIN
  pool := CURRENT_DATABASE() || '_POOL';
  services := (EXECUTE IMMEDIATE 'SHOW SERVICES LIKE ''ZLENS'' IN SCHEMA core');
  LET sc CURSOR FOR services;
  FOR svc IN sc DO
    svc_status := UPPER(svc."status");
  END FOR;
  IF (svc_status = 'SUSPENDED') THEN
    BEGIN
      ALTER COMPUTE POOL IDENTIFIER(:pool) RESUME;
    EXCEPTION WHEN OTHER THEN NULL;  -- already running, or it resumes with the service
    END;
    BEGIN
      ALTER SERVICE core.zlens RESUME;
    EXCEPTION WHEN OTHER THEN NULL;  -- already starting
    END;
    RETURN 'starting';
  END IF;
  RETURN LOWER(:svc_status);
END;
$$;
GRANT USAGE ON PROCEDURE app_public.launcher_start() TO APPLICATION ROLE app_user;

-- The databases ZLens can read, by name only (at most 5), so the launcher can say a database is still to
-- be granted (V17 p8 tester: one press of Run ran 1 of the 8 grant lines, and the page said "ZLens is
-- ready" with no data granted). The same test ZLens itself uses: an ordinary database, not the app's own
-- or Snowflake's, in which the app sees a table or view outside INFORMATION_SCHEMA. It reads names, never
-- rows, and returns NULL when it cannot tell, so the page then says nothing about data.
CREATE OR REPLACE PROCEDURE app_public.launcher_data()
RETURNS VARIANT
LANGUAGE SQL
AS
$$
DECLARE
  names ARRAY DEFAULT ARRAY_CONSTRUCT();
  looked INTEGER DEFAULT 0;
  db_name VARCHAR;
  readable BOOLEAN;
  rs_dbs RESULTSET;
BEGIN
  BEGIN
    rs_dbs := (EXECUTE IMMEDIATE 'SHOW TERSE DATABASES');
  EXCEPTION WHEN OTHER THEN
    RETURN NULL;
  END;
  LET dc CURSOR FOR rs_dbs;
  FOR db IN dc DO
    db_name := db."name";
    IF (ARRAY_SIZE(:names) < 5 AND :looked < 20
        AND COALESCE(UPPER(db."kind"), '') NOT LIKE 'APPLICATION%'
        AND UPPER(:db_name) <> UPPER(CURRENT_DATABASE())
        AND UPPER(:db_name) NOT IN ('SNOWFLAKE', 'SNOWFLAKE_SAMPLE_DATA', 'SNOWFLAKE_LEARNING_DB')) THEN
      looked := looked + 1;
      readable := FALSE;
      BEGIN
        LET rs_objs RESULTSET := (EXECUTE IMMEDIATE 'SHOW TERSE OBJECTS IN DATABASE "' || REPLACE(:db_name, '"', '""') || '" LIMIT 200');
        LET oc CURSOR FOR rs_objs;
        FOR obj IN oc DO
          IF (UPPER(obj."schema_name") <> 'INFORMATION_SCHEMA') THEN
            readable := TRUE;
          END IF;
        END FOR;
      EXCEPTION WHEN OTHER THEN
        readable := FALSE;  -- not readable by the app: not data granted to it
      END;
      IF (readable) THEN
        names := ARRAY_APPEND(:names, :db_name);
      END IF;
    END IF;
  END FOR;
  RETURN names;
END;
$$;
GRANT USAGE ON PROCEDURE app_public.launcher_data() TO APPLICATION ROLE app_user;

-- The page itself, on the app's own warehouse (created by core.ensure_zlens above). Snowsight may still
-- ask a viewer to select a warehouse before a page on a warehouse opens (Snowflake: "Consumers may be
-- prompted to select a warehouse"); the README and the page say to pick this one, <app>_WH.
EXECUTE IMMEDIATE $$
DECLARE
  stmt VARCHAR;
BEGIN
  stmt := 'CREATE OR REPLACE STREAMLIT app_public.launcher FROM ''/launcher'' MAIN_FILE = ''launcher.py'' TITLE = ''ZLens'' QUERY_WAREHOUSE = ' || CURRENT_DATABASE() || '_WH';
  EXECUTE IMMEDIATE :stmt;
  RETURN 'ok';
END;
$$;
GRANT USAGE ON STREAMLIT app_public.launcher TO APPLICATION ROLE app_user;
GRANT USAGE ON STREAMLIT app_public.launcher TO APPLICATION ROLE app_admin;
