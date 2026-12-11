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
-- The stored form, for the tools that bind inputs (set on every install and upgrade, so it always matches this
-- version). The certified SQL keeps every character as certified except each input place, which is a ? bind marker.
ALTER TABLE core.certified_answers SET COMMENT = 'Certified answers for agents, one row per certified saved query, written by the ZLens container. Definitions only, never data values. sql_text: the certified SQL with each input place as a ? bind marker: TO_NUMBER(?) for a year, TO_DATE(?, ''YYYY-MM-DD'') for a date, and a bare ? after LIMIT for a row count. binds: the input name for each ?, in order (an input used twice is named twice; at most 8). The run tool binds a year or a date as text (VARCHAR: digits, or YYYY-MM-DD) and a row count as a number (NUMBER); a row count in more than one place is not offered. Values are never written into sql_text. inputs: each input in declared order, with name, kind (year, date or row_count), type, min, max, required, default and description. offered FALSE: a certified answer the tools must not run, with not_offered_reason and no sql_text.';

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
-- question, description, inputs, version and approver of each, never its SQL. Answers not offered are left out.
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
-- whole number, a date is YYYY-MM-DD), with its default when it is left out; anything else is refused. Values are bound
-- with EXECUTE IMMEDIATE ... USING and never written into the SQL. USING takes a fixed list of variables, so there is
-- one branch per shape: k bind markers (0 to 8), with the row count, if there is one, at place r (key k * 10 + r).
-- Dates and years are bound as text (s1 to s8; the stored SQL casts them with TO_DATE(?, 'YYYY-MM-DD') and
-- TO_NUMBER(?)), a row count as a number (row_limit, after LIMIT). A row count in two places is refused (ZLens lists
-- such an answer as not offered).
--
-- Caps: the SQL is wrapped to return at most 51 rows, and at most 50 come back, with rows_cut. Rows are also cut so the
-- whole result stays under about 24 KB, well under the 32 KB an agent reads of a tool's result, and cut_note says so.
-- The Certified line names the certified question, its version, the inputs used, who approved it and the day.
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

  -- The value for each bind marker, in order: text in s1 to s8, and the row count also as a number.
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
      END IF;
      vals := ARRAY_APPEND(vals, txt::VARIANT);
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

  line := 'Certified: ' || COALESCE(GET(ans, 'question')::VARCHAR, answer_name) || ' (v' || COALESCE(GET(ans, 'version')::VARCHAR, '?') || ')'
    || for_inputs || '. Approved by ' || COALESCE(GET(ans, 'approver')::VARCHAR, '?') || ', '
    || COALESCE(GET(ans, 'certified_on')::VARCHAR, '?') || '.';
  budget := 24000 - OCTET_LENGTH(TO_JSON(OBJECT_CONSTRUCT('answer', answer_name, 'question', GET(ans, 'question'),
    'inputs', checked, 'line', line)));

  -- The certified SQL as stored, wrapped: a line end on each side, so a last line that is a comment ends there.
  wrapped := 'SELECT OBJECT_CONSTRUCT_KEEP_NULL(*) AS answer_row FROM (' || CHR(10) || GET(ans, 'sql_text')::VARCHAR || CHR(10) || ') LIMIT 51';
  BEGIN
    CASE (k * 10 + r)
      WHEN 0 THEN rs := (EXECUTE IMMEDIATE :wrapped);
      WHEN 10 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1));
      WHEN 11 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (row_limit));
      WHEN 20 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1, s2));
      WHEN 21 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (row_limit, s2));
      WHEN 22 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1, row_limit));
      WHEN 30 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1, s2, s3));
      WHEN 31 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (row_limit, s2, s3));
      WHEN 32 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1, row_limit, s3));
      WHEN 33 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1, s2, row_limit));
      WHEN 40 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1, s2, s3, s4));
      WHEN 41 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (row_limit, s2, s3, s4));
      WHEN 42 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1, row_limit, s3, s4));
      WHEN 43 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1, s2, row_limit, s4));
      WHEN 44 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1, s2, s3, row_limit));
      WHEN 50 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1, s2, s3, s4, s5));
      WHEN 51 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (row_limit, s2, s3, s4, s5));
      WHEN 52 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1, row_limit, s3, s4, s5));
      WHEN 53 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1, s2, row_limit, s4, s5));
      WHEN 54 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1, s2, s3, row_limit, s5));
      WHEN 55 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1, s2, s3, s4, row_limit));
      WHEN 60 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1, s2, s3, s4, s5, s6));
      WHEN 61 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (row_limit, s2, s3, s4, s5, s6));
      WHEN 62 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1, row_limit, s3, s4, s5, s6));
      WHEN 63 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1, s2, row_limit, s4, s5, s6));
      WHEN 64 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1, s2, s3, row_limit, s5, s6));
      WHEN 65 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1, s2, s3, s4, row_limit, s6));
      WHEN 66 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1, s2, s3, s4, s5, row_limit));
      WHEN 70 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1, s2, s3, s4, s5, s6, s7));
      WHEN 71 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (row_limit, s2, s3, s4, s5, s6, s7));
      WHEN 72 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1, row_limit, s3, s4, s5, s6, s7));
      WHEN 73 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1, s2, row_limit, s4, s5, s6, s7));
      WHEN 74 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1, s2, s3, row_limit, s5, s6, s7));
      WHEN 75 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1, s2, s3, s4, row_limit, s6, s7));
      WHEN 76 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1, s2, s3, s4, s5, row_limit, s7));
      WHEN 77 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1, s2, s3, s4, s5, s6, row_limit));
      WHEN 80 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1, s2, s3, s4, s5, s6, s7, s8));
      WHEN 81 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (row_limit, s2, s3, s4, s5, s6, s7, s8));
      WHEN 82 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1, row_limit, s3, s4, s5, s6, s7, s8));
      WHEN 83 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1, s2, row_limit, s4, s5, s6, s7, s8));
      WHEN 84 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1, s2, s3, row_limit, s5, s6, s7, s8));
      WHEN 85 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1, s2, s3, s4, row_limit, s6, s7, s8));
      WHEN 86 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1, s2, s3, s4, s5, row_limit, s7, s8));
      WHEN 87 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1, s2, s3, s4, s5, s6, row_limit, s8));
      WHEN 88 THEN rs := (EXECUTE IMMEDIATE :wrapped USING (s1, s2, s3, s4, s5, s6, s7, row_limit));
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
    description: "Finds certified answers: numbers that a named person in the company reviewed and approved. Call this first for any question that asks for a number, with the question as the user asked it. It returns up to 20 candidates with their question, inputs, version and approver, or says there is none. If one fits, call run_certified_answer with its name. If none fits, answer as usual and do not call the result certified."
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
    description: "Runs one certified answer by its name from find_certified_answers, with values for its inputs, as the person asking. It returns the rows and a Certified line. Give the user the number and the Certified line word for word. If its status is not certified, give no number from it and do not call any answer certified."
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
    RETURN 'The agent tools now run on ' || wh || '. Grant it to the roles that ask, and to the app as a caller grant: GRANT CALLER USAGE ON WAREHOUSE ' || wh || ' TO APPLICATION ' || CURRENT_DATABASE() || ';';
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
