#!/usr/bin/env node

/**
 * Run ZLens Agent tests in two deterministic lanes.
 *
 * `catalog.test.ts` and `project-state.test.ts` intentionally build large
 * local indexes. They remain unchanged and run in every package test. To avoid
 * CPU/file-system contention under Turbo, they run separately from the
 * deterministic serial ordinary suite.
 *
 * This runner executes the ordinary suite deterministically and serially, then
 * executes the two heavy files serially in a separate Vitest process. The
 * aggregate JSON receipts
 * prove the complete, non-skipped suite still ran exactly once.
 *
 * `--lane=ordinary` or `--lane=heavy` (or ZLENS_AGENT_TEST_LANE) runs one lane
 * and audits that lane against its own pinned counts. CI uses this: the
 * ordinary lane runs inside `pnpm test` with every other package, and the
 * heavy lane runs in its own step once nothing else is running, because its
 * wall-clock retrieval bound (catalog.test.ts, PERF-001/PERF-002) measured
 * about three times slower while the CLI suite shared the runner. With no
 * lane named, both lanes run, as before.
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const vitestCli = require.resolve('vitest/vitest.mjs');

const HEAVY_TEST_FILES = [
  'src/metadata/catalog.test.ts',
  'src/project-state.test.ts',
];
// The Ask pipeline is the release-critical Ask surface. Keep an explicit
// discovery assertion so a future glob or lane refactor cannot omit its
// regression suites while still producing a superficially complete count.
const REQUIRED_TEST_FILES = [
  'src/ask-pipeline/ask-pipeline.test.ts',
  'src/ask-pipeline/prepare/prepare.test.ts',
  'src/ask-pipeline/vocabulary-from-pack.test.ts',
  'src/ask-pipeline/policies.test.ts',
  'src/relationship-validation.test.ts',
];
// Keep this audited set explicit: new Ask analytical-frame and observability
// regressions must participate in the same serial package gate rather than
// being silently omitted from the receipt audit.
// 170 since the App Dataset registry, period-comparison, and native semantic
// catalog suites joined the package on top of main (+3 files, +20 tests);
// 171 with the App driver-analysis suite (RFC 0008 step 7, +1 file, +7 tests);
// 172 with the story-drafting suite (RFC 0008 step 8, +1 file, +4 tests);
// 173 with the governed-HTML drafting suite (RFC 0008 step 9, +1 file, +4 tests);
// 174 with Claude on Bedrock and Vertex (RFC 0010 HH-5, +1 file, +8 tests);
// 175 with the tool gate (RFC 0010 HH-7, +1 file, +2 tests);
// 176 with knowledge sources (RFC 0010 HH-15, +1 file, +14 tests);
// 177 with stores that answer with Promises (RFC 0010 HH-6, +1 file, +3 tests);
// 178 with context-pack retention (bounded metadata cache, +1 file, +3 tests);
// 180 with the Bedrock Converse provider (+1 file, +29 tests);
// 181 with certified-block matching by meaning (+1 file, +14 tests).
// 182 with the block grain read from GROUP BY (+1 file, +4 tests);
// 183 with the time grain a block proves by date_trunc (+1 file, +5 tests);
// 184 with the refusal sentence of a certified block not used (+1 file, +8 tests);
// 185 with the renamed-dimension filter apply check (+1 file, +1 test);
// 187 with the lexical reading of a governed metric and its dimensions (+2 files, +19 tests).
// 188 with the identity-key warning of a labels-only block (+1 file, +6 tests).
// 189 with a question that names a certified block (named-block.test.ts, +1 file, +13 tests).
// 190 with the certified-join check of a semantic compile (semantic-join-trust.test.ts, +1 file, +8 tests).
// 191 with a certified block answering its own question before any model reads it (certified-question.test.ts, +1 file, +14 tests).
// 193 with one answer to "is this the same table?" (physical-binding.test.ts, +1 file, +6 tests; simplification plan Z1).
// 194 with Claude through Snowflake Cortex (claude-cortex.test.ts, +1 file, +10 tests).
// 195 with meaning search through Snowflake Cortex (embeddings/cortex.test.ts, +1 file, +8 tests).
// 196 with the App Builder planner reply read whatever its shape (app-builder-planner-json.test.ts, +1 file, +5 tests).
// 197 with an Ask draft's description cut at a word, never mid-word (dql-artifacts.test.ts, +1 file, +1 test).
// 198 with a slow reading keeping time for the SQL (ask-pipeline/slow-reading.test.ts, +1 file, +4 tests).
// 199 with the V14 Ask answer fixes (ask-pipeline/v14-answers.test.ts, +1 file, +19 tests).
// 200 with a source's own words against a Describe with AI question (app-builder-source-match.test.ts, +1 file, +5 tests).
// 201 with the V2 Ask answer fixes (ask-pipeline/v2-answers.test.ts, +1 file, +8 tests).
// 202 with the Ask readiness check (providers/cortex-ask-readiness.test.ts, +1 file, +7 tests).
// 203 with R3, one number formatter (number-format-parity.test.ts, +1 file, +4 tests).
// 204 with Describe with AI picking the queries drafted from a named Power BI report (app-builder-imported-report.test.ts, +1 file, +8 tests).
// 210 with the series programs: forecast, "is this unusual" and "since when" (research/investigation/series/, +6 files, +65 tests).
// 211 with an investigation as a labeled answer, advanced analytics Phase 1 (research/investigation/breakdown-answer.test.ts, +1 file, +8 tests).
// 212 with which analysis a question asks for, advanced analytics Phase 1 (ask-pipeline/why-question.test.ts, +1 file, +5 tests).
// 213 with the Research gaps the why-and-forecast benchmark and Phase 0 found (research/investigation/advanced-research.test.ts, +1 file, +11 tests).
// 219 with the pattern scan, reachable from nothing yet: which segments have a clearly different rate of an outcome, as a
// pattern, never a cause (research/investigation/patterns/, +6 files, +50 tests).
// 222 with forecast, "is this unusual" and "since when" in Ask for advanced analytics wave 2 (forecast-in-ask:
// ask-pipeline/series-question.test.ts, research/investigation/series-answer.test.ts and forecast-ledger.test.ts, +3 files).
// 223 with forecast tiles and the "unusual" marker in Apps, advanced analytics wave 2 (datasets/forecast-tiles.test.ts, +1 file, +9 tests).
// 224 with the engine-honesty rules settled on 3 Dec 2026 (research/investigation/series/honesty.test.ts, +1 file).
// 226 with patterns in Ask, wave 3 (ask-pipeline/pattern-question.test.ts, research/investigation/pattern-answer.test.ts, +2 files).
// 227 with the notebook's breakdown and forecast cells, advanced analytics wave 3 (notebook-cells/analysis-cells.test.ts, +1 file, +9 tests).
// 231 with the forecast and "unusual" fixes from the internal Snowflake test (research/investigation/series/flights-cancellations.test.ts, +1 file).
// 232 with a semantic answer by period in date order (ask-pipeline/prepare/semantic-time-order.test.ts, +1 file, B18).
// 233 with a certified query fixed to the question's period (ask-pipeline/prepare/certified-fixed-period.test.ts, +1 file, B26).
// 234 with since when over a daily history longer than one read (research/investigation/series-answer-long-history.test.ts, +1 file, B35).
// 235 with a since-when answer that names a late step once (research/investigation/since-when-one-step.test.ts, +1 file, B39).
// 236 with a certified answer that runs with the values its question states (ask-pipeline/stated-values.test.ts, +1 file).
// 237 with a certified query whose period is set by its inputs (ask-pipeline/prepare/certified-period-inputs.test.ts, +1 file).
// 238 with a reading over table columns tried as the certified saved query it is (ask-pipeline/certified-reading.test.ts, +1 file).
// 239 with a certified semantic query whose period and row count are its inputs (ask-pipeline/prepare/certified-semantic-inputs.test.ts, +1 file, C3 C4).
// 240 with a certified answer that returned nothing never labelled Certified (ask-pipeline/certified-empty-answer.test.ts, +1 file, I11).
const EXPECTED_TEST_FILES = 240;
// Keep the aggregate receipt exact. The Ask pipeline suites (intent contract,
// vocabulary, governed defaults and host proofs, prepare tiers), the engine,
// observability, retrieval, semantic-proof, research-ledger, conversation and
// provider-transport regressions total 1,891 non-skipped tests; a future
// accidental skip must not be hidden by a broad package pass.
// 2318 with the Bedrock Guardrail option (RFC 0010 HH-5 follow-up, +1 test);
// 2319 with model usage for a host (RFC 0010 HH-6 follow-up, +1 test);
// 2320 with an empty multi-select read as no filter in page stories (+1 test);
// 2321 with the conversation an answer was given in (links to one answer, +1 test);
// 2335 with knowledge sources: cited documents, never a figure source (RFC 0010 HH-15, +14 tests);
// 2337 on main;
// 2340 with stores that answer with Promises: async conversation helpers and host run records (RFC 0010 HH-6, +3 tests);
// 2343 with retired blocks answered from their replacement (replacedBy, +3 tests).
// 2344 with figures read however they are written (knowledge/figures.ts, +1 test);
// 2347 with context-pack retention (bounded metadata cache, +3 tests);
// 2353 with warehouse failures said plainly and cited answers keeping their reading (+3 Ask pipeline, +3 knowledge);
// 2354 with answer-tier counts of a person's own conversations (+1 test).
// 2360 with the local-model rule (Ollama contacts its one base URL, +3 tests) and drafts outside the privacy
// boundary naming grouped members by position (+2 story, +1 page).
// 2363 (179 files) with a follow-up's earlier values named by position outside the privacy boundary
// (prior-values.test.ts, +3 tests);
// 2393 (180 files) with the Bedrock Converse provider (bedrock-converse.test.ts, +30 tests).
// 2416 (183 files) with the time-grain proof (certified-time-grain.test.ts, +5 tests);
// 2424 (184 files) with the refusal sentence (certified-refusal-sentence.test.ts, +8 tests).
// 2425 with the own-table filter column check (65797183, +1 test).
// 2426 (185 files) with the renamed-dimension filter apply check (certified-renamed-filter.test.ts, +1 test).
// 2445 (187 files) with the lexical reading (lexical-reading.test.ts, lexical-reading-guards.test.ts, +19 tests).
// 2451 (188 files) with the identity-key warning (certified-identity-warning.test.ts, +6 tests).
// 2454 (188 files) with GROUP BY ALL, by-position and aliased-label cases in that file (+3 tests).
// 2456 with capability questions that name ZLens as well as DQL (analytical-request-policy.test.ts, +2 tests).
// 2462 with run ownership across runtimes (agent-run-store.test.ts, +3) and the schema lane's
// no-tables failure and semantic-runtime fallback (ask-pipeline.test.ts, +3).
// 2464 with story filter-scope cases (dashboard-story.test.ts, +2 tests).
// 2467 with review-required answer drafts (drafts.test.ts, +3 tests).
// 2480 (189 files) with a question that names a certified block, its fixed period and its LIMIT parameter,
// and a follow-up held to that block (named-block.test.ts, +13 tests).
// 2487 with stories that never treat a rank, an id or a year as a measure (dashboard-story.test.ts, +6)
// and a conversation bound to its App page (session-store.test.ts, +1).
// 2494 with top-N lists that have no rank column led by their first row, never summed, and whole
// breakdowns still summed (dashboard-story.test.ts, +7).
// 2496 with drafted SQL that names what it groups by: GROUP BY read by column (sql-checks.test.ts, +1)
// and answers that never read raw UUIDs out (ask-pipeline.test.ts, +1).
// 2503 with drafted-SQL checks that stop blocking correct statements: composite-key joins, a recursive
// CTE, a pasted definitions document (sql-checks.test.ts, +3) and names a statement defines itself,
// JOIN … USING and CAST AS REAL on SQLite (sql-context-validation.test.ts, +4) (port of efc62b64).
// 2504 with "generate a report of …" kept an analytical question (intent-controller.test.ts, +1) (port of 7bad6cde).
// 2510 with drafting from the question where nothing is governed (ask-pipeline.test.ts, +5) (port of 093cb548)
// and a ref the reading puts where a value goes kept out of the stated values (sql-checks.test.ts, +1) (port of bb54520b).
// 2514 with a DuckDB table named without its default database, one matcher for the drafted- and the
// frozen-SQL check (sql-context-validation.test.ts, +4) (port of ebd04d34 and 627009a1).
// 2521 with relationship verdicts that count the keyed rows a join loses and judge cardinality over the keys
// a join reaches (relationship-validation.test.ts, +6) (port of 71d5c333) and check_compatibility naming the
// one-to-many step (agentic/toolset.test.ts, +1) (port of 2bd5ecdf).
// 2528 with page stories whose clearest signals do not depend on row order (dashboard-story.test.ts, +7)
// (port of c0e24814).
// 2533 with the second look at an AI-drafted result (ask-pipeline.test.ts, +5) (port of 1f08af7e / 59683be5).
// 2534 with Build grounded on the warehouse catalog in a project without dbt (build-from-prompt.test.ts, +1).
// 2537 with the certified-only AI shortlist and trust-ordered App sources (app-source-catalog.test.ts, +3).
// 2539 with planner notes in plain words and built-in pick reasons (app-builder-orchestrator.test.ts, +2).
// 2541 with Ask and MCP App builds handed to App Studio drafts (design D9, app-source-catalog.test.ts, +2).
// 2542 with one notebook's Notebook AI conversations listed for its History (session-store.test.ts, +1).
// 2544 with the keyword planner building tiles from a just-checked table (B13, app-builder-orchestrator.test.ts, +2).
// 2546 with saved query result fields kept per revision and in the saved query trust tier (design D1, registry.test.ts, +2).
// 2548 with the keyword planner building field tiles from a saved query's result, and showing it as it is
// when its fields cannot answer (design D1, app-builder-orchestrator.test.ts, +2).
// 2549 with a block found by its Context panel question aliases and business terms (catalog.test.ts, +1).
// 2550 with keyword planner request parts kept as notes, never publish blockers (design D4, app-builder-orchestrator.test.ts, +1).
// 2552 with stories that describe tiles narrowed by different filters each with their own scope, and read
// date ranges as dates (dashboard-story.test.ts, +2).
// 2554 with an Ask review draft named after its own id and given the one Domain its tables belong to (drafts.test.ts, +2).
// 2555 with the runtime's App source record decorator (fields from related tables, design D2,
// app-source-catalog.test.ts, +1).
// 2556 with checked data the App shortlist keeps, certified first (design Q1, app-source-catalog.test.ts, +1).
// 2557 with the App shortlist putting certified data first and never dropping data nobody certified
// (one trust model T3, app-source-catalog.test.ts, +1).
// 2559 with editing a published App: its saved-query references found by id, name or path
// (app-source-catalog.test.ts, +1) and picks named like the Add data list (app-builder-orchestrator.test.ts, +1) (F07, F09).
// 2563 with local embeddings only when the project chooses them (Codex 23 Oct 2026,
// project-embeddings.test.ts, +4).
// 2574 with a qualified semantic metric the question names kept out of a certified block that does not
// return it (block-fit.test.ts, +4) and the closest semantic metric by name or label (compose.test.ts, +7)
// (MCP routing 23 Oct 2026).
// 2584 with From Metrics only through certified joins (semantic-join-trust.test.ts, +8; prepare.test.ts, +2).
// 2590 with a semantic compile refused when it leaves out a breakdown, member or date range the question
// asks for (compose.test.ts, +6).
// 2591 with the active snapshot named for the content it holds when two refreshes land at once
// (catalog.test.ts, +1; ZLens Enterprise gate round 4).
// 2605 with a certified block answering the question it was certified for, before any model reads it
// (certified-question.test.ts, +14).
// 2607 with one metadata refresh at a time per project and the active pointer naming what its file holds
// (catalog.test.ts, +2; ZLens Enterprise kept-up sandbox run 40724556538, W2 B6).
// 2616 with "total X by Y" read by the semantic layer's own words, a self-named filter dropped and an empty
// aggregate never called a member (lexical-reading.test.ts +5, ask-pipeline.test.ts +4; Enterprise walkthrough D4).
// 2668 with a table's model meaning reaching each database that lists it
// (vocabulary-from-pack.test.ts, +1; zlens#262).
// 2674 with one answer to "is this the same table?" (physical-binding.test.ts, +6; simplification plan Z1).
// 2675 with SQL Server brackets read as quotes (physical-binding.test.ts, +1; simplification plan Z1, part 2).
// 2709 with marketing-email and health-score questions answered and one person's data still refused
// (analytical-request-policy.test.ts, +34; GitLab blind questions q29, q31, q40).
// 2737 with emails and e-mail refused as contact data and counts of emails sent, opened or clicked
// still answered (analytical-request-policy.test.ts, +28).
// 2819 with a refresh whose files changed after it read them leaving the active snapshot in place
// (catalog.test.ts, +1; release PR #280 e2e, App journeys after a certify).
// 2820 with a dbt-duckdb external source found as its dbt_sources table and an unreadable location
// left out (warehouse-search-objects.test.ts, +1; open-formats plan L3b, zlens#290).
// 2830 with Claude through Snowflake Cortex: its address, Snowflake sign-in tokens and key-pair JWT
// (claude-cortex.test.ts, +10; Snowflake Native App plan step 1d).
// 2836 with Cortex through SQL when Snowflake refuses the REST API, and Cortex failures in plain words
// (claude-cortex.test.ts, +6; Snowflake app end-to-end fixes D3, D5).
// 2845 with meaning search through Snowflake Cortex (cortex.test.ts +8; project-embeddings.test.ts +1:
// the app's ZLENS_EMBEDDINGS=cortex is never put back to word-based; search design S1-S5).
// 2848 with a whole new question in a chat read on its own (topic-shift.test.ts, +2) and a name of several
// words applied by any of its words (sql-checks.test.ts, +1; new-user test B1/B2, 2026-11-10).
// 2860 with the App Builder planner reply read whatever its shape and one retry
// (app-builder-planner-json.test.ts +5, app-builder-orchestrator.test.ts +5; new-user test V8, item 4).
// 2864 with a reading the host corrected carried by the answer, and a winning margin that is not a percentage
// (ask-pipeline.test.ts +3), and which kinds a certified answer counts (certified-question.test.ts +1;
// new-user test V9 retest).
// 2865 with an Ask draft's description cut at a word, never mid-word (dql-artifacts.test.ts, +1; new-user test V9).
// 2866 with a saved query's result fields counted as what the App Builder planner can answer
// (app-builder-orchestrator.test.ts +1; new-user test V9).
// 2867 with the App Builder planner never planning a KPI that adds an average up
// (app-builder-orchestrator.test.ts +1; new-user test V10).
// 2868 with a planned tile on a field its source lacks refused before Apply
// (app-builder-orchestrator.test.ts +1; V11).
// 2873 with the App Builder planner applying the split a tile's title or question asks for, answering a split
// by values with the split, listing a dropped part of the request as a gap, keeping trust codes out of its
// reasons, and asking again when its reply is cut off before any tile (app-builder-orchestrator.test.ts +5; V12).
// 2878 with a slow reading keeping time for the SQL and saying when it ran out of time, a clause written as a
// question asked as written (ask-pipeline/slow-reading.test.ts +4), and a stated name matched by either of its
// parts (prepare/sql-checks.test.ts +1; V12).
// 2884 with Describe with AI reading the tile queries Cortex writes in other shapes, keeping near-word roles and
// views, planning one tile for each thing it shows, waiting at most its time and asking again only after a quick
// first reply, and telling the planner the exact JSON (app-builder-orchestrator.test.ts +5), and a cut-off brief
// read after a sentence with braces of its own (app-builder-planner-json.test.ts +1; V12, #336).
// 2895 with one Ask draft per question and draft names cut between words (metadata/drafts.test.ts +6), and a
// slow-reading follow-up that keeps its context, says when it ran out of time, a plain clarification, and the
// answer as one answer sentence, the reading and one source line (ask-pipeline/slow-reading.test.ts +5; V13, #337).
// 2917 with the V14 Ask fixes from the V13 retest: no column that repeats another, the shown select list, a vague
// question asked back, a stated year read as the season, a share as a percent, numbers with separators and labels,
// one button per choice, readings that name only the tables read (ask-pipeline/v14-answers.test.ts +19), and one
// draft per asked question (metadata/drafts.test.ts +3).
// 2929 with Describe with AI never listing a pick as a gap, picking the certified saved query that answers each
// part of a request exactly, reading a question about something the request never names as the request, and
// keeping a planner title only when it is a complete one (app-builder-orchestrator.test.ts +6), a source's own
// words against a question (app-builder-source-match.test.ts +5), and certified data named in the request
// reaching the planner first (app-source-catalog.test.ts +1; V14 Apps).
// 2934 with Describe with AI calling a block a saved query in its reasons (app-builder-orchestrator.test.ts +1; V2).
// 2947 with the V2 Ask fixes from the tester's V14 retest and the listing retake: no key read out as a figure, readings
// that say columns in words and name no other table, "Not in this data" in plain words (ask-pipeline/v2-answers.test.ts
// +8), one draft per name across drafts folders and its owner in the app for Snowflake (metadata/drafts.test.ts +3),
// and the signed-in owner (metadata/identity.test.ts +2).
// 2964 with Ask readiness (fix plan risk 3): its check, ready through Cortex SQL when REST is off, the grant with the
// app's name, region, a named model, other and a time limit, and Check again (providers/cortex-ask-readiness.test.ts
// +7), and Cortex failures named apart, cancel on give-up and model fallback by region (providers/claude-cortex.test.ts +8).
// 2970 with the statement read past the words a drafter writes before it, refused as before when it is not one
// read-only query, and read at once however long the reply (ask-pipeline/prepare/sql-checks.test.ts +6; V18 gate).
// 2971 with "Not in this data" keeping the drafter's reason after what is missing (ask-pipeline/v2-answers.test.ts +1;
// V18 test).
// 2975 with R3: answer prose, narration, follow-up and story figures pinned to their outputs on the one core
// formatter (number-format-parity.test.ts +4).
// 2984 with V18 p8: Describe with AI picks the certified queries drafted from the report a request names, a KPI for a
// one-number query, a bar by its label, and a reason of each pick's own (app-builder-imported-report.test.ts +8), and
// the shortlist puts them first with where they came from (app-source-catalog.test.ts +1).
// 2989 with V18 p9: Describe with AI lays the queries drafted from a named report out as the report's own visuals,
// one tile each, in its order and on one page, a one-number query still a KPI (app-builder-imported-report.test.ts +5).
// 3054 with the series programs for advanced analytics Phase 2, reachable from nothing yet: forecast with its backtest
// and the baseline's reason and sentence, "is this unusual" and "since when did the level shift"
// (research/investigation/series/, +65).
// 3062 with advanced analytics Phase 1 (the app for Snowflake only): an investigation says what it proves, "Exact
// breakdown" only when the parts add up exactly and both periods are complete, "spread out" as a result of its own,
// and no cause in any wording (research/investigation/breakdown-answer.test.ts +8).
// 3067 with "why" inside Ask (the app for Snowflake only): a "why did it change" question is the breakdown, a cause or a
// price-change "what if" is Not in this data with what the data would need (ask-pipeline/why-question.test.ts +5).
// 3075 with a certified breakdown (the app for Snowflake only): Certified only when the number is certified (or exactly
// the certified answer it started from), the parts add up to it exactly in both periods and a person approved the
// recipe, and a signed finding's line in the signer's own words (research/investigation/breakdown-answer.test.ts +8).
// 3086 with the benchmark and Phase 0 gaps, the app for Snowflake only: a drill from the most concentrated member
// across every measured dimension, offsetting movers named, Simpson's paradox flagged, code columns as categories, and
// an incomplete period leading the answer (research/investigation/advanced-research.test.ts +11).
// 3136 with the pattern scan for advanced analytics wave 2, reachable from nothing yet: segments set against everyone
// else with 100-row and 10-event floors, Benjamini-Hochberg over every segment tested, the simplest segment kept,
// Simpson's paradox flagged, look-alike dimensions grouped, fields recorded after the outcome left out, and a simulation
// of the false-finding rate (research/investigation/patterns/, +50).
// 3161 with forecast, "is this unusual" and "since when" in Ask, the forecast ledger and the series reading, the app
// for Snowflake only (series-question +8, series-answer +11, forecast-ledger +5; series/isolation.test.ts 3 -> 4).
// 3170 with forecast tiles and the "unusual" marker in Apps over a governed Dataset, the app for Snowflake only
// (datasets/forecast-tiles.test.ts +9).
// 3185 with the engine-honesty rules settled on 3 Dec 2026: a model wins at the forecast's own horizon, a change too
// recent for the shift test, a wandering level, and a window corrected for its checks (series/honesty.test.ts +14,
// series-answer.test.ts +1).
// 3193 with patterns in Ask, wave 3 (pattern-question +2, pattern-answer +4, patterns/isolation.test.ts 4 -> 5,
// patterns/scan.test.ts +1: no segment large enough to test).
// 3202 with the notebook's breakdown and forecast cells, the app for Snowflake only (notebook-cells/analysis-cells.test.ts, +9).
// 3204 with the "Why did it move?" summary sentence rounded like the panel's figures (datasets/driver-analysis.test.ts +2).
// 3206 with a field defined on two models reported once in a breakdown (research/investigation/driver-stage.test.ts +2).
// 3229 with the forecast and "unusual" fixes from the internal Snowflake test: neither end of a range for a count below
// zero, the observed value stated as measured, "Is this unusual?" on a range checks its last period, a count of rows
// named as one (series/flights-cancellations.test.ts +8, series/unusual.test.ts +1, series-answer.test.ts +3).
// 3232 with no forecast right after a spike when the level wanders (series/flights-cancellations.test.ts +3);
// 3237 with a count of one column named as its table's rows however the date field is spelled (series-answer.test.ts +5).
// 3245 with a semantic answer by period in date order (prepare/semantic-time-order.test.ts +8, B18).
// 3249 with one sentence for a year earlier with no rows (research/investigation/loop.test.ts +4, B17).
// 3250 with a saved query that has no date field named as one in Research's refusal (research/investigation/frame.test.ts +1).
// 3262 with a full season of periods with no row read as no data (up to the end of the history read), and the table a
// governed metric is defined on said when the question names another (series-answer.test.ts +10, series/prepare.test.ts +2).
// 3269 with the history ending where the data does when its freshness is not known, and a refusal that never says the
// data holds none when rows came back (series-answer.test.ts +7).
// 3278 with a series question that names another table holding the governed metric's column read from that table
// (series-answer.test.ts +9, B24).
// 3299 with every series read from after its last long run of periods with no row (a full season; four weeks of days),
// saying so in one sentence, and a period before it said to be before the history read (series-answer.test.ts +5,
// series/flights-cancellations.test.ts +11, series/prepare.test.ts +2, datasets/forecast-tiles.test.ts +3).
// 3300 with B24's named table and the long-gap rule on one answer (series-answer.test.ts +1).
// 3302 with a semantic view's metric over a fact that is one column matched by that column on the named table, and a
// fact that is not one plain column keeping the governed metric (series-answer.test.ts +2, B24).
// 3303 with a daily history longer than one query returns read bounded on both sides (series-answer.test.ts +1, B28).
// 3307 with a certified query fixed to the question's period, and a named one that cannot be prepared (certified-fixed-period.test.ts +4, B26).
// 3310 with a period's bounds saved under names that keep their comparison, no name that carries a comparison its filter lacks,
// and a column's edge underscores trimmed from its name (compose.test.ts +3, B26).
// 3311 with Athena names read case-insensitively on its DuckDB engine too (metadata/sql-context-validation.test.ts +1, AW2).
// 3315 with a reading's filter applied when the statement tests its column, and said in words (sql-checks.test.ts +4, B34).
// 3316 with a true/false filter told apart from a text value for plain Ask's filter check (sql-checks.test.ts +1, B38).
// 3328 with since when over a daily history longer than one read: days, then weeks, and one step across a search's limit (series-answer-long-history.test.ts +12, B35).
// 3337 with a since-when answer that names a late step once (since-when-one-step.test.ts +9, B39).
// 3341 with a reading on the named table's column naming the governed metric it passed over (series-answer.test.ts +4, B41).
// 3366 with a certified answer that runs with the year, date and row count its question states, or is not certified, and a
// prepared statement reused only for a question that states the same values (stated-values.test.ts +25).
// 3393 with a certified query answering another year, range of years or dates and top N through the inputs that set its
// period, only when they hold that period exactly (certified-period-inputs.test.ts +27).
// 3408 with a bare count before the things ranked ("Which 10 customers …") read as a row count the certified run must
// return (stated-values.test.ts +13, certified-period-inputs.test.ts +2).
// 3427 with a reading that names a certified saved query, or reads over the columns exactly what one with period inputs
// computes, tried as that query before AI-written SQL, and the reason when it is not used (certified-reading.test.ts +19).
// 3454 with a certified semantic query read by what it declares: its dynamic date inputs set another period and its
// row-count input another top N, and anything else it does not take is refused (certified-semantic-inputs.test.ts +27, C3 C4).
// 3459 with a certified answer that returned no rows or only empty values said as a gap with no number, a zero still
// served, and a view-prefixed metric shown by its plain name (certified-empty-answer.test.ts +5, I11).
// 3460 with the Cortex route Settings names, the one that last answered (claude-cortex.test.ts +1, A1b).
// 3462 with a pattern outcome marked by a condition on a number (pattern-answer.test.ts +1, D5) and answer prose that reads
// a warehouse's numeric text, a quarter and the why answer's cards as the table does (number-format-parity.test.ts +1, D1 B3).
// 3466 with a notebook forecast of a distinct count read from its one value column (analysis-cells.test.ts +1, G2), the
// date field a forecast read kept in its ledger entry (forecast-ledger.test.ts +1), and a condition's count read only
// from words that say what it counts (pattern-answer.test.ts +2, D5).
// 3467 with a saved query built from Metrics listed as App data, App-only for Ask
// (app-source-catalog.test.ts +1, run 26 F1).
const EXPECTED_TESTS = 3467;
// The heavy lane's share of EXPECTED_TESTS (catalog.test.ts 77 + project-state.test.ts 4), pinned so
// a lane run on its own (CI runs the two lanes as separate steps) is audited as exactly as both together.
// The ordinary lane's share is the difference: 3386.
const EXPECTED_HEAVY_TESTS = 81;

const LANES = ['all', 'ordinary', 'heavy'];
function requestedLane() {
  const flagIndex = process.argv.findIndex((arg) => arg === '--lane' || arg.startsWith('--lane='));
  const fromFlag = flagIndex < 0
    ? undefined
    : process.argv[flagIndex].includes('=')
      ? process.argv[flagIndex].slice('--lane='.length)
      : process.argv[flagIndex + 1];
  const lane = (fromFlag ?? (process.env.ZLENS_AGENT_TEST_LANE ?? process.env.DQL_AGENT_TEST_LANE) ?? 'all').trim() || 'all';
  if (!LANES.includes(lane)) throw new Error(`Unknown test lane "${lane}"; expected one of ${LANES.join(', ')}.`);
  return lane;
}

function discoverTestFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const target = join(directory, entry.name);
    if (entry.isDirectory()) return discoverTestFiles(target);
    return entry.isFile() && entry.name.endsWith('.test.ts') ? [target] : [];
  });
}

function runLane({ name, args, reportPath }) {
  const result = spawnSync(process.execPath, [
    vitestCli,
    'run',
    '--passWithNoTests',
    '--reporter=default',
    '--reporter=json',
    `--outputFile.json=${reportPath}`,
    ...args,
  ], {
    cwd: packageRoot,
    env: process.env,
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${name} test lane failed with exit code ${result.status ?? 'unknown'}.`);
  }
  return JSON.parse(readFileSync(reportPath, 'utf8'));
}

function laneSummary(report) {
  return {
    files: report.testResults.length,
    tests: report.numTotalTests,
    passed: report.numPassedTests,
    failed: report.numFailedTests,
    pending: report.numPendingTests,
    todo: report.numTodoTests,
    paths: report.testResults.map((result) => realpathSync(result.name)),
  };
}

/**
 * Audit the lanes that ran. With both lanes, the receipts must cover every
 * discovered test file exactly once (EXPECTED_TESTS). With one lane, they must
 * cover exactly that lane's files and its pinned share of the tests, so the two
 * CI steps together still prove the whole suite ran once.
 */
function assertLanes({ ordinary, heavy }) {
  const ordinarySummary = ordinary ? laneSummary(ordinary) : undefined;
  const heavySummary = heavy ? laneSummary(heavy) : undefined;
  const summaries = [ordinarySummary, heavySummary].filter(Boolean);
  const paths = summaries.flatMap((summary) => summary.paths);
  const uniquePaths = new Set(paths);
  const heavyPaths = new Set(HEAVY_TEST_FILES.map((file) => realpathSync(join(packageRoot, file))));
  const discoveredPaths = new Set(discoverTestFiles(join(packageRoot, 'src')).map((file) => realpathSync(file)));
  const requiredPaths = REQUIRED_TEST_FILES.map((file) => realpathSync(join(packageRoot, file)));
  const expectedPaths = new Set([...discoveredPaths].filter((path) => heavyPaths.has(path)
    ? Boolean(heavySummary)
    : Boolean(ordinarySummary)));
  const expectedTests = (ordinarySummary ? EXPECTED_TESTS - EXPECTED_HEAVY_TESTS : 0)
    + (heavySummary ? EXPECTED_HEAVY_TESTS : 0);

  const failures = [];
  if (discoveredPaths.size !== EXPECTED_TEST_FILES) {
    failures.push(`discovered ${discoveredPaths.size} test files; expected ${EXPECTED_TEST_FILES}`);
  }
  if (paths.length !== expectedPaths.size || uniquePaths.size !== expectedPaths.size) {
    failures.push(`ran ${paths.length} file receipts / ${uniquePaths.size} unique files; expected ${expectedPaths.size} exactly once`);
  }
  if (paths.some((path) => !expectedPaths.has(path)) || [...expectedPaths].some((path) => !uniquePaths.has(path))) {
    failures.push('Vitest file receipts do not exactly match the discovered test-file set for the lanes that ran');
  }
  if (ordinarySummary && requiredPaths.some((path) => !discoveredPaths.has(path) || !uniquePaths.has(path))) {
    failures.push('required Ask V2 test files were not included exactly once in the package lanes');
  }
  if (ordinarySummary?.paths.some((path) => heavyPaths.has(path))) {
    failures.push('heavy files ran in the ordinary lane');
  }
  if (heavySummary && (heavyPaths.size !== heavySummary.paths.length
    || heavySummary.paths.some((path) => !heavyPaths.has(path)))) {
    failures.push('heavy files were not run exactly once in the isolated lane');
  }

  const totalTests = summaries.reduce((sum, summary) => sum + summary.tests, 0);
  const totalPassed = summaries.reduce((sum, summary) => sum + summary.passed, 0);
  const totalFailed = summaries.reduce((sum, summary) => sum + summary.failed, 0);
  const totalPending = summaries.reduce((sum, summary) => sum + summary.pending, 0);
  const totalTodo = summaries.reduce((sum, summary) => sum + summary.todo, 0);
  if (totalTests !== expectedTests || totalPassed !== expectedTests) {
    failures.push(`ran ${totalPassed}/${totalTests} tests; expected ${expectedTests}/${expectedTests}`);
  }
  if (totalFailed !== 0 || totalPending !== 0 || totalTodo !== 0) {
    failures.push(`found failed=${totalFailed}, skipped=${totalPending}, todo=${totalTodo}; expected all tests to run and pass`);
  }
  if (failures.length > 0) throw new Error(`ZLens Agent test-lane audit failed: ${failures.join('; ')}`);

  const lanes = [
    ordinarySummary ? `${ordinarySummary.files} ordinary bounded` : undefined,
    heavySummary ? `${heavySummary.files} isolated serial` : undefined,
  ].filter(Boolean).join(' + ');
  console.log(
    `\nZLens Agent test-lane audit: ${uniquePaths.size}/${expectedPaths.size} files, `
    + `${totalPassed}/${expectedTests} tests, no skips (${lanes}).`,
  );
}

const lane = requestedLane();
const reportsDirectory = mkdtempSync(join(tmpdir(), 'dql-agent-test-lanes-'));
try {
  const ordinary = lane === 'heavy' ? undefined : runLane({
    name: 'ordinary bounded',
    reportPath: join(reportsDirectory, 'ordinary.json'),
    // Under Turbo's workspace graph, even a percentage-based worker pool can
    // contend with simultaneous package builds/tests enough to breach an
    // unchanged local-index assertion elsewhere in this lane. Run this lane
    // deterministically and serially; the separate heavy lane below remains
    // the only place that changes file grouping or test isolation.
    args: [
      '--maxWorkers=1',
      '--minWorkers=1',
      '--no-file-parallelism',
      ...HEAVY_TEST_FILES.flatMap((file) => [`--exclude=${file}`]),
    ],
  });
  const heavy = lane === 'ordinary' ? undefined : runLane({
    name: 'isolated heavy',
    reportPath: join(reportsDirectory, 'heavy.json'),
    args: [
      '--maxWorkers=1',
      '--minWorkers=1',
      '--no-file-parallelism',
      ...HEAVY_TEST_FILES,
    ],
  });
  assertLanes({ ordinary, heavy });
} finally {
  rmSync(reportsDirectory, { recursive: true, force: true });
}
