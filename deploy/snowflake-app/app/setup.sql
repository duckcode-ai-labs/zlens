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
ALTER TABLE core.certified_answers SET COMMENT = 'Certified answers for agents, one row per certified saved query, written by the ZLens container. Definitions only, never data values. sql_text: the certified SQL with each input place as a ? bind marker: TO_NUMBER(?) for a year, TO_DATE(?, ''YYYY-MM-DD'') for a date, and a bare ? after LIMIT for a row count. binds: the input name for each ?, in order (an input used twice is named twice; at most 8). Bind every value as text (VARCHAR): whole numbers as digits, dates as YYYY-MM-DD. Values are never written into sql_text. inputs: each input in declared order, with name, kind (year, date or row_count), type, min, max, required, default and description. offered FALSE: a certified answer the tools must not run, with not_offered_reason and no sql_text.';

-- What the agent tools read. The run tool runs with the asker's own rights (restricted caller's rights), and such code
-- cannot read the app's core schema, so it reads this view, granted to app_user. Everyone with the app role can
-- therefore see the list of certified answers, their questions and their certified SQL, as ZLens's Saved queries page
-- shows them; never their data.
CREATE OR REPLACE VIEW app_public.certified_answers AS
  SELECT name, question, description, sql_text, binds, inputs, version, approver, certified_at, tables_read, offered,
    not_offered_reason, written_at
  FROM core.certified_answers;
GRANT SELECT ON VIEW app_public.certified_answers TO APPLICATION ROLE app_user;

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
