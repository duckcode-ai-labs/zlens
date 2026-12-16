import { connectionSqlFlavor } from '../sql-flavor.js';
import { warehouseStatsOf } from '../warehouse-stats.js';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { buildExecutionPlan } from '@zlens/notebook';
import { prepareBlockInvocation } from '../block-invocation.js';
import { writeFileSync } from 'node:fs';
import type { ConnectionConfig, QueryExecutor } from '@zlens/connectors';
import { getDialect, sqlFlavorForModel, meaningFilesHaveWords, NodeKind, Parser, readMeaningFiles, withNullsLastWhenDescending, type BlockDeclNode, type DQLManifest, type SemanticLayer } from '@zlens/core';
import {
  type ProjectionScope,
  type PreparedRefusal,
  askScopeFromWorkspace,
  buildVocabularyIndex,
  classifyWarehouseError,
  hostedWarehouseError,
  assessAnalyticalRelationship,
  assessSemanticJoinTrust,
  parseMemberOption,
  projectVocabularySource,
  rankedRefsFromPack,
  resolveDomainContextEnvelope,
  runAskPipeline,
  type DomainContextEnvelope,
  type LocalContextPack,
  type ContextLedgerV1,
  type JoinAuthorityV1,
  type UnprovenJoin,
  catalogKeyTypes,
  validateRelationshipOnWarehouse,
  type AgentProvider,
  type AgentRouteExecutor,
  type AgentRouteExecutorResult,
  type AgentRunArtifact,
  type AgentRunNextAction,
  type AgentRunRequest,
  type AnalyticalIntentV1,
  type PipelineOutcome,
  type PreparedCandidate,
  type PrepareDeps,
  type RelationalJoinStep,
  type ProviderRunOptions,
  type SemanticCompileOutput,
  type SemanticCompileRequest,
  type VocabularyIndex,
  type AskStoryStepV1,
  type PipelineReceipt,
  type VocabularySource,
  type PreparedBlock,
  type VocabularyEntry,
  type PhysicalRelationBindingV1,
  parsePhysicalIdentifier,
  physicalRelationBinding,
  physicalRelationIdentity,
  physicalRelationTailIdentity,
  renderPhysicalIdentifier,
  renderPhysicalRelation,
  mergeDiscoveredRelations,
  aggregatesRows,
  appliedConditions,
  joinKeyPairs,
  joinKeyGroups,
  type JoinKeyGroup,
  unusedJoins,
  aggregatesColumnOf,
  missingRequiredFilters,
  missingStatedValues,
  namePartsMatchedByOr,
  withoutDrafterCap,
  requiredFilterFromText,
  statedValues,
  blocksNamedByQuestion,
  withRowGuard,
  draftedStatement,
  asksCalendarYear,
  groupedColumns,
  calendarYearFilters,
  seasonColumnOf,
  withSeasonForCalendarYear,
  physicalRelationText,
  type PhysicalIdentifierPartV1,
  renderCard,
  clipText,
  grainText,
  validateSqlAgainstLocalContext,
  sqlForRelationScan,
  inspectedRelationMatches,
  type AgentMessage,
  type RuntimeSchemaTable,
  priorWithoutValues,
  sqlStringValues,
  sameTable,
  tableKey,
  tableName,
} from '@zlens/agent';
import { parseTablePicks, tableIndexLines, tableIndexMessages, TABLE_INDEX_PICKS } from './table-index.js';
import { modelAnswerGroups, routeQuestionToAreas, type ModelRoute } from './model-routing.js';
import { buildProjectVocabulary, buildVocabularySource, draftedMeaningRelations, embeddedManifestRelations, namedBlockNotServed, normalizeRelationName, warehouseFirstCatalog, type VocabularySourceInput } from './vocabulary-source.js';
import { askedThingLine, groupingKeyLabels, keyLabelLine, keyLabels, unlistedAskedThings, unlistedThingFailure, unnamedGroupingKeys, unnamedKeyFailure, type EntityKey, type KeyLabel, type KeyReference, type UnlistedThing } from './key-labels.js';
import { businessIdentifierLine, businessIdentifiers, modelingEntityTexts, certifiedJoinViolations, classifySqlJoins, ledgerJoins, markerTableLine, markerTables, modeledJoinPaths, modelingRelationshipEdges, modelingRelationshipTables, sharedParentShortcuts, type LedgerJoin, type ModelingRelationshipEdge } from './join-relationships.js';
import { readEnv } from '@zlens/core';
import { readValueProfile, renderColumnProfile } from '../value-profile.js';
import { resultReviewEnabled } from '../result-review-setting.js';
import { SHARED_EXECUTION_SCOPE, executionScopeFor, scopedKey, setBounded } from '../host/execution-scope.js';

/**
 * THE ASK PIPELINE HOST.
 *
 * Everything the host-neutral pipeline needs from the running server:
 * the vocabulary of the current snapshot, the configured provider, the
 * semantic compiler, the governed join graph, the warehouse, and the
 * conversation store. It returns an `AgentRouteExecutor`, so the engine
 * keeps owning the run lifecycle, artifacts, persistence and the UI shape.
 */

/**
 * Request-local physical evidence handed from Ask to the semantic runtime.
 *
 * This deliberately travels beside the semantic request rather than being
 * reconstructed from a project-default runtime snapshot.  A Snowflake
 * project can legitimately contain DB_A.PUBLIC.EVENTS and DB_B.PUBLIC.EVENTS;
 * the selected Ask vocabulary is the only authority for which one this run
 * has inspected and may compile against.
 */
export interface AskSemanticCompileContext {
  snapshotId: string;
  executionTargetFingerprint: string;
  vocabulary: VocabularyIndex;
  /** Exact, target-bound bindings relevant to this semantic request. */
  physicalBindings: PhysicalRelationBindingV1[];
}

type PriorIntent = { intent: AnalyticalIntentV1; summary?: string; executed?: boolean; sql?: string; drafted?: boolean };
type ConversationMemory = { summary?: string; pendingClarification?: string };

export interface AskPipelineHostDeps {
  projectRoot: string;
  /**
   * RFC 0010 HH-13: leave out the certified sources this person may not use,
   * before any of them reaches the model. `key` names the person's access so
   * a cached view is never another person's.
   */
  admitSources?: { key(): string; admit(source: VocabularySource): Promise<VocabularySource> };
  executor: QueryExecutor;
  resolveConnection(request: AgentRunRequest): Promise<ConnectionConfig>;
  getSemanticLayer(): SemanticLayer | undefined;
  getManifest(): { manifest: DQLManifest | undefined; snapshotId: string };
  selectProvider(request: AgentRunRequest): Promise<AgentProvider | undefined>;
  /**
   * RFC 0010 HH-5: whether result values (an earlier answer's text, the thread's memory) may reach this model.
   * Without it, they may (single-user, the person's chosen model).
   */
  valuesMayReachModel?(request: AgentRunRequest, provider: AgentProvider): boolean | Promise<boolean>;
  /**
   * Whether the project's column value profile (`agent.valueProfile`, example
   * values and ranges) may reach the SQL drafter. Absent: it may not; the
   * profile is opt-in because its values reach the provider with the prompt.
   */
  valueProfileAllowed?(): boolean;
  /** Refuse AI-written SQL no grammar can read, rather than prove it by the names in it. On with a host. */
  unreadableSqlRefused?: boolean;
  /**
   * Whether the project turned the result review on (`agent.resultReview`),
   * asked at every question. Absent: off. `ZLENS_ASK_RESULT_REVIEW=1|0`
   * overrides it either way.
   */
  resultReviewConfigured?(): boolean;
  /** Compile on the project's active semantic engine; throws with the engine's message. */
  compileSemantic(request: SemanticCompileRequest, connection: ConnectionConfig, context?: AskSemanticCompileContext): Promise<SemanticCompileOutput>;
  /** The engine `compileSemantic` will use, known before preparation so the binder can speak its dialect. */
  semanticEngine?(): Promise<'native' | 'metricflow-cli' | 'dbt-cloud'>;
  /**
   * A certified semantic block's SQL, composed the way its saved-query page
   * composes it (the same semantic layer, parameters and native composer), on
   * the tables this request admitted (the bindings `compileSemantic` gets).
   * Absent: Ask cannot prepare a semantic block, and says so.
   */
  composeSemanticBlock?(source: string, parameters: Record<string, unknown>, connection: ConnectionConfig, context: AskSemanticCompileContext): { sql: string } | { error: string };
  /** Wrap one physical provider call in the run's dispatch ledger. */
  dispatchOptions?(purpose: 'resolve' | 'correct' | 'repair' | 'draft' | 'research_select' | 'research_narrate' | 'knowledge', request: AgentRunRequest): { options: ProviderRunOptions; settle(outcome: 'ok' | 'error' | 'cancelled', error?: unknown): void };
  /** The executed intent of the last usable turn in this thread, when there is one. */
  /** The previous turn's typed reading. `executed: false` means it was blocked: its question stands, its result does not exist. */
  /**
   * The thread's previous turn: its typed reading, a summary of its answer,
   * whether it executed, and — for an answer whose SQL the AI drafted — that
   * statement, so a follow-up edits it instead of starting over.
   */
  /** The thread's last typed reading; may answer with a Promise (a host's conversation store, RFC 0010 HH-6). */
  priorIntent(request: AgentRunRequest): PriorIntent | undefined | Promise<PriorIntent | undefined>;
  guidance?(request: AgentRunRequest): string | undefined;
  /**
   * The gate for the new answers (`analysisAnswersEnabled`, both versions): a prediction Ask declines points at the
   * metric forecast ZLens can give, never back at Research. Off or absent: exactly as before.
   */
  advancedAnalytics?: boolean;
  /**
   * The request-bound context pack for this envelope (CTX-010): complete
   * eligible admission, the selected skills, the approved hints, the domain
   * briefing. The vocabulary the interpreter reads is a view over it.
   */
  buildContextPack?(request: AgentRunRequest, envelope: DomainContextEnvelope): Promise<LocalContextPack | undefined>;
  /** The thread's compacted memory for a follow-up. */
  conversation?(request: AgentRunRequest): ConversationMemory | undefined | Promise<ConversationMemory | undefined>;
  /**
   * The catalog's own search (full text over names, descriptions and documented
   * columns), held to the request's domains. The SQL drafter finds the tables a
   * question or a missing field names with it; a hit is kept only when the
   * request's projected source admits its relation.
   */
  searchCatalog?(request: AgentRunRequest, envelope: DomainContextEnvelope, query: string, options: { objectTypes: string[]; limit: number }): Array<{ objectType: string; name: string; relation?: string; description?: string }>;
  buildIdentity?(): Record<string, string>;
  maxRows?: number;
  /** Run the review-required SQL tier on its own when nothing governed prepares (default true); `agent.askAutoExploration: false` keeps it opt-in. */
  autoExploration?: boolean;
  /** Whether the project allowlists this physical column for an exact literal probe (`agent.runtimeValueGrounding`). */
  literalProbeAllowed?(relation: string, column: string): boolean;
  /** Distinct stored values equal to the literal ignoring case, on an allowlisted column; bounded, equality-predicated. */
  probeLiteral?(relation: string, column: string, value: string, connection: ConnectionConfig): Promise<string[]>;
  /** The entity keys behind a label value on an allowlisted label column (`SELECT DISTINCT key, label ... LIMIT 6`). */
  probeLabelKeys?(relation: string, keyColumn: string, labelColumn: string, value: string, connection: ConnectionConfig): Promise<Array<{ key: string; label: string }>>;
  /**
   * Open a physical trace span for a warehouse statement or a value probe;
   * the host never records SQL or values, only fingerprints and outcomes.
   */
  traceExecution?(request: AgentRunRequest, span: AskHostTraceSpan): { finish(outcome: 'ok' | 'error', extra?: { rowCount?: number; resultFingerprint?: string; safeErrorCode?: string }): void } | undefined;
}

export type AskHostTraceSpan =
  | { name: 'sql.execute'; sqlFingerprint: string; purpose: 'query' | 'fanout_probe'; tier?: 'certified' | 'semantic' | 'relational' | 'exploratory' }
  | { name: 'tool.call'; toolKind: 'search_values'; inputFingerprint: string };

const fingerprintText = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 24);

interface VocabularyCacheEntry { key: string; source: VocabularySource }

type ProbedRelation = NonNullable<VocabularySourceInput['relations']>[number];
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_$]*$/;
const METADATA_PAGE_SIZE = 800;

type ProbeIdentifier = { database?: PhysicalIdentifierPartV1; schema?: PhysicalIdentifierPartV1; table: PhysicalIdentifierPartV1; raw: string };

/** Only simple dbt/Snowflake identifiers enter a metadata predicate. */
function probeIdentifier(raw: string): ProbeIdentifier | undefined {
  const parts = parsePhysicalIdentifier(raw);
  const table = parts.at(-1);
  const schema = parts.length >= 2 ? parts.at(-2) : undefined;
  const database = parts.length >= 3 ? parts.at(-3) : undefined;
  if (parts.length > 3 || !table || (!table.quoted && !IDENTIFIER.test(table.value)) || (schema && !schema.quoted && !IDENTIFIER.test(schema.value)) || (database && !database.quoted && !IDENTIFIER.test(database.value))) return undefined;
  return { ...(database ? { database } : {}), ...(schema ? { schema } : {}), table, raw };
}

const sqlLiteral = (value: string) => `'${value.replace(/'/g, "''")}'`;
const probeSegment = (part: PhysicalIdentifierPartV1) => part.quoted ? `"${part.value.replace(/"/g, '""')}"` : part.value;
const probeMatch = (column: string, part: PhysicalIdentifierPartV1) => part.quoted
  ? `${column} = ${sqlLiteral(part.value)}`
  : `LOWER(${column}) = ${sqlLiteral(part.value.toLowerCase())}`;

function probePredicate(relation: ProbeIdentifier): string {
  return relation.schema
    ? `(${probeMatch('table_schema', relation.schema)} AND ${probeMatch('table_name', relation.table)})`
    : `(${probeMatch('table_name', relation.table)})`;
}

/**
 * The information_schema lookup for a handful of NAMED relations: identifiers
 * only, a bounded predicate list, a row cap. It reads column names and types,
 * never row values, so it is a metadata point lookup rather than discovery.
 */

/**
 * The summary tables a statement reads that the model's rules say add up every kind of a code, as written by
 * the warehouse draft ("<SUMMARY> adds up every row of <DETAIL>, every first character of <CODE> included: …").
 */
export function summaryKindsRead(
  rules: Record<string, { localId?: string; id?: string; expression: string; status?: string }> | undefined,
  relations: string[],
): Array<{ summary: string; detail: string; code: string; rule: string; expression: string }> {
  const found: Array<{ summary: string; detail: string; code: string; rule: string; expression: string }> = [];
  for (const rule of Object.values(rules ?? {})) {
    if (rule.status === 'deprecated') continue;
    const match = /^([A-Za-z0-9_$."]+) adds up every row of ([A-Za-z0-9_$."]+), every first character of ([A-Za-z0-9_$"]+) included/.exec(rule.expression.trim());
    if (!match) continue;
    const summary = match[1]!.replace(/"/g, '');
    if (!relations.some((relation) => sameTable(relation, summary, 'tail'))) continue;
    found.push({ summary, detail: match[2]!.replace(/"/g, ''), code: match[3]!.replace(/"/g, ''), rule: rule.localId ?? rule.id ?? 'unnamed', expression: rule.expression.trim() });
  }
  return found;
}

/**
 * A coded key the model's rules describe, as the warehouse draft writes it ("Every GAME_ID in T has 8 characters,
 * and the first one takes 4 values: 1 (49,628 rows), 2 (577,985 rows), …"): the first character of a value says
 * what kind of row it is (a game type). The other rules that say which kind is which ("Rows whose GAME_ID starts
 * with 4 … fall in the calendar year after their SEASON") come with it.
 */
export interface CodeKinds {
  code: string;
  table: string;
  values: Array<{ first: string; rows: number }>;
  expressions: string[];
  /** When each kind's rows fall in one recent period, measured on the warehouse (`kindDatesSql`). */
  dates?: { period: string; value: string; ranges: Array<{ first: string; from: string; to: string }> };
  /**
   * What a business reader calls each kind's rows ("playoff games"), by first character: written in the rule
   * ("4 (playoff games, 31,236 rows)"), or named once from the rules and the dates (`kindNamesFrom`).
   */
  names?: Record<string, string>;
  /** Other words a reader uses for each kind ("postseason" for the playoffs), named with the names. */
  words?: Record<string, string[]>;
}

/**
 * When each kind's rows fall in the period before the latest one: the preseason in early October, the playoffs from
 * April to June. A drafter that sees the dates tells which kind is which (new-user test V8 retest: a playoff question
 * was answered from the regular season's code).
 */
export function kindDatesSql(table: string, code: string, date: string, period: string, quote: (identifier: string) => string): string {
  const kind = `SUBSTR(CAST(${quote(code)} AS VARCHAR), 1, 1)`;
  return `SELECT ${kind} AS kind, MIN(${quote(period)}) AS period, MIN(${quote(date)}) AS first_day, MAX(${quote(date)}) AS last_day FROM ${table} WHERE ${quote(period)} = (SELECT MAX(${quote(period)}) - 1 FROM ${table}) GROUP BY ${kind} ORDER BY 1`;
}

export function kindDatesFrom(rows: Array<Record<string, unknown>>, period: string): CodeKinds['dates'] | undefined {
  const pick = (row: Record<string, unknown>, name: string) => row[name] ?? row[name.toUpperCase()];
  const day = (value: unknown) => value instanceof Date ? value.toISOString().slice(0, 10) : typeof value === 'string' || typeof value === 'number' ? String(value).slice(0, 10) : '';
  const ranges = rows
    .map((row) => ({ first: String(pick(row, 'kind') ?? ''), from: day(pick(row, 'first_day')), to: day(pick(row, 'last_day')) }))
    .filter((range) => /^[A-Za-z0-9]$/.test(range.first) && /^\d{4}-\d\d-\d\d$/.test(range.from) && /^\d{4}-\d\d-\d\d$/.test(range.to));
  const value = rows.length ? String(pick(rows[0]!, 'period') ?? '') : '';
  return ranges.length >= 2 && value ? { period, value, ranges } : undefined;
}

const kindDatesText = (kinds: CodeKinds) => kinds.dates ? `; in ${kinds.dates.period} ${kinds.dates.value} the rows run ${kinds.dates.ranges.map((range) => `${range.first} from ${range.from} to ${range.to}`).join(', ')}` : '';

/** A model rule that says some kinds of row fall in the calendar year after their period (playoff games, SEASON). */
export interface CalendarAfterRule {
  /** The coded key whose first character tells the kinds apart (GAME_ID). */
  code: string;
  /** The first characters of the kinds the rule is about ("4", "5"). */
  firsts: string[];
  /** The period column (SEASON). */
  column: string;
}

/** "Rows whose GAME_ID starts with 4 (40,377 rows) or 5 (349 rows) all fall in the calendar year after their SEASON". */
export function calendarAfterRules(rules: Record<string, { expression?: string; status?: string }> | undefined): CalendarAfterRule[] {
  const found: CalendarAfterRule[] = [];
  for (const rule of Object.values(rules ?? {})) {
    if (rule.status === 'deprecated') continue;
    const match = /Rows whose ([A-Za-z0-9_$"]+) starts with (.+?) all fall in the calendar year after their ([A-Za-z_]+)/.exec(rule.expression ?? '');
    if (!match) continue;
    const code = match[1]!.replace(/"/g, '');
    const column = match[3]!;
    if (found.some((item) => item.code.toLowerCase() === code.toLowerCase() && item.column.toLowerCase() === column.toLowerCase())) continue;
    const firsts = [...match[2]!.matchAll(/(?:^|,|\bor\b|\band\b)\s*([0-9A-Za-z])(?![0-9A-Za-z,])/g)].map((first) => first[1]!);
    if (firsts.length) found.push({ code, firsts, column });
  }
  return found;
}

export function codeKindsFrom(rules: Record<string, { expression: string; status?: string }> | undefined): CodeKinds[] {
  const live = Object.values(rules ?? {}).filter((rule) => rule.status !== 'deprecated' && rule.expression?.trim());
  const found: CodeKinds[] = [];
  for (const rule of live) {
    const match = /^Every ([A-Za-z0-9_$"]+) in ([A-Za-z0-9_$."]+) has \d+ characters, and the first one takes \d+ values: ([^.]+)\./.exec(rule.expression.trim());
    if (!match) continue;
    const code = match[1]!.replace(/"/g, '');
    if (found.some((item) => item.code.toLowerCase() === code.toLowerCase())) continue;
    const parsed = [...match[3]!.matchAll(/([A-Za-z0-9]) \((?:([A-Za-z][A-Za-z -]{1,40}), )?([\d,]+) rows?\)/g)];
    const values = parsed.map((value) => ({ first: value[1]!, rows: Number(value[3]!.replace(/,/g, '')) }));
    if (values.length < 2) continue;
    const named = Object.fromEntries(parsed.filter((value) => value[2]).map((value) => [value[1]!, value[2]!.trim()]));
    const mentions = new RegExp(`(^|[^A-Za-z0-9_$])${code.replace(/\$/g, '\\$')} starts with `, 'i');
    const more = live.filter((other) => other !== rule && mentions.test(other.expression)).map((other) => other.expression.trim());
    found.push({ code, table: match[2]!.replace(/"/g, ''), values, expressions: [rule.expression.trim(), ...more], ...(Object.keys(named).length ? { names: named } : {}) });
  }
  return found;
}

/**
 * Which first characters of a coded key a statement keeps: CAST(GAME_ID AS VARCHAR) LIKE '4%',
 * SUBSTR(CAST(GAME_ID AS VARCHAR), 1, 1) IN ('1', '4'), LEFT(GAME_ID, 1) = '2'. `filtered` when it filters on them at all.
 */
export function kindFilterOf(sql: string, code: string): { filtered: boolean; kinds: string[] } {
  const name = code.replace(/[^A-Za-z0-9_$]/g, '').replace(/\$/g, '\\$');
  const kinds = new Set<string>();
  let filtered = false;
  // A column named for the key with a prefix holds the same key (SRC_GAMES.GAMES_GAME_ID): new-user test V9 retest.
  for (const match of sql.matchAll(new RegExp(`(?<![A-Za-z0-9_$])"?(?:[A-Za-z0-9$]+_)*${name}"?(?![A-Za-z0-9_$])`, 'gi'))) {
    const before = sql.slice(Math.max(0, match.index! - 40), match.index!);
    const after = sql.slice(match.index! + match[0].length, match.index! + match[0].length + 120);
    const like = /^\s*(?:AS\s+[A-Za-z]+(?:\s*\(\s*\d+\s*\))?\s*\)|::\s*[A-Za-z]+|\))?\s*(?:NOT\s+)?I?LIKE\s+'([A-Za-z0-9])%'/i.exec(after);
    if (like) { filtered = true; kinds.add(like[1]!); continue; }
    if (/(?:SUBSTR|SUBSTRING|LEFT|STARTSWITH|STARTS_WITH)\s*\(\s*(?:(?:CAST|TO_VARCHAR|TO_CHAR)\s*\(\s*)?(?:[A-Za-z0-9_$"]+\.)*$/i.test(before)) {
      filtered = true;
      const clause = after.split(/\b(?:AND|OR|GROUP|ORDER|THEN|WHEN|ELSE|END|LIMIT|HAVING)\b/i)[0]!;
      for (const literal of clause.matchAll(/'([A-Za-z0-9])'/g)) kinds.add(literal[1]!);
    }
  }
  return { filtered, kinds: [...kinds] };
}

/** A column that holds the coded key: named for it, or for it with a prefix (GAMES_GAME_ID holds GAME_ID). */
export function holdsCode(column: string, code: string): boolean {
  const name = column.replace(/"/g, '').toLowerCase();
  const key = code.replace(/"/g, '').toLowerCase();
  return name === key || name.endsWith(`_${key}`);
}

/** "game" for GAME_ID: what one kind of row is called, from the coded key's own name. */
export function kindNoun(code: string): string {
  return code.split('.').pop()!.replace(/"/g, '').replace(/_?(id|key|code|number|no)$/i, '').replace(/_/g, ' ').trim().toLowerCase() || 'row';
}

const orList = (items: string[]) => items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} or ${items[items.length - 1]}`;

/** The drafter's CONTEXT line for a coded key: kinds are told apart by it, filtered when named, all counted when not. */
export function kindsContextLine(kinds: CodeKinds): string {
  const example = kinds.values[kinds.values.length - 1]!.first;
  return `- kinds of ${kindNoun(kinds.code)}: the first character of ${kinds.code} says what kind of ${kindNoun(kinds.code)} a row is (${kinds.values.map((value) => value.first).join(', ')}${kindDatesText(kinds)}; see the model rules on ${kinds.code}). When the question names one kind (for example one part of a season, or one type), filter on its first character, as CAST(${kinds.code} AS VARCHAR) LIKE '${example}%' keeps the ${example} rows, reading a table that has ${kinds.code}. When the question names no kind, count every kind: no filter on the first character of ${kinds.code}.`;
}

/**
 * The drafter's second look at a statement that counts every kind of a coded key (it reads a total of every kind,
 * or a table with the key and no filter on it) while the question may name one kind.
 */
export function kindsLookNote(kinds: CodeKinds[], totals: Array<{ summary: string; detail: string; code: string; expression: string }>): string {
  const codes = [...new Set([...kinds.map((item) => item.code), ...totals.map((item) => item.code)])];
  const facts = [
    ...kindFacts(kinds),
    ...totals.map((item) => `the statement reads ${item.summary}, which adds up all of ${item.detail}, every kind of ${item.code} together (the model's rule: ${item.expression})`),
  ];
  const where = totals.length ? `answer from ${orList([...new Set(totals.map((item) => item.detail))])}` : `answer from a table that has ${orList(codes)}`;
  return `${facts.join('; ')}. As written, the statement counts every kind together. Read the question again. If it names one kind (one category that ${orList(codes)} codes, such as one part of a season or one type), ${where}, filtered on that kind's first character as the rules show. If it names no kind, return the same statement unchanged.`;
}

/** The drafter's note after it found no field for part of a question, on tables whose coded key tells kinds apart. */
export function kindsDeclineNote(kinds: CodeKinds[], declined: string): string {
  const codes = orList(kinds.map((item) => item.code));
  return `A first draft found no field for this ("${declined.slice(0, 240)}"). But ${kindFacts(kinds).join('; ')}. If what is missing is one kind (one category that ${codes} codes, such as one part of a season or one type), write the statement from a table that has ${codes}, filtered on that kind's first character as the rules show. If what is missing is not a kind, reply NO_SQL as before.`;
}

function kindFacts(kinds: CodeKinds[]): string[] {
  return kinds.map((item) => `the first character of ${item.code} codes kinds of ${kindNoun(item.code)}: ${item.values.map((value) => `${value.first} (${value.rows.toLocaleString('en-US')} rows)`).join(', ')}${kindDatesText(item)} (the model's rules: ${item.expressions.join(' ')})`);
}

/**
 * NAMES A BUSINESS READER USES. "GAME_ID starting with 4" is not a game type anyone says (new-user test V9 retest):
 * the kinds are named once, from the model's rules and when each kind's rows fall, for the words of an answer.
 * The names never reach the SQL. A reading says the names alone ("regular season games", V3 tester retest); the
 * SQL and its filter on the code stay in How it was answered for anyone who checks them.
 */
export function kindNamesMessages(kinds: CodeKinds): AgentMessage[] {
  const noun = kindNoun(kinds.code);
  return [
    { role: 'system', content: `You name the kinds of ${noun}s a coded key tells apart, in the words a business reader uses. Reply with one JSON object only.` },
    { role: 'user', content: `KEY: the first character of ${kinds.code} says what kind of ${noun} a row is: ${kinds.values.map((value) => `${value.first} (${value.rows.toLocaleString('en-US')} rows)`).join(', ')}.\nRULES: ${kinds.expressions.join(' ')}\n${kinds.dates ? `WHEN EACH KIND FALLS: in ${kinds.dates.period} ${kinds.dates.value}, ${kinds.dates.ranges.map((range) => `${range.first} from ${range.from} to ${range.to}`).join(', ')}.\n` : ''}Name each kind's ${noun}s, plural, in at most four words (for example "returned orders"), then up to three other words or short phrases a reader uses for that kind (for example "returns"). Use null for a kind the rules and dates do not make clear. Reply as {${kinds.values.map((value) => `"${value.first}": ["…", "…"]`).join(', ')}}.` },
  ];
}

export function kindNamesFrom(reply: string, kinds: CodeKinds): { names?: Record<string, string>; words?: Record<string, string[]> } | undefined {
  const json = /\{[\s\S]*\}/.exec(reply)?.[0];
  if (!json) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(json); } catch { return undefined; }
  if (!parsed || typeof parsed !== 'object') return undefined;
  const clean = (value: unknown) => {
    if (typeof value !== 'string') return undefined;
    const text = value.trim().replace(/\s+/g, ' ').toLowerCase();
    return /^[a-z][a-z -]{1,40}$/.test(text) && text.split(' ').length <= 4 ? text : undefined;
  };
  const names: Record<string, string> = {};
  const words: Record<string, string[]> = {};
  for (const value of kinds.values) {
    const given = (parsed as Record<string, unknown>)[value.first];
    const list = Array.isArray(given) ? given : [given];
    const name = clean(list[0]);
    if (!name) continue;
    names[value.first] = name;
    const others = [...new Set(list.slice(1, 4).map(clean).filter((word): word is string => Boolean(word) && word !== name))];
    if (others.length) words[value.first] = others;
  }
  // Two kinds called the same tell a reader nothing.
  if (new Set(Object.values(names)).size !== Object.keys(names).length) return undefined;
  if (!Object.keys(names).length) return undefined;
  return { names, ...(Object.keys(words).length ? { words } : {}) };
}

/**
 * The kinds a value the question states names ("Playoffs", "the postseason"), by their names and other words: a
 * statement that keeps that kind applies the value (V10 retest: "does not apply \"Playoffs\"" refused SQL that
 * kept only the playoffs by GAME_ID). Words match by their stems, and the kind's own noun ("games") is not needed.
 */
export function statedKindFirsts(value: string, kinds: Pick<CodeKinds, 'code' | 'names' | 'words'>): string[] {
  const noun = kindNoun(kinds.code);
  const tokens = (text: string) => text.toLowerCase().split(/[^a-z]+/).filter((word) => word.length > 1 && !['the', 'of', 'a', 'an'].includes(word)).map(stemOf).filter((word) => word !== noun);
  const asked = tokens(value);
  if (!asked.length) return [];
  return Object.entries(kinds.names ?? {}).filter(([first, name]) => [name, ...(kinds.words?.[first] ?? [])].some((said) => {
    const known = tokens(said);
    return known.length > 0 && (asked.every((word) => known.includes(word)) || known.every((word) => asked.includes(word)));
  })).map(([first]) => first);
}

/**
 * The kinds a sentence names, by first character: a kind's name without its noun ("regular season" for "regular
 * season games"), or one of its other words when that is a phrase or a word of six letters or more, unless a
 * negation stands just before it ("excluding the preseason"). A word that is only the period or the noun
 * ("season", "games") never names a kind: "the 2012 season" counts every kind.
 */
export function kindsNamedIn(text: string, kinds: Pick<CodeKinds, 'code' | 'names' | 'words'>, period?: string): string[] {
  const noun = kindNoun(kinds.code);
  const lower = ` ${text.toLowerCase().replace(/[^a-z0-9-]+/g, ' ')} `;
  const generic = new Set([noun, 'regular', 'season', 'year', 'type', 'kind', ...(period ? [period.toLowerCase()] : [])]);
  const phrase = (said: string) => {
    const words = said.toLowerCase().split(/\s+/).filter(Boolean);
    while (words.length > 1 && stemOf(words[words.length - 1]!) === noun) words.pop();
    return words;
  };
  const escape = (word: string) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Between words a space or a hyphen will do ("regular-season", "pre season"); a hyphen before a short word stays
  // a hyphen ("play-in" is not "play in").
  const token = (word: string) => word.split('-').map((part, index) => `${index === 0 ? '' : part.length <= 3 ? '-' : '[\\s-]?'}${escape(part)}`).join('');
  return Object.entries(kinds.names ?? {}).filter(([first, name]) => {
    const phrases = [phrase(name), ...(kinds.words?.[first] ?? []).map(phrase).filter((words) => words.length > 1 || (words[0]?.length ?? 0) >= 6)];
    return phrases.some((words) => {
      if (!words.length || (words.length === 1 && generic.has(stemOf(words[0]!)))) return false;
      const pattern = new RegExp(`\\s((?:[a-z0-9-]+\\s+){0,3})${words.map(token).join('[\\s-]+')}s?(?=\\s)`, 'g');
      return [...lower.matchAll(pattern)].some((match) => !/\b(excluding|exclude|except|without|not|no|besides|outside|other than)\b/.test(match[1] ?? ''));
    });
  }).map(([first]) => first);
}

/** "regular-season and playoff games": names that end in the same word share it. */
export function joinKindNames(names: string[]): string {
  const words = names.map((name) => name.split(' '));
  const last = words[0]?.[words[0].length - 1];
  const shared = names.length > 1 && words.every((parts) => parts.length > 1 && parts[parts.length - 1] === last);
  const heads = shared ? words.map((parts) => parts.slice(0, -1).join(' ')) : names;
  const list = heads.length <= 1 ? heads.join('') : `${heads.slice(0, -1).join(', ')} and ${heads[heads.length - 1]}`;
  return shared ? `${list} ${last}` : list;
}

/**
 * The line that says which kinds an answer counts, in the names a reader uses when every kind it needs is named:
 * "it counts only playoff games". No column detail beside the names (V3 tester retest: "regular season games
 * (GAME_ID starting with 2)" in every reading); the SQL shows the filter. Without names, the code says it.
 */
export function kindsAnswerLine(kinds: Pick<CodeKinds, 'code' | 'values' | 'names'> | undefined, code: string, filter: { filtered: boolean; kinds: string[] }): string | undefined {
  const noun = kindNoun(code);
  const nameOf = (first: string) => kinds?.names?.[first];
  if (filter.filtered) {
    if (!filter.kinds.length) return undefined;
    const firsts = [...filter.kinds].sort();
    const named = firsts.every((first) => nameOf(first));
    return named
      ? `it counts only ${joinKindNames(firsts.map((first) => nameOf(first)!))}`
      : `it counts only ${noun}s whose ${code} starts with ${orList(firsts)}, one kind of ${noun}${firsts.length > 1 ? ' each' : ''}`;
  }
  const all = kinds?.values.map((value) => value.first) ?? [];
  const named = all.length > 0 && all.every((first) => nameOf(first));
  return named
    ? `it counts every kind of ${noun} together: ${joinKindNames(all.map((first) => nameOf(first)!))}; to count one kind, name it in the question`
    : `it counts every kind of ${noun} together${all.length ? ` (${code} starting with ${orList(all)})` : ''}; to count one kind, name it in the question`;
}

const KIND_CLAIM_NEGATION = /\b(?:no|not|cannot|can't|can ?not|without|neither|nor|isn't|aren't|doesn't|don't|lacks?|lacking|missing|unavailable|absent)\b/i;
const KIND_CLAIM_ONLY = /\bonly\b[\s\S]*\b(?:project|vocabulary|model(?:ed|s)?|scope[sd]?|exposes?|computed|side|refs?|definitions?)\b|\b(?:project|vocabulary|model(?:ed|s)?|scope[sd]?|exposes?|computed|side|refs?|definitions?)\b[\s\S]*\bonly\b/i;
const KIND_CLAIM_SCHEMA = /\b(?:project|vocabulary|columns?|fields?|dimensions?|flags?|relations?|tables?|metrics?|measures?|model(?:ed|s)?|distinction|distinguish\w*|refs?|blocks?|definitions?|expos\w*|exists?|present|available|computed|applied|built|scope\w*|identif\w*|track\w*|encod\w*|captured|stored|separat\w*|split)\b/i;

/**
 * A READING THAT CONTRADICTS ITS OWN ANSWER is corrected (new-user test V9 retest: 8 of 11 right game-type answers
 * opened with "the project has no field distinguishing playoff games … so the playoff restriction cannot be
 * applied"). The reading is written before the SQL; once the statement reads the coded key, a clause that says
 * the project cannot tell those kinds apart is false, and it is left out. A clause is a claim of that kind when it
 * names a kind (`terms`), says the project or its fields lack it, and negates it. Everything else stays as read.
 */
export function readingWithoutKindClaims(reading: string, terms: string[]): string | undefined {
  const words = [...new Set(terms.map((term) => term.trim().toLowerCase()).filter((term) => term.length >= 3))];
  if (!words.length) return undefined;
  const termPattern = new RegExp(`(?<![a-z])(?:${words.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/[- ]/g, '[- ]?')).join('|')})`, 'i');
  const claim = (text: string) => termPattern.test(text) && KIND_CLAIM_SCHEMA.test(text) && (KIND_CLAIM_NEGATION.test(text) || KIND_CLAIM_ONLY.test(text));
  // A bracket a clause keeps travels with it, and a sentence never ends inside one or at "vs." (V11 check: "(… regular
  // season vs. playoffs in one certified block)" was cut in two, and half of it stayed).
  const brackets: string[] = [];
  let text = reading.replace(/\s*\(([^()]*)\)/g, (whole, inner: string) => {
    if (claim(inner)) return '';
    brackets.push(whole);
    return `\u0000${brackets.length - 1}\u0000`;
  }).replace(/\b(vs|e\.g|i\.e|etc|incl|approx)\./gi, (abbreviation) => `${abbreviation.slice(0, -1)}\u0001`);
  const restore = (part: string) => part.replace(/\u0000(\d+)\u0000/g, (_whole, index: string) => brackets[Number(index)] ?? '').replace(/\u0001/g, '.');
  const removedBracket = /\(/.test(reading) && brackets.length < (reading.match(/\([^()]*\)/g) ?? []).length;
  const parts = text.split(/(\.\s+|;\s*|\s+[—–]\s+|\s+-\s+|,\s+(?=(?:but|however|although|since|so|because|as|while|and no)\b)|\s+(?=because\b))/i);
  const kept: string[] = [];
  let dropped = removedBracket;
  // What follows a dropped claim in the same sentence is its consequence ("…, so the record as asked cannot be
  // built"): it goes with it when it is a negative too.
  let following = false;
  for (let index = 0; index < parts.length; index += 2) {
    const clause = restore(parts[index] ?? '');
    if (index > 0 && /^(?:\.\s+|;\s*)$/.test(parts[index - 1] ?? '')) following = false;
    if (claim(clause) || (following && (KIND_CLAIM_NEGATION.test(clause) || KIND_CLAIM_ONLY.test(clause)))) { dropped = true; following = true; continue; }
    if (kept.length) kept.push(parts[index - 1] ?? ' ');
    kept.push(clause);
  }
  if (!dropped) return undefined;
  text = kept.join('').replace(/\s{2,}/g, ' ').replace(/^[\s,;:—–-]+|[\s,;:.—–-]+$/g, '').replace(/^(?:but|however|although|so|because|and)\b[\s,]*/i, '').trim();
  return text;
}

/** When each kind's rows fall, by snapshot, connection and key: measured once (undefined when it could not be). */
const KIND_DATES = new Map<string, Promise<CodeKinds['dates']>>();
/**
 * What a reader calls each kind, by connection and key, whatever the snapshot: asked once per server, beside the
 * reading of a question (new-user test V11 retest: naming waited for a run with 30 s to spare, which a slow model
 * rarely had, so answers fell back to the codes and a stated "Playoffs" was refused as not applied).
 */
interface KindNames { names?: Record<string, string>; words?: Record<string, string[]>; pending?: Promise<void>; /** A failed call is asked again after this time. */ retryAt?: number }
const KIND_NAMES = new Map<string, KindNames>();
/** Whether a table's name column ever differs from its key, per connection (a season name that is the season does not). */
const LABEL_DIFFERS = new Map<string, boolean>();
/** How many of a table's rows have an empty join key, per connection, relation and key columns. */
const KEY_EMPTY_ROWS = new Map<string, { rows: number; empty: number } | null>();
/**
 * A join key empty in more than half of a table's rows is mostly empty: a join on it matches only the few rows that
 * have it. Chosen from the data the setup checks measured (26 Nov 2026), 352 join keys over the NBA trial and 1,000
 * TPC-DS tables: 272 never empty, 78 empty in at most 2.45% of rows (TPC-DS's optional keys), none between 10% and
 * 90%, and FCT_PLAYER_JOURNEY.TEAM_ID empty in 93%. Half sits in that wide gap: no optional key is near it.
 */
export const MOSTLY_EMPTY_KEY_SHARE = 0.5;
/**
 * How long one join key's count may take. An answer's probes run together, so the first question over tables of
 * 100 million rows waits at most this long for all of them, never once per probe; a run budget shortens it.
 */
export const KEY_PROBE_DEADLINE_MS = 5_000;
/**
 * How long one repeat check may take: what each had before the checks ran together (8 s), because a repeat missed
 * lets a total counted more than once through, which is worse than a slower answer. An answer's checks run together,
 * so it waits for the slowest, never their sum.
 */
export const KEY_REPEAT_PROBE_DEADLINE_MS = 8_000;
/**
 * A key probe's limit: its cap (a key count's 5 s by default), or what is left of a run's budget when that is less.
 * Null when too little is left to probe anything (a deadline of 0 would read as none at all to a driver): the join
 * is then not judged.
 */
export function keyProbeDeadlineMs(remainingMs?: number, cap = KEY_PROBE_DEADLINE_MS): number | null {
  const deadline = Math.min(cap, remainingMs ?? cap);
  return deadline >= 250 ? deadline : null;
}
/**
 * The statement that says whether a join key repeats in a relation (keys quoted already), and whether it counts
 * (one row: key_rows against key_groups) or lists the keys that repeat. Rows without the key are left out: an
 * equality join never matches them, so they cannot repeat a row (a key unique apart from several empty rows has no
 * repeats; how many rows are empty is the empty-key check's). Snowflake counts a one-column key's values against
 * its distinct values faster than it lists the keys that repeat (views over TPC-H SF100, X-Small, 27 Nov 2026:
 * ORDERS.O_CUSTKEY 3.1 s against 4.8 s, CUSTOMER.C_CUSTKEY 0.7 s against 1.2 s, LINEITEM.L_ORDERKEY 5.9 s against
 * 14.7 s). A key of several columns, and every other warehouse, keep GROUP BY ... HAVING COUNT(*) > 1.
 */
export function repeatedKeyProbe(relation: string, keys: string[], driver?: string): { sql: string; counts: boolean } {
  if (keys.length === 1 && driver === 'snowflake') {
    const key = keys[0]!;
    return { sql: `SELECT COUNT(${key}) AS key_rows, COUNT(DISTINCT ${key}) AS key_groups FROM ${relation}`, counts: true };
  }
  const key = keys.join(', ');
  return { sql: `SELECT ${key} FROM ${relation} WHERE ${keys.map((column) => `${column} IS NOT NULL`).join(' AND ')} GROUP BY ${key} HAVING COUNT(*) > 1`, counts: false };
}
const kindNamesKey = (connection: ConnectionConfig, kinds: CodeKinds, scope: string) => `${scopedKey(connectionKey(connection), scope)}|${kinds.code.toLowerCase()}|${kinds.values.map((value) => value.first).join('')}`;
/**
 * What these caches hold was seen through a query connection, so each key carries the execution scope of the
 * request that saw it (host/execution-scope.ts): with a host's per-person sign-in, one person's rows, columns and
 * missing tables are never another's. The keys then multiply with the people asking, so each cache is bounded.
 */
const SCOPED_CACHE_ENTRIES = 5_000;
/** How long a naming call may run, beside the reading or after the run that started it. */
const KIND_NAMING_MS = 90_000;

const QUESTION_STOP = new Set(['which', 'what', 'when', 'where', 'whom', 'whose', 'many', 'much', 'most', 'least', 'more', 'less', 'does', 'have', 'with', 'from', 'that', 'this', 'there', 'their', 'they', 'them', 'been', 'were', 'will', 'would', 'could', 'should', 'each', 'every', 'over', 'under', 'between', 'during', 'about', 'show', 'give', 'list', 'tell', 'find', 'highest', 'lowest', 'best', 'worst', 'total', 'number', 'count', 'average', 'than', 'then', 'also', 'only', 'just', 'into', 'ever', 'time', 'times', 'year', 'years', 'ours', 'your', 'some', 'same', 'other', 'like', 'make', 'made', 'together', 'overall', 'please', 'currently', 'lately', 'recent', 'recently', 'data', 'database', 'dataset', 'table', 'tables', 'rows', 'record', 'records']);
const stemOf = (word: string) => {
  const one = word.endsWith('ies') ? `${word.slice(0, -3)}y` : word.endsWith('ss') ? word : word.endsWith('s') ? word.slice(0, -1) : word;
  return one;
};

/**
 * Words of the question the reading left out that no table or column is named for (a "preseason" the reading
 * dropped): a sign that a restriction the question states may be missing from the statement.
 */
export function droppedQuestionWords(question: string, reading: string, known: string[]): string[] {
  const words = (text: string) => text.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length > 3 && !/^\d+$/.test(word));
  const covered = new Set([...words(reading), ...known.flatMap((name) => name.toLowerCase().split(/[^a-z0-9]+/))].map(stemOf));
  // "score" and "scored", "game" and "games": one word, when the shorter is five letters or more or the same.
  const coveredWord = (word: string) => covered.has(word) || [...covered].some((other) => Math.min(other.length, word.length) >= 5 && (other.startsWith(word) || word.startsWith(other)));
  return [...new Set(words(question)
    .filter((word) => !QUESTION_STOP.has(word) && !/(ed|ing|ly)$/.test(word))
    .filter((word) => !coveredWord(stemOf(word))))];
}

export function relationColumnsProbeSql(relations: string[], maxRelations = 8, offset = 0, driver = 'snowflake', location?: string): string | undefined {
  const groups = new Map<string, ProbeIdentifier[]>();
  const seen = new Set<string>();
  for (const raw of relations) {
    const relation = probeIdentifier(raw);
    if (!relation) continue;
    const partKey = (part: PhysicalIdentifierPartV1 | undefined) => part ? `${part.quoted ? 'q' : 'u'}:${part.quoted ? part.value : part.value.toLowerCase()}` : '';
    const key = [relation.database, relation.schema, relation.table].map(partKey).join('.');
    if (seen.has(key)) continue;
    seen.add(key);
    const group = relation.database ? `${relation.database.quoted ? 'q' : 'u'}:${relation.database.value}` : '';
    const list = groups.get(group) ?? [];
    list.push(relation);
    groups.set(group, list);
    if (seen.size >= maxRelations) break;
  }
  if (groups.size === 0) return undefined;
  // Snowflake's INFORMATION_SCHEMA is per database.  A database-qualified
  // dbt relation therefore MUST NOT be collapsed into the session database.
  // Every branch retains table_catalog so rows merge only back into the exact
  // binding that asked for them. `ROW_NUMBER` makes a bounded page explicit;
  // callers mark an exact-page result partial rather than treating it absent.
  const databaseScopedInformationSchema = driver.toLowerCase() === 'snowflake';
  const branches = [...groups.entries()].map(([, group]) => {
    const database = group[0]?.database;
    // Snowflake's information schema is per database. DuckDB (and most
    // other local engines) exposes the current connection's information
    // schema directly; prefixing it with the dbt catalog produces a relation
    // that does not exist. Keep exact database identity for Snowflake while
    // retaining a valid local-MetricFlow discovery path.
    // SQLite has no information_schema: the same rows come from its catalog
    // pragmas (every attached schema), as the warehouse catalog sync reads them.
    const source = driver.toLowerCase() === 'sqlite'
      ? "(SELECT t.schema AS table_schema, t.name AS table_name, p.name AS column_name, p.type AS data_type, p.cid + 1 AS ordinal_position FROM pragma_table_list t JOIN pragma_table_info(t.name, t.schema) p WHERE t.type IN ('table', 'view') AND t.schema NOT IN ('temp', 'information_schema') AND t.name NOT LIKE 'sqlite_%') sqlite_columns"
      : driver.toLowerCase() === 'bigquery'
      // BigQuery has no session information_schema: read the project's
      // columns in the connection's location.
      ? `${database ? `\`${database.value.replace(/`/g, '')}\`.` : ''}\`region-${(location ?? 'US').toLowerCase()}\`.INFORMATION_SCHEMA.COLUMNS`
      : database && databaseScopedInformationSchema ? `${probeSegment(database)}.information_schema.columns` : 'information_schema.columns';
    const catalog = database ? sqlLiteral(database.value) : currentCatalogExpression(driver);
    const predicate = group.map(probePredicate).join(' OR ');
    return [
      'SELECT table_catalog, table_schema, table_name, column_name, data_type, ordinal_position, dql_column_total',
      'FROM (',
      `  SELECT ${catalog} AS table_catalog, table_schema, table_name, column_name, data_type, ordinal_position,`,
      '    ROW_NUMBER() OVER (PARTITION BY table_schema, table_name ORDER BY ordinal_position) AS dql_column_page,',
      '    COUNT(*) OVER (PARTITION BY table_schema, table_name) AS dql_column_total',
      `  FROM ${source}`,
      "  WHERE UPPER(table_schema) NOT IN ('INFORMATION_SCHEMA', 'PG_CATALOG')",
      `    AND (${predicate})`,
      ') dql_columns',
      `WHERE dql_column_page > ${Math.max(0, offset)} AND dql_column_page <= ${Math.max(0, offset) + METADATA_PAGE_SIZE}`,
    ].join('\n');
  });
  return `${branches.join('\nUNION ALL\n')}\nORDER BY table_catalog, table_schema, table_name, ordinal_position`;
}

/**
 * The session's database, as each engine spells it. MySQL, ClickHouse and
 * Athena name tables `database.table` (schema.table): no third part is
 * recorded, so their relations keep the two-part name users write.
 */
function currentCatalogExpression(driver: string): string {
  switch (driver.toLowerCase()) {
    case 'mssql':
    case 'fabric':
      return 'DB_NAME()';
    case 'trino':
      return 'current_catalog';
    case 'mysql':
    case 'clickhouse':
    case 'athena':
      return 'NULL';
    case 'sqlite':
      // SQLite has no CURRENT_DATABASE() and no catalog above the `main` schema.
      return 'NULL';
    default:
      return 'CURRENT_DATABASE()';
  }
}

/**
 * A probed relation under the name the probe ASKED for: the warehouse spells
 * CONSUMPTION_METRICS.HEADER where the manifest says consumption_metrics.header,
 * and the vocabulary must merge the columns into the manifest's relation, not
 * add a second one. A relation nobody asked for keeps the warehouse's spelling.
 */
export function underAskedNames(found: ProbedRelation[], wanted: string[]): ProbedRelation[] {
  const asked = wanted.map(probeIdentifier).filter((item): item is ProbeIdentifier => Boolean(item));
  const samePart = (actual: string | undefined, wantedPart: PhysicalIdentifierPartV1 | undefined) => {
    if (!wantedPart) return true;
    if (!actual) return false;
    return wantedPart.quoted ? actual === wantedPart.value : actual.toLowerCase() === wantedPart.value.toLowerCase();
  };
  const rawPart = (part: PhysicalIdentifierPartV1) => probeSegment(part);
  const bindingFor = (relation: ProbedRelation, requested?: ProbeIdentifier) => {
    const physical = requested?.database
      ? requested.raw
      : [relation.database, requested?.schema ? rawPart(requested.schema) : relation.schema, requested ? rawPart(requested.table) : relation.name].filter(Boolean).join('.');
    const logical = requested?.schema ? `${requested.schema.value}.${requested.table.value}` : requested?.table.value ?? (relation.schema ? `${relation.schema}.${relation.name}` : relation.name);
    return physicalRelationBinding({
      logicalRelation: logical,
      physicalRelation: physical,
      source: 'warehouse_probe',
      columns: relation.columns.map((column) => ({ name: column.name, ...(column.dataType ? { type: column.dataType } : {}), ...(column.description ? { description: column.description } : {}) })),
      columnCompleteness: relation.columnCompleteness ?? 'partial',
      ...(relation.observedAt ? { observedAt: relation.observedAt } : {}),
      ...(relation.truncated ? { truncated: true } : {}),
    });
  };
  return found.map((relation) => {
    const matching = asked.filter((candidate) => samePart(relation.database, candidate.database) && samePart(relation.schema, candidate.schema) && samePart(relation.name, candidate.table));
    // A short alias is safe only when this request identifies one exact
    // physical object. Keep a warehouse spelling otherwise, rather than
    // mapping DB_A.PUBLIC.EVENTS onto DB_B.PUBLIC.EVENTS by tail name.
    const requested = matching.length === 1 ? matching[0] : undefined;
    const binding = bindingFor(relation, requested);
    return {
      ...relation,
      ...(requested ? { name: requested.table.value, ...(requested.schema ? { schema: requested.schema.value } : {}), ...(requested.database ? { database: requested.database.value } : {}) } : {}),
      binding,
    };
  });
}

/** Probe rows grouped into relations the vocabulary can merge. */
export function relationsFromProbeRows(rows: Array<Record<string, unknown>>, complete = true, offset = 0): ProbedRelation[] {
  const byRelation = new Map<string, ProbedRelation & { dqlColumnTotal?: number }>();
  for (const row of rows) {
    const record = Object.fromEntries(Object.entries(row).map(([key, value]) => [key.toLowerCase(), value]));
    const schema = typeof record.table_schema === 'string' ? record.table_schema : undefined;
    const database = typeof record.table_catalog === 'string' ? record.table_catalog : undefined;
    const name = typeof record.table_name === 'string' ? record.table_name : undefined;
    const column = typeof record.column_name === 'string' ? record.column_name : undefined;
    if (!name || !column) continue;
    const key = [database, schema, name].filter(Boolean).join('.');
    const total = typeof record.dql_column_total === 'number'
      ? record.dql_column_total
      : typeof record.dql_column_total === 'string' && /^\d+$/.test(record.dql_column_total) ? Number(record.dql_column_total) : undefined;
    const relation = byRelation.get(key) ?? { ...(database ? { database } : {}), ...(schema ? { schema } : {}), name, columns: [], columnCompleteness: complete ? 'complete' : 'partial', observedAt: new Date().toISOString(), ...(total !== undefined ? { dqlColumnTotal: total } : {}) };
    relation.columns.push({ name: column, ...(typeof record.data_type === 'string' && record.data_type ? { dataType: record.data_type } : {}) });
    if (total !== undefined) relation.dqlColumnTotal = total;
    byRelation.set(key, relation);
  }
  return [...byRelation.values()].map(({ dqlColumnTotal, ...relation }) => {
    // A page boundary belongs to each relation.  A batch with A=800 and B=1
    // is not one 801-column relation: only the relation whose own page is
    // incomplete stays partial.  Count windows give a definitive answer when
    // the driver exposes them; mocks/older engines remain conservative.
    const fullyLoaded = dqlColumnTotal !== undefined
      ? offset + relation.columns.length >= dqlColumnTotal
      : relation.columns.length < METADATA_PAGE_SIZE;
    return {
      ...relation,
      columnCompleteness: complete && fullyLoaded ? 'complete' : 'partial',
      ...(!fullyLoaded ? { truncated: true } : {}),
    };
  });
}

/**
 * Relations the vocabulary knows by name but not by column: a table the
 * semantic layer or a dbt source references that no manifest documented, or
 * one documented without types. A partial description is not evidence that
 * the other columns are absent.
 */
/**
 * Rows of Snowflake's `SHOW COLUMNS IN <table>` in the shape of the
 * information_schema probe (`table_catalog … dql_column_total`), so one
 * grouping routine serves both. `data_type` arrives as JSON
 * (`{"type":"FIXED","precision":38,"scale":0,…}`); the type name is kept and
 * FIXED/TEXT/REAL are spelled as the column roles expect.
 */
export function snowflakeShowColumnsRows(rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const row of rows) {
    const record = Object.fromEntries(Object.entries(row).map(([key, value]) => [key.toLowerCase(), value]));
    const name = typeof record.column_name === 'string' ? record.column_name : undefined;
    const table = typeof record.table_name === 'string' ? record.table_name : undefined;
    if (!name || !table) continue;
    let type: string | undefined = typeof record.data_type === 'string' ? record.data_type : undefined;
    if (type && type.trim().startsWith('{')) {
      try {
        const parsed = JSON.parse(type) as { type?: string; precision?: number; scale?: number; length?: number };
        const kind = typeof parsed.type === 'string' ? parsed.type.toUpperCase() : undefined;
        type = kind === 'FIXED' ? `NUMBER(${parsed.precision ?? 38},${parsed.scale ?? 0})`
          : kind === 'TEXT' ? `VARCHAR${parsed.length ? `(${parsed.length})` : ''}`
            : kind === 'REAL' ? 'FLOAT'
              : kind;
      } catch { /* keep the raw spelling */ }
    }
    out.push({
      ...(typeof record.database_name === 'string' ? { table_catalog: record.database_name } : {}),
      ...(typeof record.schema_name === 'string' ? { table_schema: record.schema_name } : {}),
      table_name: table,
      column_name: name,
      ...(type ? { data_type: type } : {}),
      ordinal_position: out.length + 1,
    });
  }
  for (const row of out) row.dql_column_total = out.filter((other) => other.table_name === row.table_name && other.table_schema === row.table_schema).length;
  return out;
}

/**
 * The database each dbt relation lives in, from the manifest's provenance
 * (`"DB"."SCHEMA"."TABLE"`), keyed by `schema.table` in lower case. The
 * vocabulary identifies a relation by schema and table; a warehouse that
 * addresses objects across databases (Snowflake) is written the full name.
 */
export function relationDatabases(manifest: { dbtProvenance?: { nodes: Record<string, { relation?: string }> } } | undefined): Map<string, string> {
  const candidates = new Map<string, Set<string>>();
  const legacyAliases = new Map<string, string>();
  for (const node of Object.values(manifest?.dbtProvenance?.nodes ?? {})) {
    const parts = parsePhysicalIdentifier(node.relation ?? '');
    if (parts.length === 3) {
      // The key encodes quote state.  `PUBLIC.EVENTS` and
      // `"Public"."Events"` are different Snowflake identities.
      const key = physicalRelationIdentity([parts[1], parts[2]].map((part) => part.quoted ? `"${part.value.replace(/"/g, '""')}"` : part.value).join('.'));
      const seen = candidates.get(key) ?? new Set<string>();
      const database = parts[0]!;
      seen.add(database.quoted ? `"${database.value.replace(/"/g, '""')}"` : database.value);
      candidates.set(key, seen);
      // Keep stored schema.table references working only when the exact-tail
      // provenance resolves to one database. The physical identity remains the
      // authoritative lookup; this alias is a compatibility convenience.
      legacyAliases.set(key, [parts[1], parts[2]].map((part) => part.value.toLowerCase()).join('.'));
    }
  }
  const out = new Map<string, string>();
  for (const [key, databases] of candidates) if (databases.size === 1) {
    const database = [...databases][0]!;
    out.set(key, database);
    const legacy = legacyAliases.get(key);
    if (legacy) out.set(legacy, database);
  }
  return out;
}

/** `schema.table` as the warehouse addresses it: with its database on Snowflake when provenance knows it; unchanged elsewhere. */
export function physicalRelationName(relation: string, databases: Map<string, string>, driver: string | undefined): string {
  if (driver?.toLowerCase() !== 'snowflake') return relation;
  const parts = parsePhysicalIdentifier(relation);
  if (parts.length !== 2) return relation;
  const database = databases.get(physicalRelationIdentity(relation))
    ?? databases.get(parts.map((part) => part.value.toLowerCase()).join('.'));
  return database ? `${database}.${relation}` : relation;
}

/** The wall-clock budget of the column probe per snapshot and connection; `ZLENS_ASK_COLUMN_PROBE_MS` overrides (default 12 s). */
/** How many relations one information_schema statement describes; more are read in further statements. */
const PROBE_BATCH_RELATIONS = 8;
/** How many of the tables chosen for a draft have their columns read: a routed area's 30 and the tables search added. */
const DRAFT_DESCRIBE_TABLES = 40;

export function columnProbeBudgetMs(env: NodeJS.ProcessEnv = process.env): number {
  const configured = Number(readEnv('ZLENS_ASK_COLUMN_PROBE_MS', env));
  return Number.isFinite(configured) && configured > 0 ? configured : 12_000;
}

export function relationsNeedingColumns(source: ReturnType<typeof buildVocabularySource>, max = 48): string[] {
  // A relation the warehouse has not described yet: no columns at all, or a
  // handful a cube or a binding happened to name (one exposed key does not
  // make "the team directory only exposes team_id" true — the relation has
  // its columns, the vocabulary just has not asked for them).
  const sparse = (relation: { columns: Array<{ name: string; dataType?: string }>; columnCompleteness?: string }) => relation.columnCompleteness !== 'complete' || relation.columns.length < 4 || relation.columns.some((column) => !column.dataType);
  return (source.relations ?? [])
    .filter((relation) => sparse(relation))
    .map((relation) => relation.binding ? physicalRelationText(relation.binding) : [relation.schema, relation.name].filter(Boolean).join('.'))
    .slice(0, max);
}

/**
 * Relation-first discovery.  A manifest-only project may have tens of
 * thousands of documented columns, but ordinary questions need a handful of
 * tables.  Score embedded column metadata too, which keeps the enterprise
 * catalog storage bound without making the columns invisible to retrieval.
 */
type RelevanceIndex = {
  relations: Array<{ name: string; words: Set<string>; tail: string; partial: number }>;
  semanticByTail: Map<string, Array<{ words: Set<string>; isTime: boolean }>>;
};
// The word sets of every relation and semantic entry, computed ONCE per base
// source (the source object is cached per snapshot and connection). Scoring
// per question is then an intersection with the question's few words. The
// first shape recomputed every description's words and walked every semantic
// entry for every relation on each question: 95 s on a 4,700-model project.
const relevanceIndexCache = new WeakMap<object, RelevanceIndex>();
const splitRelevanceIndexCache = new WeakMap<object, RelevanceIndex>();
const relevanceStem = (value: string) => {
  const lower = value.toLowerCase();
  if (lower.endsWith('ies') && lower.length > 4) return `${lower.slice(0, -3)}y`;
  if (lower.endsWith('ing') && lower.length > 5) return lower.slice(0, -3);
  if (lower.endsWith('ed') && lower.length > 4) return lower.slice(0, -2);
  if (lower.endsWith('s') && lower.length > 3 && !lower.endsWith('ss')) return lower.slice(0, -1);
  return lower;
};
const relevanceWords = (values: Array<string | undefined>, splitNames = false): Set<string> => {
  const words = new Set<string>();
  for (const text of values) {
    if (!text) continue;
    for (const word of text.toLowerCase().split(/[^a-z0-9_]+/)) {
      if (word.length > 2) words.add(relevanceStem(word));
      // COMPETITOR_C, PRIMARY_COMPETITOR: a column name is words joined by
      // underscores, and a question names the words, not the spelling.
      // The governed context keeps whole names (its cards, and the recorded
      // prompts, depend on the relations it hydrates); the SQL drafter splits.
      if (splitNames && word.includes('_')) for (const part of word.split('_')) if (part.length > 2) words.add(relevanceStem(part));
    }
  }
  return words;
};
const relevanceTail = (value: string | undefined) => {
  const parts = parsePhysicalIdentifier(value ?? '');
  if (parts.length === 0) return '';
  return parts.slice(-2).map((part) => `${part.quoted ? 'q' : 'u'}:${part.quoted ? part.value : part.value.toLowerCase()}`).join('.');
};
function relevanceIndexFor(source: ReturnType<typeof buildVocabularySource>, splitNames = false): RelevanceIndex {
  const cache = splitNames ? splitRelevanceIndexCache : relevanceIndexCache;
  const cached = cache.get(source);
  if (cached) return cached;
  type SemanticSource = NonNullable<VocabularySource['metrics']>[number]
    | NonNullable<VocabularySource['measures']>[number]
    | NonNullable<VocabularySource['dimensions']>[number]
    | NonNullable<VocabularySource['entities']>[number];
  const semanticEntries: SemanticSource[] = [...(source.metrics ?? []), ...(source.measures ?? []), ...(source.dimensions ?? []), ...(source.entities ?? [])];
  const semanticByTail = new Map<string, Array<{ words: Set<string>; isTime: boolean }>>();
  for (const entry of semanticEntries) {
    const physical = entry.physical?.relation;
    if (!physical) continue;
    const tail = relevanceTail(physical);
    const list = semanticByTail.get(tail) ?? [];
    list.push({
      words: relevanceWords([entry.name, 'label' in entry ? entry.label : undefined, entry.description, 'aliases' in entry ? entry.aliases?.join(' ') : undefined, entry.physical?.column], splitNames),
      isTime: ('isTime' in entry && Boolean(entry.isTime)) || ('dataType' in entry && /(?:date|time|timestamp)/i.test(entry.dataType ?? '')),
    });
    semanticByTail.set(tail, list);
  }
  const relations = (source.relations ?? []).map((relation) => {
    const name = relation.binding ? physicalRelationText(relation.binding) : [relation.schema, relation.name].filter(Boolean).join('.');
    return {
      name,
      // Large dbt manifests keep column data embedded on the relation rather
      // than as catalog objects; that relation-level lane is only for
      // selection: physical columns are still hydrated and validated before
      // an Ask run can use them.
      words: relevanceWords([relation.name, relation.schema, relation.description, ...relation.columns.flatMap((column) => [column.name, column.description]), ...(relation.embeddedColumns ?? []).flatMap((column) => [column.name, column.description])], splitNames),
      tail: relevanceTail(name),
      partial: relation.columnCompleteness !== 'complete' ? 1 : 0,
    };
  });
  const index = { relations, semanticByTail };
  cache.set(source, index);
  return index;
}

/**
 * Relation-first discovery.  A manifest-only project may have tens of
 * thousands of documented columns, but ordinary questions need a handful of
 * tables.  Score embedded column metadata too, which keeps the enterprise
 * catalog storage bound without making the columns invisible to retrieval.
 *
 * Compare distinct terms (a relation description repeated on every column
 * must not outrank the narrow fact table), then give the physical home of a
 * matching semantic field a bounded boost. The boost selects metadata to
 * inspect; it is never a binding or evidence that two fields compose.
 */
/**
 * THE WIDER LOOK. A draft over the tables first chosen found no field for
 * something the question asks: every relation in the source is searched for a
 * column whose name or description carries those words. Words the question,
 * the reading's open clauses or the conversation used weigh more than words
 * only the drafter's sentence used, so "competitor" outranks "primary".
 */
export function relationsWithColumnWords(
  source: Pick<VocabularySource, 'relations'>,
  words: string[],
  emphasis: string,
  exclude: string[],
  max = 3,
  /** What else is written about a table (its Modeling entity's context): a word found only there counts once, below any column match. */
  tableText: (relation: string) => string | undefined = () => undefined,
): string[] {
  const wanted = [...relevanceWords(words, true)];
  if (wanted.length === 0) return [];
  const emphasized = relevanceWords([emphasis], true);
  const excluded = new Set(exclude.map((name) => physicalRelationIdentity(name)));
  return (source.relations ?? [])
    .map((relation) => {
      const name = relation.binding ? physicalRelationText(relation.binding) : [relation.schema, relation.name].filter(Boolean).join('.');
      const columnWords = [...relation.columns, ...(relation.embeddedColumns ?? [])].map((column) => relevanceWords([column.name, column.description], true));
      const described = relevanceWords([relation.description, tableText(name)], true);
      let score = 0;
      for (const word of wanted) {
        if (columnWords.some((set) => set.has(word))) score += emphasized.has(word) ? 3 : 1;
        else if (described.has(word)) score += emphasized.has(word) ? 1 : 0.5;
      }
      return { name, score };
    })
    .filter((item) => item.score > 0 && !excluded.has(physicalRelationIdentity(item.name)))
    .sort((left, right) => right.score - left.score || left.name.localeCompare(right.name))
    .slice(0, max)
    .map((item) => item.name);
}

/**
 * Catalog hits (a documented column, a model) named as the relations the
 * request's projected source admits, in hit order. A hit whose relation is
 * outside the source is outside the envelope and is dropped.
 */
export function relationsFromCatalogHits(
  hits: Array<{ objectType: string; name: string; relation?: string }>,
  scoped: Pick<VocabularySource, 'relations'> | undefined,
  exclude: string[],
  max = 3,
): string[] {
  const tail = (value: string) => parsePhysicalIdentifier(value).slice(-2).map((part) => part.value.toLowerCase()).join('.');
  const admitted = new Map<string, string>();
  for (const relation of scoped?.relations ?? []) {
    const name = relation.binding ? physicalRelationText(relation.binding) : [relation.schema, relation.name].filter(Boolean).join('.');
    admitted.set(tail(name), name);
    if (!admitted.has(relation.name.toLowerCase())) admitted.set(relation.name.toLowerCase(), name);
  }
  const excluded = new Set(exclude.map((name) => physicalRelationIdentity(name)));
  const picked: string[] = [];
  for (const hit of hits) {
    const raw = hit.relation ?? (hit.objectType === 'dbt_column' ? undefined : hit.name);
    if (!raw) continue;
    const name = admitted.get(tail(raw)) ?? admitted.get(raw.toLowerCase());
    if (!name || excluded.has(physicalRelationIdentity(name)) || picked.includes(name)) continue;
    picked.push(name);
    if (picked.length >= max) break;
  }
  return picked;
}

/**
 * A RESTRICTION HAS TO REACH THE FACTS. A table can hold what a question asks
 * about only if it joins the tables the reading measures: it is one of them, or
 * it shares a key with one (same name, or <table>_id against that table's ID).
 * A table whose columns are not documented is not ruled out; the warehouse
 * description and the checks decide later.
 */
export function joinsAnyRelation(candidate: string, anchors: string[], columnsOf: (relation: string) => string[]): boolean {
  if (anchors.length === 0) return true;
  if (anchors.some((anchor) => physicalRelationIdentity(anchor) === physicalRelationIdentity(candidate))) return true;
  const candidateColumns = columnsOf(candidate);
  if (candidateColumns.length === 0) return true;
  return anchors.some((anchor) => {
    const anchorColumns = columnsOf(anchor);
    if (anchorColumns.length === 0) return true;
    return Boolean(sharedKeyPair(anchorColumns, candidateColumns, candidate) ?? sharedKeyPair(candidateColumns, anchorColumns, anchor));
  });
}

/**
 * AN APPROVED HINT ABOUT ONE THING STAYS WITH THAT THING. A hint that names a
 * specific value ("Capital One", a quoted code) is a correction for questions
 * about that value; it is not a rule for every question in its scope. A hint
 * naming no value applies as retrieved.
 */
/**
 * Whether text mentions a table name as words: `loss_reserve` is mentioned by
 * "loss reserve" and "loss reserves" as well as by its own spelling. Names
 * shorter than four letters are matched only as written.
 */
export function mentionsName(text: string, name: string): boolean {
  const lower = ` ${text.toLowerCase()} `;
  const plain = name.toLowerCase();
  if (lower.includes(` ${plain} `)) return true;
  if (plain.replace(/[^a-z]/g, '').length < 4) return false;
  const words = plain.split(/[_\s]+/).filter(Boolean).map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (words.length === 0) return false;
  return new RegExp(`(^|[^a-z0-9])${words.join('[\\s_-]+')}(e?s)?([^a-z0-9]|$)`).test(lower);
}

/**
 * Where a table name occurs in some text, matched as `mentionsName` matches it: each occurrence as a start and an end
 * in the text padded with one space each side. Used to let a longer table name win over a shorter one inside it.
 */
export function nameSpans(text: string, name: string): Array<[number, number]> {
  const lower = ` ${text.toLowerCase()} `;
  const plain = name.toLowerCase();
  const spans: Array<[number, number]> = [];
  if (!plain) return spans;
  for (let at = lower.indexOf(` ${plain} `); at >= 0; at = lower.indexOf(` ${plain} `, at + 1)) spans.push([at + 1, at + 1 + plain.length]);
  if (plain.replace(/[^a-z]/g, '').length < 4) return spans;
  const words = plain.split(/[_\s]+/).filter(Boolean).map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (words.length === 0) return spans;
  for (const match of lower.matchAll(new RegExp(`(^|[^a-z0-9])(${words.join('[\\s_-]+')}(?:e?s)?)(?=[^a-z0-9]|$)`, 'g'))) {
    const start = match.index! + match[1]!.length;
    spans.push([start, start + match[2]!.length]);
  }
  return spans;
}

const SKILL_WORD = /[a-z][a-z0-9]{2,}/g;
const SKILL_STOPWORDS = new Set(['the', 'and', 'for', 'with', 'what', 'which', 'each', 'all', 'are', 'from', 'that', 'this', 'how', 'many', 'much', 'our', 'have', 'has', 'jaffle', 'main', 'dev']);

/**
 * THE SKILLS AN AI-WRITTEN STATEMENT READS: at most two selected skills with
 * written guidance, ranked by the distinct words (and table names, split on
 * underscores) they share with the question and the chosen tables. A skill
 * that shares nothing is not shown.
 */
export function skillsForDraft(entries: VocabularyEntry[], text: string, max = 2): VocabularyEntry[] {
  const words = (value: string) => new Set((value.toLowerCase().replace(/[_."]/g, ' ').match(SKILL_WORD) ?? []).filter((word) => !SKILL_STOPWORDS.has(word)));
  const wanted = words(text);
  return entries
    .filter((entry) => entry.kind === 'skill' && Boolean(entry.skill?.guidance))
    .map((entry, index) => {
      const own = words(`${entry.name} ${entry.label ?? ''} ${entry.description ?? ''} ${entry.skill!.guidance}`);
      let shared = 0;
      for (const word of wanted) if (own.has(word)) shared += 1;
      return { entry, shared, index };
    })
    .filter((item) => item.shared > 0)
    .sort((a, b) => b.shared - a.shared || a.index - b.index)
    .slice(0, max)
    .map((item) => item.entry);
}

/**
 * THE CERTIFIED BLOCKS AN AI-WRITTEN STATEMENT READS. A certified block that
 * does not answer the question exactly is still how the team computes a
 * report near it: its joins, filters and definitions were approved. At most
 * two, ranked by the words they share with the question and its reading, and
 * by the chosen tables their SQL reads; a block that shares no word is not
 * shown, and a draft block never is.
 */
export function certifiedBlocksForDraft(entries: VocabularyEntry[], text: string, relations: string[], max = 2): VocabularyEntry[] {
  const words = (value: string) => new Set((value.toLowerCase().replace(/[_."]/g, ' ').match(SKILL_WORD) ?? []).filter((word) => !SKILL_STOPWORDS.has(word)));
  const tail = (relation: string) => tableName(relation).replace(/["`\[\]]/g, '').toLowerCase();
  const wanted = words(text);
  const chosen = new Set(relations.map(tail));
  return entries
    .filter((entry) => entry.kind === 'block' && entry.certified === true && Boolean(entry.sql))
    .map((entry, index) => {
      const own = words(`${entry.name} ${entry.label ?? ''} ${entry.description ?? ''} ${(entry.contract?.outputs ?? []).join(' ')}`);
      let shared = 0;
      for (const word of wanted) if (own.has(word)) shared += 1;
      const reads = new Set([...entry.sql!.matchAll(/\b(?:from|join)\s+((?:"[^"]+"|`[^`]+`|[A-Za-z_][\w$]*)(?:\.(?:"[^"]+"|`[^`]+`|[A-Za-z_][\w$]*)){0,2})/gi)].map((match) => tail(match[1]!)));
      let tables = 0;
      for (const name of reads) if (chosen.has(name)) tables += 1;
      return { entry, shared, tables, index };
    })
    .filter((item) => item.shared > 0 && (item.tables > 0 || item.shared >= 2))
    .sort((a, b) => (b.shared + b.tables) - (a.shared + a.tables) || a.index - b.index)
    .slice(0, max)
    .map((item) => item.entry);
}

/** A declared relationship two tables of an AI-written statement both carry the keys of. */
export type PreferredJoin = { name: string; certified: boolean; from: string; to: string; keys: Array<{ from: string; to: string }>; cardinality?: string };

/**
 * PREFERRED JOINS FOR AI-WRITTEN SQL. A relationship the team declared in
 * Domain Studio becomes a hint when two chosen tables carry its key columns.
 * A certified one is preferred; a draft is named as not validated. Neither is
 * a gate: the AI may join differently when the question needs it.
 *
 * A modeled relationship joins the two tables its entities are bound to and
 * no others (`tablesOf`; null when they can't be told). Two other chosen
 * tables that happen to carry its key columns are not it: naming them with
 * its certified name told the model a join was certified that no one made.
 */
export function preferredJoinHints(
  entries: VocabularyEntry[],
  relations: string[],
  columnsOf: (relation: string) => string[],
  tablesOf: (entry: VocabularyEntry) => { from: string; to: string } | null | undefined = () => undefined,
): PreferredJoin[] {
  const carries = (relation: string, name: string) => columnsOf(relation).some((column) => column.toLowerCase() === name.toLowerCase());
  const chosen = (table: string) => relations.find((relation) => sameTable(relation, table, 'tail'));
  return entries
    .filter((entry) => entry.kind === 'relationship' && Boolean(entry.relationship?.keys.length))
    .flatMap((entry) => {
      const keys = entry.relationship!.keys;
      const bound = tablesOf(entry);
      if (bound !== undefined) {
        const boundFrom = bound ? chosen(bound.from) : undefined;
        const boundTo = bound ? chosen(bound.to) : undefined;
        if (!boundFrom || !boundTo || boundFrom === boundTo) return [];
        // Written as before when the columns allow: the first chosen of the
        // two that carries the keys leads, so a pair already named right
        // reads the same in the prompt.
        const [first, second] = [boundFrom, boundTo].sort((a, b) => relations.indexOf(a) - relations.indexOf(b));
        const leads = [first!, second!].find((relation, index) => keys.every((key) => carries(relation, key.from)) && keys.every((key) => carries(index === 0 ? second! : first!, key.to)));
        const from = leads ?? boundFrom;
        const to = from === boundFrom ? boundTo : boundFrom;
        return [{ name: entry.name, certified: entry.joinAuthority === 'certified', from, to, keys, ...(entry.relationship!.cardinality ? { cardinality: entry.relationship!.cardinality } : {}) }];
      }
      const from = relations.find((relation) => keys.every((key) => carries(relation, key.from)));
      const to = relations.find((relation) => relation !== from && keys.every((key) => carries(relation, key.to)));
      return from && to ? [{ name: entry.name, certified: entry.joinAuthority === 'certified', from, to, keys, ...(entry.relationship!.cardinality ? { cardinality: entry.relationship!.cardinality } : {}) }] : [];
    })
    .slice(0, 4);
}

export function preferredJoinLine(hint: PreferredJoin): string {
  return `- preferred join (${hint.certified ? `certified in Domain Studio: ${hint.name}` : `declared, not validated: ${hint.name}`}): ${hint.keys.map((key) => `${hint.from}.${key.from} = ${hint.to}.${key.to}`).join(' AND ')}${hint.cardinality ? ` [${hint.cardinality}]` : ''}`;
}

/** Whether a statement joins on every key pair of a hint (either side of the equality). */
export function joinHintUsed(sql: string, keys: PreferredJoin['keys']): boolean {
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return keys.every((key) => new RegExp(`\\b${escape(key.from)}\\b"?\\s*=\\s*[\\w."]*\\b${escape(key.to)}\\b|\\b${escape(key.to)}\\b"?\\s*=\\s*[\\w."]*\\b${escape(key.from)}\\b`, 'i').test(sql));
}

export function hintsForQuestion<T extends { title?: string; guidance?: string; lesson?: { rule?: string } }>(hints: T[], question: string): T[] {
  const asked = ` ${question.toLowerCase().replace(/[^a-z0-9]+/g, ' ')} `;
  const mentioned = (value: string) => {
    const words = value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    return !words || asked.includes(` ${words} `);
  };
  return hints.filter((hint) => {
    const text = [hint.title, hint.guidance, hint.lesson?.rule].filter(Boolean).join('. ');
    // What makes a hint about ONE thing: a quoted literal it filters on
    // ('CAPITAL ONE') or a multi-word proper name (Capital One). A single
    // capitalised word (NetSuite, Revenue) is how sentences and systems are
    // written, not a member.
    const literals = [...text.matchAll(/'([^']{2,60})'|"([^"]{2,60})"/g)]
      .map((match) => (match[1] ?? match[2])!.replace(/%/g, '').trim())
      .filter((value) => /[a-z]{2}/i.test(value) && !/^(true|false|null)$/i.test(value));
    const names = [...text.matchAll(/(?<![.!?]\s)(?<!^)\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+)+)\b/g)].map((match) => match[1]!);
    return [...literals, ...names].every(mentioned);
  });
}

const MISSING_WORD_STOP = new Set(['column', 'columns', 'table', 'tables', 'relation', 'relations', 'field', 'fields', 'listed', 'available', 'such', 'that', 'this', 'which', 'with', 'from', 'there', 'none', 'into', 'filter', 'value', 'values', 'named', 'name', 'holds', 'hold', 'question', 'asked', 'data', 'these', 'those', 'what', 'where', 'records', 'record', 'cannot', 'answer', 'nothing', 'missing', 'only', 'contain', 'contains']);
/** The words of a decline and of the reading's open clauses that could name a column. */
export function missingFieldWords(text: string): string[] {
  return [...new Set(text.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length > 3 && !/^\d+$/.test(word) && !MISSING_WORD_STOP.has(word)))].slice(0, 10);
}

export function relevantRelationsForQuestion(
  source: ReturnType<typeof buildVocabularySource>,
  question: string,
  max = 3,
  options: { splitNames?: boolean } = {},
): string[] {
  const index = relevanceIndexFor(source, options.splitNames);
  const words = relevanceWords([question], options.splitNames);
  if (words.size === 0) return [];
  const requestsTime = [...words].some((word) => ['date', 'day', 'week', 'month', 'quarter', 'year', 'calendar', 'fiscal', 'period'].includes(word));
  const overlap = (set: Set<string>) => { let count = 0; for (const word of words) if (set.has(word)) count += 1; return count; };
  const scored = index.relations.map((relation) => {
    const matched = overlap(relation.words);
    // A requested time grain must hydrate the fact relation that owns a
    // compatible time field even when its manifest lists only keys. A direct
    // semantic-name hit is stronger than a repeated word in an unrelated
    // model's column descriptions.
    const semanticAffinity = (index.semanticByTail.get(relation.tail) ?? []).reduce((sum, entry) => sum + overlap(entry.words) * 12 + (requestsTime && entry.isTime ? 12 : 0), 0);
    return { name: relation.name, matched, semanticAffinity, score: matched * 10 + semanticAffinity + relation.partial };
  });
  // A question that matches nothing hydrates nothing: probing three
  // alphabetically-first partial relations costs warehouse round trips and
  // tells the interpreter nothing about this question.
  return scored
    .filter((item) => item.matched > 0 || item.semanticAffinity > 0)
    .sort((left, right) => right.score - left.score || left.name.localeCompare(right.name))
    .slice(0, max)
    .map((item) => item.name);
}

/** Request-local extension used by both the drafter and SQL validator. */
export function runtimeSchemaForVocabulary(vocabulary: VocabularyIndex): RuntimeSchemaTable[] {
  return vocabulary.entries
    .filter((entry) => entry.kind === 'relation')
    .map((entry) => {
      const binding = entry.physical?.binding;
      const logical = entry.model ?? entry.name;
      const relation = binding ? physicalRelationText(binding) : logical;
      const columns = columnsForPhysicalEntry(vocabulary, entry);
      return {
        relation,
        ...(binding?.database ? { catalogOrDatabase: binding.database.value } : {}),
        ...(binding?.schema ? { schema: binding.schema.value } : {}),
        name: binding?.table.value ?? entry.name,
        ...(binding?.executionTargetFingerprint ? { executionTargetFingerprint: binding.executionTargetFingerprint } : {}),
        ...(entry.description ? { description: entry.description } : {}),
        columns,
        source: binding?.source ?? 'vocabulary relation',
        columnCompleteness: binding?.columnCompleteness === 'unknown' ? 'partial' : binding?.columnCompleteness ?? 'partial',
      };
    });
}

function entryPhysicalRelation(entry: VocabularyEntry | undefined): string | undefined {
  if (!entry) return undefined;
  return entry.physical?.binding ? physicalRelationText(entry.physical.binding) : entry.physical?.relation ?? (entry.kind === 'relation' ? entry.model ?? entry.name : undefined);
}

/** Exact physical identity whenever a binding exists; legacy unbound entries
 * retain their one stored relation identity. This is intentionally not the
 * logical schema.table alias used to keep old references readable. */
function physicalEntryIdentity(entry: VocabularyEntry | undefined): string | undefined {
  const relation = entryPhysicalRelation(entry);
  return relation ? physicalRelationIdentity(relation) : undefined;
}

function samePhysicalEntry(left: VocabularyEntry | undefined, right: VocabularyEntry | undefined): boolean {
  const leftIdentity = physicalEntryIdentity(left);
  const rightIdentity = physicalEntryIdentity(right);
  return Boolean(leftIdentity && rightIdentity && leftIdentity === rightIdentity);
}

/** The one column admission path for runtime validation and draft cards. */
export function columnsForPhysicalEntry(vocabulary: VocabularyIndex, relation: VocabularyEntry | undefined): Array<{ name: string; type?: string; description?: string }> {
  return vocabulary.entries
    // A logical dbt name is a compatibility alias, not a physical join key.
    // Two Snowflake databases may both expose PUBLIC.EVENTS; columns admitted
    // for DB_A must never appear in DB_B's draft/validator card.
    .filter((candidate) => candidate.kind === 'column' && samePhysicalEntry(candidate, relation))
    .map((column) => ({ name: column.physical?.column ?? column.name, ...(column.dataType ? { type: column.dataType } : {}), ...(column.description ? { description: column.description } : {}) }));
}

/**
 * GROUND MEMBER LITERALS. A question says "Ryan byrd"; the warehouse holds
 * "Ryan Byrd". The relational tier compares case-insensitively, the semantic
 * compilers do not, so the literal is looked up once, on columns the project
 * explicitly allowlists, and replaced by the stored value. One stored value
 * is a correction; several are left to the query; none is recorded so the
 * reader learns the member is absent rather than seeing an empty aggregate.
 */
export async function groundIntentLiterals(
  intent: AnalyticalIntentV1,
  vocabulary: VocabularyIndex,
  connection: ConnectionConfig,
  deps: Pick<AskPipelineHostDeps, 'literalProbeAllowed' | 'probeLiteral' | 'probeLabelKeys'>,
): Promise<{ intent: AnalyticalIntentV1; notes: string[] }> {
  const notes: string[] = [];
  const ground = async <T extends { ref: string; op: string; values: unknown[] }>(predicate: T): Promise<T> => {
    if (!(predicate.op === 'eq' || predicate.op === 'in') || !predicate.values.some((value) => typeof value === 'string')) return predicate;
    const entry = vocabulary.get(predicate.ref);
    const relation = entryPhysicalRelation(entry);
    const column = entry?.physical?.column;
    if (!relation || !column || !deps.literalProbeAllowed!(relation, column)) return predicate;
    const values: unknown[] = [];
    for (const value of predicate.values) {
      if (typeof value !== 'string' || !value.trim()) { values.push(value); continue; }
      let stored: string[];
      try { stored = await deps.probeLiteral!(relation, column, value, connection); } catch (error) { notes.push(`${column}: probe failed (${error instanceof Error ? error.message : String(error)})`); values.push(value); continue; }
      if (stored.length === 1 && stored[0] !== value) { notes.push(`${column}: ${JSON.stringify(value)} is stored as ${JSON.stringify(stored[0])}`); values.push(stored[0]); }
      else if (stored.length === 0) { notes.push(`${column}: no stored value matches ${JSON.stringify(value)}`); values.push(value); }
      else values.push(value);
    }
    return { ...predicate, values };
  };
  const filters = [] as AnalyticalIntentV1['filters'];
  for (const predicate of intent.filters) filters.push(await ground(predicate));
  const measures = [] as AnalyticalIntentV1['measures'];
  for (const measure of intent.measures) {
    if (!measure.scope?.length) { measures.push(measure); continue; }
    const scope = [] as NonNullable<AnalyticalIntentV1['measures'][number]['scope']>;
    for (const predicate of measure.scope) scope.push(await ground(predicate));
    measures.push({ ...measure, scope });
  }
  let next: AnalyticalIntentV1 = { ...intent, filters, measures };
  // IDENTITY. A singular label ("Ryan Byrd") can name several members. The
  // keys behind the label are looked up on the same allowlist; several keys
  // make the answer one row per member, keyed, with the label displayed,
  // never one merged number.
  if (deps.probeLabelKeys) {
    for (const predicate of next.filters) {
      if (!(predicate.op === 'eq' || predicate.op === 'in') || predicate.values.length !== 1 || typeof predicate.values[0] !== 'string') continue;
      const entry = vocabulary.get(predicate.ref);
      const relation = entryPhysicalRelation(entry);
      const column = entry?.physical?.column;
      if (!entry || !relation || !column || !entry.roles.includes('label') || !deps.literalProbeAllowed!(relation, column)) continue;
      const owner = vocabulary.entries.find((candidate) => candidate.kind === 'entity' && candidate.model === entry.model && candidate.entityType === 'primary' && entryPhysicalRelation(candidate) === relation && candidate.physical?.column);
      if (!owner?.physical?.column) continue;
      let members: Array<{ key: string; label: string }>;
      try { members = await deps.probeLabelKeys(relation, owner.physical.column, column, predicate.values[0], connection); } catch (error) { notes.push(`${column}: key probe failed (${error instanceof Error ? error.message : String(error)})`); continue; }
      const keys = [...new Set(members.map((member) => member.key))];
      if (keys.length <= 1) { if (keys.length === 1) notes.push(`identity: ${JSON.stringify(predicate.values[0])} identifies one ${owner.name}`); continue; }
      const keyed = next.groupBy.some((group) => group.ref === owner.ref);
      next = {
        ...next,
        groupBy: keyed ? next.groupBy : [{ ref: owner.ref, role: 'key' }, ...next.groupBy],
        display: next.display.includes(predicate.ref) ? next.display : [...next.display, predicate.ref],
        expectedShape: next.expectedShape === 'scalar' || next.expectedShape === 'comparison' || next.expectedShape === 'lookup' ? 'grouped' : next.expectedShape,
        provenance: { ...next.provenance, [owner.ref]: next.provenance[owner.ref] ?? `host:${keys.length} ${owner.name}s share ${JSON.stringify(predicate.values[0])}; one row per ${owner.name}` },
      };
      notes.push(`identity: ${keys.length} ${owner.name}s share the name ${JSON.stringify(predicate.values[0])}; one row per ${owner.name}, keyed by ${owner.physical.column}`);
    }
  }
  return { intent: next, notes };
}

/** Value probes are tool calls in the physical trace: one `search_values` span each, fingerprints only. */
export function tracedProbes(deps: Pick<AskPipelineHostDeps, 'literalProbeAllowed' | 'probeLiteral' | 'probeLabelKeys' | 'traceExecution'>, request: AgentRunRequest): Pick<AskPipelineHostDeps, 'literalProbeAllowed' | 'probeLiteral' | 'probeLabelKeys'> {
  if (!deps.traceExecution) return deps;
  const traced = async <T>(input: string, work: () => Promise<T>): Promise<T> => {
    const span = deps.traceExecution!(request, { name: 'tool.call', toolKind: 'search_values', inputFingerprint: fingerprintText(input) });
    try { const value = await work(); span?.finish('ok'); return value; } catch (error) { span?.finish('error', { safeErrorCode: 'probe_failure' }); throw error; }
  };
  return {
    literalProbeAllowed: deps.literalProbeAllowed,
    ...(deps.probeLiteral ? { probeLiteral: (relation, column, value, connection) => traced(`${relation}.${column}=${value}`, () => deps.probeLiteral!(relation, column, value, connection)) } : {}),
    ...(deps.probeLabelKeys ? { probeLabelKeys: (relation, key, label, value, connection) => traced(`${relation}.${key}/${label}=${value}`, () => deps.probeLabelKeys!(relation, key, label, value, connection)) } : {}),
  };
}

/**
 * Join paths over the relationships the team declared in Domain Studio.
 * Each relationship names two modeling entities bound to dbt models, with
 * the key pairs; a breadth-first walk over the undirected graph finds the
 * shortest declared path between two physical relations. Deprecated or
 * rejected relationships never join; a draft one does, and the proof says so.
 */
/**
 * JOIN AUTHORITY (REL-002, amendment A-003). Two graphs over the declared
 * relationships: the AUTHORIZED one, whose edges pass the complete executable
 * invariant (`assessAnalyticalRelationship`: certified, fresh proof, safe
 * fanout, cross-domain chain), and the DECLARED-UNPROVEN one, whose edges are
 * offers — a draft says a join exists, and the host may prove or refuse it,
 * never take it on the author's word. Each authorized step carries its
 * authority so the receipt can name it.
 */
export interface ModelingJoinGraph {
  path(fromRelation: string, toRelation: string): RelationalJoinStep[] | undefined;
  unproven(fromRelation: string, toRelation: string): UnprovenJoin[];
  /** Every domain a relation is bound to through a modeled entity; empty when none. */
  domainsOf(relation: string): string[];
  /** The declared relationship between two relations, when exactly one exists, for a proof to honour its keys and direction. */
  declared(fromRelation: string, toRelation: string): { id: string; keys: Array<{ from: string; to: string }>; cardinality: string; fanout: string; reversed: boolean } | undefined;
  hasDomains: boolean;
}

export function modelingJoinGraph(manifest: DQLManifest | undefined, quoteRelation: (relation: string) => string): ModelingJoinGraph {
  const modeling = manifest?.modeling;
  const empty: ModelingJoinGraph = { path: () => undefined, unproven: () => [], domainsOf: () => [], declared: () => undefined, hasDomains: false };
  if (!modeling) return empty;
  const relationOfEntity = new Map<string, string>();
  const domainsOfRelation = new Map<string, Set<string>>();
  for (const entity of Object.values(modeling.entities ?? {})) {
    const relation = normalizeRelationName(manifest?.dbtProvenance?.nodes[entity.dbtUniqueId]?.relation);
    if (!relation) continue;
    for (const key of [entity.id, entity.localId, entity.qualifiedId]) if (key) relationOfEntity.set(key, relation);
    if (entity.domain) { if (!domainsOfRelation.has(relation)) domainsOfRelation.set(relation, new Set()); domainsOfRelation.get(relation)!.add(entity.domain); }
  }
  const authorized = new Map<string, Array<{ relation: string; on: string; authority: JoinAuthorityV1 }>>();
  const declared = new Map<string, Array<{ id: string; keys: Array<{ from: string; to: string }>; cardinality: string; fanout: string; status: string; reason: string; reversed: boolean }>>();
  const addAuthorized = (from: string, to: string, on: string, authority: JoinAuthorityV1) => {
    if (!authorized.has(from)) authorized.set(from, []);
    authorized.get(from)!.push({ relation: to, on, authority });
  };
  const addDeclared = (from: string, to: string, edge: { id: string; keys: Array<{ from: string; to: string }>; cardinality: string; fanout: string; status: string; reason: string; reversed: boolean }) => {
    const key = `${from}->${to}`;
    if (!declared.has(key)) declared.set(key, []);
    declared.get(key)!.push(edge);
  };
  const hasDomains = Object.keys(modeling.packages ?? {}).length > 0;
  for (const relationship of Object.values(modeling.relationships ?? {})) {
    if (relationship.status === 'deprecated') continue;
    const from = relationOfEntity.get(relationship.from);
    const to = relationOfEntity.get(relationship.to);
    if (!from || !to || from === to || relationship.keys.length === 0) continue;
    const decision = assessAnalyticalRelationship(relationship, manifest);
    const on = relationship.keys.map((key) => `${quoteRelation(from)}.${key.from} = ${quoteRelation(to)}.${key.to}`).join(' AND ');
    if (decision.executable) {
      const fromDomains = [...(domainsOfRelation.get(from) ?? [])];
      const toDomains = [...(domainsOfRelation.get(to) ?? [])];
      const crossDomain = Boolean(relationship.crossDomain) || (fromDomains.length > 0 && toDomains.length > 0 && !fromDomains.some((domain) => toDomains.includes(domain)));
      const authority: JoinAuthorityV1 = {
        version: 1, from, to, keys: relationship.keys, source: 'dql_relationship', relationshipId: relationship.qualifiedId ?? relationship.id, authority: 'certified',
        scope: crossDomain ? 'cross_domain_certified' : hasDomains ? 'within_domain' : 'no_domains', domains: { from: fromDomains, to: toDomains },
        ...(relationship.validation ? { evidence: relationship.validation } : {}),
      };
      addAuthorized(from, to, on, authority);
      addAuthorized(to, from, on, { ...authority, from: to, to: from, keys: relationship.keys.map((key) => ({ from: key.to, to: key.from })), domains: { from: toDomains, to: fromDomains } });
    } else {
      const edge = { id: relationship.qualifiedId ?? relationship.id, keys: relationship.keys, cardinality: relationship.cardinality, fanout: relationship.fanout, status: relationship.status, reason: decision.message, reversed: false };
      addDeclared(from, to, edge);
      addDeclared(to, from, { ...edge, keys: relationship.keys.map((key) => ({ from: key.to, to: key.from })), reversed: true });
    }
  }
  return {
    hasDomains,
    domainsOf: (relation) => [...(domainsOfRelation.get(relation) ?? [])],
    declared: (fromRelation, toRelation) => {
      const edges = declared.get(`${fromRelation}->${toRelation}`) ?? [];
      return edges.length === 1 ? edges[0] : undefined;
    },
    unproven: (fromRelation, toRelation) => (declared.get(`${fromRelation}->${toRelation}`) ?? []).map((edge) => ({ relationshipId: edge.id, from: fromRelation, to: toRelation, keys: edge.keys, status: edge.status, cardinality: edge.cardinality, fanout: edge.fanout, reason: edge.reason })),
    path: (fromRelation, toRelation) => {
      if (fromRelation === toRelation) return [];
      const previous = new Map<string, { relation: string; on: string; authority: JoinAuthorityV1 }>();
      const queue = [fromRelation];
      const seen = new Set([fromRelation]);
      while (queue.length) {
        const current = queue.shift()!;
        for (const edge of authorized.get(current) ?? []) {
          if (seen.has(edge.relation)) continue;
          seen.add(edge.relation);
          previous.set(edge.relation, { relation: current, on: edge.on, authority: edge.authority });
          if (edge.relation === toRelation) {
            const steps: RelationalJoinStep[] = [];
            for (let at = toRelation; at !== fromRelation;) {
              const step = previous.get(at)!;
              steps.unshift({ relation: at, on: step.on, authority: step.authority });
              at = step.relation;
            }
            return steps;
          }
          queue.push(edge.relation);
        }
      }
      return undefined;
    },
  };
}

/**
 * DOMAIN BOUNDARIES DECIDE BEFORE ANY PROBE (A-003). A project with no
 * domains may prove a join anywhere; two relations bound to one domain may be
 * proven within it; an endpoint nobody modeled, or one bound to several
 * domains, is a modeling gap; endpoints in different domains need the
 * governed interface chain and are never probed. Missing domain information
 * never widens eligibility.
 */
export function joinScopeDecision(
  fromRelation: string,
  toRelation: string,
  fromDomains: string[],
  toDomains: string[],
  hasDomains: boolean,
): { scope: JoinAuthorityV1['scope'] } | { refusal: PreparedRefusal } {
  if (!hasDomains) return { scope: 'no_domains' };
  if (fromDomains.length === 1 && toDomains.length === 1 && fromDomains[0] === toDomains[0]) return { scope: 'within_domain' };
  if (fromDomains.length === 0 || toDomains.length === 0 || fromDomains.length > 1 || toDomains.length > 1) {
    const which = [fromDomains.length !== 1 ? fromRelation : '', toDomains.length !== 1 ? toRelation : ''].filter(Boolean).join(' and ');
    return { refusal: { tier: 'relational', code: 'relationship_domain_unknown', message: `no certified relationship reaches ${toRelation} from ${fromRelation}, and ${which} ${which.includes(' and ') ? 'are' : 'is'} not bound to exactly one domain, so the warehouse was not asked to prove one; bind the relation to an entity in one domain, or declare and validate the relationship in Domain Studio`, repairable: false, relations: [fromRelation, toRelation] } };
  }
  return { refusal: { tier: 'relational', code: 'join_requires_domain_contract', message: `${fromRelation} (${fromDomains[0]}) and ${toRelation} (${toDomains[0]}) belong to different domains: a join across them needs a certified export from ${toDomains[0]}, a matching import in ${fromDomains[0]} with an allowed purpose, and a certified relationship; the warehouse is not asked to prove a cross-domain join`, repairable: false, relations: [fromRelation, toRelation] } };
}

/**
 * What a pinned envelope owns physically, and what each import carries: the
 * pinned domain with its ancestors and descendants, plus, per import
 * provider, the relations of the entities its matching exports name.
 */
/** The coverage evaluations of a receipt: UNSATISFIED words (a restriction the reading did not apply) warn; UNCERTAIN words (a lexical miss) inform. Neither is a passed check. */
/**
 * WHY A SEMANTIC ANSWER MAY NOT BE LABELLED GOVERNED. A question word the
 * reading left unused that names a thing, a field or a business term
 * ("premium" in "the total amount of premium", with a premium table on the
 * map), or a restriction the reading did not apply, means the governed
 * definitions answered a question near the one asked; so does a requested
 * identity label the answer could not carry. A word that names only a measure
 * is a choice between measures ("revenue including tax" is the order total, not
 * the pre-tax revenue metric), and the listed-facets check compares words
 * only, so neither decides the label.
 */
export function governedCoverageDoubt(receipt: Pick<PipelineReceipt, 'coverage' | 'unmet'>): { reasons: string[] } {
  const measureKinds = new Set(['metric', 'measure']);
  const words = (receipt.coverage ?? []).filter((item) => item.state === 'unsatisfied' || (item.names ?? []).some((kind) => !measureKinds.has(kind))).map((item) => `"${item.word}"`);
  const labels = (receipt.unmet ?? []).filter((unmet) => unmet.obligation === 'display_label').map((unmet) => unmet.message);
  return { reasons: [...words, ...labels] };
}

/**
 * The answer payload, the durable run and the UI badge carry ONE effective
 * trust decision. Route provenance (route, sourceTier, resolvedRoute) still
 * says where the answer came from when coverage downgrades a semantic
 * result, but no trust field may go on calling that result governed.
 */
export function effectiveAnsweredTrust(input: {
  certified: boolean;
  reviewRequired: boolean;
  coverageDoubt: boolean;
}): {
  trustState: 'certified' | 'governed' | 'review_required';
  certification: 'certified' | 'governed' | 'review_required';
  reviewStatus: 'certified' | 'governed' | 'review_required';
  stopReason: 'certified_answer_found' | 'governed_semantic_answer' | 'generated_review_required';
} {
  if (input.certified) return { trustState: 'certified', certification: 'certified', reviewStatus: 'certified', stopReason: 'certified_answer_found' };
  if (input.reviewRequired || input.coverageDoubt) return { trustState: 'review_required', certification: 'review_required', reviewStatus: 'review_required', stopReason: 'generated_review_required' };
  return { trustState: 'governed', certification: 'governed', reviewStatus: 'governed', stopReason: 'governed_semantic_answer' };
}

/**
 * FROM METRICS MEANS CERTIFIED JOINS. A semantic compile's joins (the native
 * engine's own, or for MetricFlow and dbt Cloud the native composer's join
 * path for the same request) are checked against the DQL relationships the
 * way `resolve_analytical_path` checks them; a draft or unmodeled join makes
 * the answer review-required. A compile with no join path at all is not
 * judged here.
 */
export function withJoinTrust(compiled: SemanticCompileOutput, manifest: DQLManifest | undefined): SemanticCompileOutput {
  if (!compiled.joinPath) return compiled;
  const joins = assessSemanticJoinTrust(compiled.joinPath, manifest);
  return { ...compiled, joinTrust: { certified: joins.certified, ...(joins.caveat ? { caveat: joins.caveat } : {}) } };
}

/**
 * A governed answer that read a table with AI-drafted words says so too. The
 * words may have steered which field the reading chose; they change no trust.
 */
export function withDraftedWords(compiled: SemanticCompileOutput, manifest: DQLManifest | undefined, projectRoot: string | undefined): SemanticCompileOutput {
  const read = ` ${compiled.sql.toLowerCase().replace(/["`[\]]/g, '')} `;
  const drafted = draftedMeaningRelations(manifest, projectRoot)
    .filter((relation) => new RegExp(`[^a-z0-9_]${relation.split('.').slice(-2).join('.').toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^a-z0-9_]`).test(read))
    .map((relation) => relation.split('.').slice(-2).join('.'));
  return drafted.length ? { ...compiled, wordsCaveat: `used AI-drafted descriptions of ${drafted.join(', ')}, which nobody has reviewed` } : compiled;
}

/**
 * The answer card's title, from the ONE trust decision and the source of the
 * figures. A certified block served as evidence is never headed "certified"
 * unless the run is, and nothing but SQL the AI wrote is headed AI-drafted:
 * the heading, the card, the run and the badge must say the same thing.
 */
export function answeredArtifactTitle(
  trustState: 'certified' | 'governed' | 'review_required',
  source: 'certified_block' | 'block_as_evidence' | 'governed_definitions' | 'ai_sql',
): string {
  // ONE TRUST VOCABULARY (new-user test V12): Certified, From Metrics, AI-generated; the source, when it adds
  // something, after a dot.
  if (trustState === 'certified') return 'Certified answer';
  if (source === 'ai_sql') return 'AI-generated answer';
  if (source === 'block_as_evidence') return trustState === 'governed' ? 'Answer from Metrics · via a certified saved query' : 'AI-generated answer · via a certified saved query';
  return trustState === 'governed' ? 'Answer from Metrics' : 'AI-generated answer · from Metrics definitions';
}

export function coverageEvaluations(receipt: Pick<PipelineReceipt, 'uncovered' | 'coverage'>): Array<{ id: string; label: string; passed: boolean; severity: 'warning' | 'info'; message: string }> {
  if (!receipt.uncovered?.length) return [];
  const states = new Map((receipt.coverage ?? []).map((item) => [item.word, item.state]));
  const unsatisfied = receipt.uncovered.filter((word) => states.get(word) === 'unsatisfied');
  const uncertain = receipt.uncovered.filter((word) => states.get(word) !== 'unsatisfied');
  const quoted = (words: string[]) => words.map((word) => `"${word}"`).join(', ');
  return [
    ...(unsatisfied.length ? [{ id: 'pipeline-coverage', label: 'Question coverage', passed: false, severity: 'warning' as const, message: `The question restricts on ${quoted(unsatisfied)}, which this reading does not apply. Say the condition explicitly, or name the field it lives on.` }] : []),
    ...(uncertain.length ? [{ id: 'pipeline-coverage-uncertain', label: 'Question coverage', passed: false, severity: 'info' as const, message: `The question mentioned ${quoted(uncertain)}; this reading uses no field of that name, though it may cover it under another. If it was a condition or an output, say so explicitly.` }] : []),
  ];
}

const SCOPE_WORD_STOPWORDS = new Set(['what', 'which', 'show', 'give', 'list', 'have', 'with', 'from', 'that', 'this', 'each', 'many', 'much', 'total', 'both', 'need', 'please', 'could', 'would', 'should', 'about', 'their', 'there', 'than', 'then', 'into', 'over', 'using', 'calendar', 'season', 'year', 'top', 'five', 'rows', 'row', 'count', 'name', 'names', 'label', 'key', 'directory', 'facts', 'fact', 'table', 'column', 'dimension', 'defined', 'expected', 'specific', 'used', 'instead', 'grouping', 'vocabulary', 'exposes', 'only', 'more', 'than', 'one', 'way', 'read', 'governed', 'query', 'run', 'because', 'nearest']);

/**
 * Words of a question (or of the gap that answered it) that name an object
 * the whole inventory holds but this envelope does not — by exact name, and
 * only objects with a known owner. The explanation names the owner and what
 * admits it; nothing outside the scope is read.
 */
export function explainOutOfScopeWords(text: string, inventory: VocabularyIndex, scoped: VocabularyIndex, envelope: Pick<DomainContextEnvelope, 'activeDomain' | 'purpose'>): { message: string; refs: Array<{ ref: string; domain?: string }> } | undefined {
  const refs = new Map<string, { ref: string; domain?: string; word: string }>();
  for (const word of new Set(text.toLowerCase().match(/[a-z][a-z0-9_]{3,}/g) ?? [])) {
    if (SCOPE_WORD_STOPWORDS.has(word)) continue;
    for (const hit of inventory.lookup(word, { limit: 4, minScore: 0.97 })) {
      if (hit.matchedOn !== 'name' && hit.matchedOn !== 'alias') continue;
      if (scoped.get(hit.entry.ref)) continue; // in scope: not this explanation's business
      const entry = hit.entry;
      const relation = entry.physical?.relation ?? (entry.kind === 'column' ? entry.ref.slice(entry.ref.indexOf(':') + 1).split('.').slice(0, -1).join('.') : entry.kind === 'relation' ? entry.model : undefined);
      const owner = entry.domain ?? (relation ? inventory.get(`relation:${relation}`)?.domain : undefined);
      if (!owner || owner === envelope.activeDomain) continue;
      if (!refs.has(entry.ref)) refs.set(entry.ref, { ref: entry.ref, domain: owner, word });
      if (refs.size >= 3) break;
    }
    if (refs.size >= 3) break;
  }
  if (refs.size === 0) return undefined;
  const where = envelope.activeDomain ? `the ${envelope.activeDomain} scope${envelope.purpose ? ` for purpose ${envelope.purpose}` : ' (no purpose given)'}` : 'this scope';
  const named = [...refs.values()].map((item) => `"${item.word}" (${item.ref}, owned by ${item.domain})`).join(', ');
  return { message: `${named} ${refs.size === 1 ? 'is' : 'are'} modeled in the project but not in ${where}: ask with a purpose whose import carries it, or declare the import in Domain Studio. Nothing outside the scope was read.`, refs: [...refs.values()].map(({ ref, domain }) => ({ ref, ...(domain ? { domain } : {}) })) };
}

/**
 * A ref the interpreter named that the whole inventory holds but this
 * envelope does not: the explanation names the owning domain and what would
 * admit it (a purpose whose import carries it, or a declared import) — and
 * never the object's data. Returns nothing when the ref is truly unknown.
 */
export function explainOutOfScope(problems: Array<{ path: string; message: string }>, inventory: VocabularyIndex, envelope: Pick<DomainContextEnvelope, 'activeDomain' | 'purpose'>): { message: string; refs: Array<{ ref: string; domain?: string }> } | undefined {
  const refs: Array<{ ref: string; domain?: string }> = [];
  for (const problem of problems) {
    const match = /^(\S+) is not in the vocabulary/.exec(problem.message);
    if (!match) continue;
    const ref = match[1]!;
    // The model may spell an entry the inventory holds with the wrong kind and
    // a schema in front (`column:TRANSFORMED.team_directory.city` for
    // `dimension:team_directory.city`). Drop the kind, then try shorter dotted
    // tails down to two parts; a bare field name alone is never guessed.
    const suffixMatch = (): VocabularyEntry | undefined => {
      const path = ref.replace(/^[a-z_]+:/i, '').split('.');
      for (let start = 0; path.length - start >= 2; start += 1) {
        const found = inventory.resolve(path.slice(start).join('.'));
        if (found) return found;
      }
      return undefined;
    };
    const entry = inventory.get(ref) ?? inventory.resolve(ref) ?? suffixMatch();
    if (!entry) continue;
    const relation = entry.physical?.relation ?? (entry.kind === 'column' ? ref.slice(ref.indexOf(':') + 1).split('.').slice(0, -1).join('.') : undefined);
    const owner = entry.domain ?? (relation ? inventory.get(`relation:${relation}`)?.domain : undefined);
    refs.push({ ref, ...(owner ? { domain: owner } : {}) });
  }
  if (!refs.length) return undefined;
  const where = envelope.activeDomain ? `the ${envelope.activeDomain} scope${envelope.purpose ? ` for purpose ${envelope.purpose}` : ' (no purpose given)'}` : 'this scope';
  const named = refs.map((item) => `${item.ref}${item.domain ? ` (owned by ${item.domain})` : ''}`).join(', ');
  return { message: `${named} ${refs.length === 1 ? 'is' : 'are'} modeled in the project but not in ${where}: ask with a purpose whose import carries it, or declare the import in Domain Studio. Nothing outside the scope was read.`, refs };
}

/**
 * The projected vocabulary is a function of the base source AND of the whole
 * envelope selection. The purpose chooses which exports are imported, and a
 * different export is different physical context; a key that ignored it
 * served the previous purpose's provider relations to the next request.
 */
export function vocabularyViewKey(baseKey: string, envelope: Pick<DomainContextEnvelope, 'activeDomain' | 'purpose' | 'modelAreaId' | 'allowedImports' | 'descendants'>, pack: Pick<LocalContextPack, 'skills' | 'appliedHints' | 'eligible' | 'domainBriefing'>): string {
  const skillRefs = pack.skills.map((skill) => skill.qualifiedId ?? skill.id).sort().join(',');
  const hintIds = pack.appliedHints.map((hint) => hint.hintId).sort().join(',');
  const imports = envelope.allowedImports.map((item) => `${item.providerDomain}:${item.exportRef}@${item.purpose}`).sort().join(',');
  return [baseKey, pack.eligible?.fingerprint ?? 'ranked', skillRefs, hintIds, pack.domainBriefing?.domainId ?? '', envelope.activeDomain ?? '', envelope.purpose ?? '', envelope.modelAreaId ?? '', (envelope.descendants ?? []).join(','), imports].join('|');
}

export function projectionScopeFor(envelope: DomainContextEnvelope, manifest: DQLManifest | undefined): ProjectionScope | undefined {
  if (!envelope.activeDomain) return undefined;
  const own = [envelope.activeDomain, ...envelope.ancestors, ...(envelope.descendants ?? [])];
  const entities = manifest?.modeling?.entities ?? {};
  const relationOf = (entityRef: string, domain: string): string | undefined => {
    const entity = entities[entityRef] ?? Object.values(entities).find((item) => item.domain === domain && (item.localId === entityRef || item.id === entityRef || item.qualifiedId === entityRef));
    return entity ? normalizeRelationName(manifest?.dbtProvenance?.nodes[entity.dbtUniqueId]?.relation) : undefined;
  };
  const imports = envelope.allowedImports.map((item) => {
    const relations = Object.values(manifest?.modeling?.interfaces?.exports ?? {})
      .filter((exported) => exported.domain === item.providerDomain && [`${exported.domain}.${exported.localId}@${exported.version}`, `${exported.domain}.${exported.localId}`, exported.qualifiedId, exported.id].includes(item.exportRef))
      .flatMap((exported) => exported.entity ? [relationOf(exported.entity, exported.domain)] : [])
      .filter((relation): relation is string => Boolean(relation));
    return { providerDomain: item.providerDomain, relations };
  });
  return { own, imports };
}

/** Compatibility: the authorized path function alone. */
export function modelingJoinPaths(manifest: DQLManifest | undefined, quoteRelation: (relation: string) => string): (fromRelation: string, toRelation: string) => RelationalJoinStep[] | undefined {
  return modelingJoinGraph(manifest, quoteRelation).path;
}

/** Date cells become ISO instants so every consumer reads one calendar value. */
export function normalizeExecutedRow(row: Record<string, unknown>): Record<string, unknown> {
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (value instanceof Date) {
      out[key] = Number.isFinite(value.getTime()) ? value.toISOString() : null;
      changed = true;
    } else out[key] = value;
  }
  return changed ? out : row;
}

type AskRouteContext = Parameters<AgentRouteExecutor>[0];
type AskEmittedRoute = Parameters<AskRouteContext['emit']>[0]['route'];
type AskPipelineRunInput = Parameters<typeof runAskPipeline>[0];

/** What one pipeline run keeps for its own receipt: drafting calls, checks and host steps. */
interface AskRunState {
  draftDispatches: Array<{ purpose: string; ms: number; reply?: string; promptChars?: number; at?: number; attempt?: number; /** Certified blocks the drafter was given as the team's approved computations. */ blocks?: string[]; label?: 'draft' | 'redraft' | 'fix' | 'retry_empty' | 'widen' | 'review' | 'revise'; outcome?: 'sql' | 'declined' | 'rejected' | 'error' | 'accepted' | 'revise' }>;
  // The checks drafted SQL was held to, recorded for the run views (the
  // notes sent back to the model are built separately and never from these).
  hostChecks: Array<{ id: 'stated_values' | 'required_filters' | 'join_fanout' | 'certified_joins' | 'catalog_columns' | 'read_only' | 'key_labels' | 'join_keys_filled'; label: string; passed: boolean; message: string; attempt: number }>;
  /** The joins the last checked AI-written statement made, each with the Modeling relationship behind it (or none). */
  hostJoins?: LedgerJoin[];
  /** The tables the model chose from the table index, once per question. */
  tableIndexPicks?: string[];
  /** The tables the model chose from a routed area's index, once per question; `failed` when the call gave none. */
  areaPicks?: { picks: string[]; offered: number; failed?: string };
  checkRound: number;
  /**
   * A research program's reading (Research's runIntent: why, forecast, unusual, since when). When the user's own
   * question names a table the reading reads, the draft reads only the reading's tables (Snowflake test 1, B17).
   */
  researchProgramReading?: boolean;
  steps: AskStoryStepV1[];
  onStep(step: AskStoryStepV1): void;
}

export interface AskScopeRunOptions {
  deadlineMs?: number;
  onStep?(step: AskStoryStepV1): void;
  /** An instruction for the reader, after the project's own guidance (Research reads a why-question for what it can measure). */
  guidance?: string;
}

/**
 * ONE REQUEST'S CONTEXT, OPENED ONCE. Ask reads a question and answers it in
 * one pipeline run. Research reads once and then runs several settled readings
 * over the same connection, vocabulary, engine and caches, each with its own
 * receipt.
 */
export interface AskRequestScope {
  request: AgentRunRequest;
  route: AskEmittedRoute;
  contextMs: number;
  /** What the project search found, for the caller's own story. */
  contextSteps: AskStoryStepV1[];
  vocabulary(): VocabularyIndex;
  semanticLayer(): SemanticLayer | undefined;
  /** The compiled project manifest the request was opened against. */
  manifest(): DQLManifest | undefined;
  hasConnection: boolean;
  /** The proven, policed reading of a question; nothing is prepared or executed. */
  read(question: string, options?: AskScopeRunOptions & { allowAiSql?: boolean; seriesReading?: boolean }): Promise<PipelineOutcome>;
  /** A settled reading through every later stage of the pipeline. */
  runIntent(intent: AnalyticalIntentV1, options: AskScopeRunOptions & { allowAiSql: boolean; origin?: 'research_program' | 'source_run'; fillGaps?: boolean }): Promise<PipelineOutcome>;
  /** One provider call on the run's ledger, for Research's own small prompts. */
  dispatch(purpose: 'research_select' | 'research_narrate', messages: AgentMessage[]): Promise<string>;
}

export interface AskPipelineHost {
  execute: AgentRouteExecutor;
  /** Open one request's context; a request without an AI model gets the blocked result instead. */
  openScope(context: AskRouteContext, options?: { route?: AskEmittedRoute }): Promise<{ scope: AskRequestScope } | { blocked: AgentRouteExecutorResult }>;
  /**
   * Every name the project itself uses (lower case): relations and their parts, their columns (from the manifest and
   * from the warehouse columns probed so far), metrics, measures, dimensions, entities, models and block outputs. A
   * trace read by someone other than the asker keeps an identifier only when it is one of these (host/trace-review.ts).
   * `scope` is the reader's execution scope (host/execution-scope.ts): columns probed through another person's
   * connection are not among the names.
   */
  catalogNames(scope?: string): Set<string>;
  /**
   * The whole inventory as an index (the base source on the request's connection, before a question narrows it), for
   * a check that reads a settled answer and asks nothing: which analysis follow-ups the answer offers (B19).
   */
  baseVocabulary(request: AgentRunRequest): Promise<VocabularyIndex>;
}

export function createAskPipelineRouteExecutor(deps: AskPipelineHostDeps): AgentRouteExecutor {
  return createAskPipelineHost(deps).execute;
}

export function createAskPipelineHost(deps: AskPipelineHostDeps): AskPipelineHost {
  let vocabularyCache: VocabularyCacheEntry | undefined;
  const preparationCache = new Map<string, PreparedCandidate>();
  // Bounded: its keys carry the execution scope (see SCOPED_CACHE_ENTRIES).
  const boundedPreparations = { get: (key: string) => preparationCache.get(key), set: (key: string, value: PreparedCandidate) => { setBounded(preparationCache, key, value, SCOPED_CACHE_ENTRIES); } };

  // The warehouse completes only the relations this question is about.  Cache
  // entries are target-specific and short lived for partial/negative evidence:
  // a failed or bounded metadata page never becomes a permanent "missing"
  // claim after a role/catalog/configuration change.
  type ProbeCacheState = 'complete' | 'partial' | 'negative';
  type ProbeCacheEntry = { relation?: ProbedRelation; state: ProbeCacheState; expiresAt: number; /** The execution scope that saw it. */ scope: string };
  // Cache one exact physical relation at a time. A wide table must not make
  // a narrow sibling partial (or vice versa), and negative warehouse evidence
  // must expire quickly because Snowflake deliberately conflates unavailable
  // and unauthorized objects in its error text.
  const probedColumns = new Map<string, ProbeCacheEntry>();
  const probeColumns = async (
    connection: ConnectionConfig | undefined,
    base: ReturnType<typeof buildVocabularySource>,
    snapshotId: string,
    requested?: string[],
    remainingMs?: number,
    signal?: AbortSignal,
    scope: string = SHARED_EXECUTION_SCOPE,
  ): Promise<ProbedRelation[]> => {
    if (!connection) return [];
    // An explicit empty list probes nothing; only an absent list falls back to
    // the relations the metadata left without columns.
    const wanted = requested ?? relationsNeedingColumns(base);
    if (wanted.length === 0) return [];
    const cacheKey = (relation: string) => `${snapshotId}|${scopedKey(connectionKey(connection), scope)}|${physicalRelationIdentity(relation)}`;
    const found: ProbedRelation[] = [];
    // BOUNDED: an information_schema lookup on a large warehouse can take
    // seconds per statement; the probe stops issuing statements once its
    // budget is spent and the metadata stands as it was for the rest. What
    // it did not describe is asked for by name, never assumed absent.
    const started = Date.now();
    const budgetMs = Math.max(0, Math.min(columnProbeBudgetMs(), remainingMs ?? columnProbeBudgetMs()));
    const budgetLeft = () => Math.max(0, budgetMs - (Date.now() - started));
    const remember = (raw: string, aggregate: ProbedRelation | undefined, state: ProbeCacheState) => {
      if (aggregate) {
        aggregate.columnCompleteness = state === 'complete' ? 'complete' : 'partial';
        if (state !== 'complete') aggregate.truncated = true;
        found.push(aggregate);
      }
      setBounded(probedColumns, cacheKey(raw), {
        ...(aggregate ? { relation: aggregate } : {}),
        state,
        expiresAt: Date.now() + (state === 'complete' ? 15 * 60_000 : 60_000),
        scope,
      }, SCOPED_CACHE_ENTRIES);
    };
    const mergePage = (aggregate: ProbedRelation | undefined, page: ProbedRelation): ProbedRelation => {
      if (!aggregate) return { ...page, columns: [...page.columns] };
      const seenColumns = new Set(aggregate.columns.map((column) => column.name.toLowerCase()));
      for (const column of page.columns) if (!seenColumns.has(column.name.toLowerCase())) {
        aggregate.columns.push(column);
        seenColumns.add(column.name.toLowerCase());
      }
      aggregate.binding = page.binding ?? aggregate.binding;
      aggregate.observedAt = page.observedAt ?? aggregate.observedAt;
      return aggregate;
    };
    // Which requested spelling a returned page answers (the batch may hold several).
    // Names only, case-insensitive, quote state ignored: the warehouse answered
    // for the object this request named, whether provenance spelled it
    // `"db"."schema"."table"` or the request said `DB.SCHEMA.TABLE`.
    const loose = (parts: Array<string | undefined>) => parts.filter(Boolean).map((part) => part!.toLowerCase()).join('.');
    const pageOwner = (page: ProbedRelation, candidates: string[]): string | undefined => {
      const named = loose([page.database, page.schema, page.name]);
      const tail = loose([page.schema, page.name]);
      const values = (raw: string) => parsePhysicalIdentifier(raw).map((part) => part.value);
      return candidates.find((raw) => loose(values(raw)) === named)
        ?? candidates.find((raw) => loose(values(raw).slice(-2)) === tail);
    };
    const pending: string[] = [];
    for (const raw of wanted) {
      if (!probeIdentifier(raw)) continue;
      const cached = probedColumns.get(cacheKey(raw));
      if (cached && cached.expiresAt > Date.now()) {
        if (cached.relation) found.push(cached.relation);
        continue;
      }
      pending.push(raw);
    }
    if (pending.length === 0) return found;
    // ONE statement for every relation this question needs (they are a
    // handful), then further pages only for a relation wider than a page. The
    // earlier shape issued one round trip per relation, and each metadata
    // statement on a large warehouse is seconds.
    const aggregates = new Map<string, ProbedRelation>();
    const settled = new Set<string>();
    const runPage = async (relations: string[], offset: number): Promise<ProbedRelation[] | undefined> => {
      if (signal?.aborted || budgetLeft() <= 0) return undefined;
      const sql = relationColumnsProbeSql(relations, Math.max(relations.length, 1), offset, connection.driver, connection.location);
      if (!sql) return [];
      const result = await deps.executor.executeQuery(sql, [], {}, connection, {
        ...(signal ? { signal } : {}),
        deadlineMs: budgetLeft(),
      });
      const rows = (result.rows ?? []) as Array<Record<string, unknown>>;
      return underAskedNames(relationsFromProbeRows(rows, true, offset), relations);
    };
    // SNOWFLAKE FAST PATH: `SHOW COLUMNS IN <table>` is a metadata command
    // answered in milliseconds, where `information_schema.columns` scans every
    // column of the database and is the statement that spent the whole probe
    // budget on the office warehouse. It answers one relation completely; a
    // relation it cannot describe falls through to the information_schema
    // batch below, so nothing is lost when the command is refused.
    if (connection.driver.toLowerCase() === 'snowflake') {
      for (const raw of [...pending]) {
        if (signal?.aborted || budgetLeft() <= 0) break;
        const identifier = probeIdentifier(raw);
        if (!identifier) continue;
        try {
          const target = [identifier.database, identifier.schema, identifier.table].filter((part): part is PhysicalIdentifierPartV1 => Boolean(part)).map(probeSegment).join('.');
          const result = await deps.executor.executeQuery(`SHOW COLUMNS IN ${target}`, [], {}, connection, { ...(signal ? { signal } : {}), deadlineMs: budgetLeft() });
          const rows = snowflakeShowColumnsRows((result.rows ?? []) as Array<Record<string, unknown>>);
          if (rows.length === 0) continue;
          const page = underAskedNames(relationsFromProbeRows(rows, true, 0), [raw])[0];
          if (!page) continue;
          remember(raw, mergePage(undefined, page), 'complete');
          settled.add(raw);
          pending.splice(pending.indexOf(raw), 1);
        } catch { /* described by the batch below */ }
      }
      if (pending.length === 0) return found;
    }
    // EVERY RELATION ASKED FOR, eight to a statement, while the budget lasts.
    // Only the first eight used to be read, and the rest were remembered as
    // absent for a minute: a draft shown thirty tables of a subject area lost
    // all but a handful (ask-area-ranking design, R1). A relation no statement
    // reached is left unremembered, so it is asked for by name next time.
    const reached: string[] = [];
    for (let start = 0; start < pending.length; start += PROBE_BATCH_RELATIONS) {
      const batch = pending.slice(start, start + PROBE_BATCH_RELATIONS);
      let page: ProbedRelation[] | undefined;
      try {
        page = await runPage(batch, 0);
      } catch {
        // Stale catalog metadata, a different current database or a role
        // change: keep the negative evidence short-lived and never turn it into
        // proof that the object is absent.
        for (const raw of batch) remember(raw, undefined, 'negative');
        continue;
      }
      // The budget is spent or the request was cancelled.
      if (page === undefined) break;
      reached.push(...batch);
      for (const item of page) {
        const owner = pageOwner(item, batch);
        if (!owner) continue;
        aggregates.set(owner, mergePage(aggregates.get(owner), item));
        if (item.columnCompleteness === 'complete') { remember(owner, aggregates.get(owner), 'complete'); settled.add(owner); }
      }
    }
    for (const raw of reached) {
      if (settled.has(raw)) continue;
      let aggregate = aggregates.get(raw);
      if (!aggregate) { remember(raw, undefined, 'negative'); continue; }
      let offset = aggregate.columns.length;
      let state: ProbeCacheState = 'partial';
      // A relation wider than one page: keep paging this one alone while the budget lasts.
      while (true) {
        let page: ProbedRelation[] | undefined;
        try { page = await runPage([raw], offset); } catch { page = undefined; }
        if (page === undefined) { state = 'partial'; break; }
        const own = page[0];
        if (!own || own.columns.length === 0) { state = 'partial'; break; }
        aggregate = mergePage(aggregate, own);
        if (own.columnCompleteness === 'complete') { state = 'complete'; break; }
        offset += own.columns.length;
      }
      remember(raw, aggregate, state);
    }
    return found;
  };
  type VocabularyView = { vocabulary: VocabularyIndex; context?: NonNullable<Parameters<typeof runAskPipeline>[0]['context']>; envelope: DomainContextEnvelope; pack?: LocalContextPack; /** The request's projected source: the relations this envelope admits. Table choice for drafted SQL reads this, never the whole project. */ source?: VocabularySource };
  let viewCache: { key: string; view: VocabularyView } | undefined;

  /** The request's scope, resolved server-side from what the surface sent; never from client-supplied ancestors or imports. */
  const resolveAskEnvelope = (request: AgentRunRequest): DomainContextEnvelope => {
    const { manifest, snapshotId } = deps.getManifest();
    // The four selections every surface carries (CTX-001), read the one way.
    const scope = askScopeFromWorkspace(request.workspaceContext);
    const empty: DomainContextEnvelope = { activeDomain: null, ancestors: [], descendants: [], allowedImports: [], source: 'inferred', confidence: 'low', snapshotId };
    if (!manifest) return empty;
    try {
      return resolveDomainContextEnvelope({
        manifest, activeDomain: scope.domain ?? null, purpose: scope.purpose, modelAreaId: scope.modelAreaId, skillRefs: scope.skillRefs,
        source: scope.domain ? 'explicit_ui' : 'inferred', snapshotId,
      });
    } catch {
      // An unknown domain or area is not a reason to answer unscoped: the
      // request keeps no-domain scope and the envelope says so.
      return empty;
    }
  };

  /** The whole inventory as an index, for explaining a ref outside this envelope. Cached with the base source. */
  let baseIndexCache: { key: string; index: VocabularyIndex } | undefined;
  const baseIndexFor = async (connection?: ConnectionConfig): Promise<VocabularyIndex> => {
    const { key, source } = await baseSourceFor(connection);
    if (baseIndexCache?.key !== key) baseIndexCache = { key, index: buildVocabularyIndex(source) };
    return baseIndexCache.index;
  };
  const sourceInputFor = (connection: ConnectionConfig | undefined, relations?: ProbedRelation[]): VocabularySourceInput => {
    const { manifest, snapshotId } = deps.getManifest();
    const layer = deps.getSemanticLayer();
    return {
      ...(layer ? { semanticLayer: layer } : {}),
      ...(manifest ? { manifest } : {}),
      ...(connection?.driver ? { driver: connection.driver } : {}),
      ...(connection?.database ?? connection?.catalog ? { defaultDatabase: connection?.database ?? connection?.catalog } : {}),
      snapshotId,
      ...(connection ? { executionTargetFingerprint: fingerprintText(connectionKey(connection)) } : {}),
      relations: [...embeddedManifestRelations(manifest, deps.projectRoot), ...(relations ?? [])],
    };
  };
  /** The base source: everything the host can bind physically, per snapshot and connection. Cached; the pack projects it per request. */
  const baseSourceFor = async (connection?: ConnectionConfig): Promise<{ key: string; source: VocabularySource }> => {
    const { snapshotId } = deps.getManifest();
    const layer = deps.getSemanticLayer();
    const key = `${snapshotId}|${layer ? layer.listCubes().map((cube) => cube.name).join(',') : 'no-semantic'}|${connection ? connectionKey(connection) : 'no-connection'}`;
    if (vocabularyCache?.key === key) return { key, source: vocabularyCache.source };
    const source = buildVocabularySource(sourceInputFor(connection));
    vocabularyCache = { key, source };
    return { key, source };
  };

  /**
   * THE VOCABULARY IS A VIEW OVER THE PACK (CTX-010). The envelope decides
   * eligibility, the pack admits the complete eligible set and selects the
   * skills and hints for this question, and the host's base source supplies
   * the physical bindings; the view is their projection. Without a pack (no
   * host builder, or a snapshot that could not be opened) the base source is
   * served whole and the ledger says no envelope was applied.
   */
  // A source rebuilt with this question's discovered columns, kept for the
  // next question about the same relations (the base is cached above; a
  // rebuild is a few hundred milliseconds at 5,000 relations, but not free).
  const discoveredSourceCache = new Map<string, VocabularySource>();
  const vocabularyFor = async (request: AgentRunRequest, connection?: ConnectionConfig, scope: string = SHARED_EXECUTION_SCOPE): Promise<VocabularyView> => {
    // Where the context time goes, phase by phase: the office trace reads it.
    const phases: Record<string, number> = {};
    const timed = async <T>(phase: string, work: () => Promise<T> | T): Promise<T> => {
      const started = Date.now();
      try { return await work(); } finally { phases[phase] = (phases[phase] ?? 0) + (Date.now() - started); }
    };
    const envelope = resolveAskEnvelope(request);
    const { key: baseKey, source: base } = await timed('base', () => baseSourceFor(connection));
    const remaining = request.runBudget?.remainingMs();
    const relevant = await timed('relevance', () => relevantRelationsForQuestion(base, request.question, 3));
    const discovered = await timed('probe', () => probeColumns(connection, base, envelope.snapshotId, relevant, remaining, request.signal, scope));
    // The columns found are this scope's: a source or a view built from them is never another scope's.
    const key = `${scopedKey(baseKey, scope)}|discovery:${discovered.map((relation) => `${relation.database ?? ''}.${relation.schema ?? ''}.${relation.name}:${relation.columns.length}:${relation.columnCompleteness ?? 'unknown'}`).join(',')}`;
    const source = discovered.length
      ? await timed('source', () => {
        const cached = discoveredSourceCache.get(key);
        if (cached) return cached;
        const rebuilt = buildVocabularySource(sourceInputFor(connection, discovered));
        if (discoveredSourceCache.size >= 8) discoveredSourceCache.delete(discoveredSourceCache.keys().next().value!);
        discoveredSourceCache.set(key, rebuilt);
        return rebuilt;
      })
      : base;
    let pack: LocalContextPack | undefined;
    try { pack = await timed('pack', () => deps.buildContextPack?.(request, envelope)); } catch { pack = undefined; }
    if (pack?.appliedHints?.length) {
      const relevant = hintsForQuestion(pack.appliedHints, request.question);
      if (relevant.length !== pack.appliedHints.length) pack = { ...pack, appliedHints: relevant };
    }
    const admitted = deps.admitSources;
    if (!pack) {
      const allowedSource = admitted ? await timed('access', () => admitted.admit(source)) : source;
      const vocabulary = await timed('index', () => buildVocabularyIndex(allowedSource));
      return { vocabulary, envelope, source: allowedSource, context: { envelope: ledgerEnvelope(envelope), admitted: { byKind: countKinds(vocabulary) }, timings: phases } };
    }
    const viewKey = `${vocabularyViewKey(key, envelope, pack)}${admitted ? `|access:${admitted.key()}` : ''}`;
    const unfiltered = await timed('projection', () => projectVocabularySource(source, pack!, projectionScopeFor(envelope, deps.getManifest().manifest)));
    const projected = admitted ? { ...unfiltered, source: await timed('access', () => admitted.admit(unfiltered.source)) } : unfiltered;
    const vocabulary = viewCache?.key === viewKey ? viewCache.view.vocabulary : await timed('index', () => buildVocabularyIndex(projected.source));
    const rankedRefs = rankedRefsFromPack(pack.objects);
    const lanes: Record<string, number> = {};
    for (const [lane, result] of Object.entries(pack.retrievalDiagnostics.fusion?.lanes ?? {})) lanes[lane] = result.returned;
    const relationsTotal = pack.eligible ? Object.entries(pack.eligible.counts).filter(([type]) => type === 'dbt_model' || type === 'dbt_source' || type === 'warehouse_table').reduce((sum, [, count]) => sum + count, 0) : (projected.source.relations?.length ?? 0);
    const relationsWithColumns = (projected.source.relations ?? []).filter((relation) => relation.columns.length > 0).length;
    const view: VocabularyView = {
      vocabulary, envelope, pack, source: projected.source,
      context: {
        packId: pack.id, snapshotId: envelope.snapshotId, envelope: ledgerEnvelope(envelope),
        retrieved: { lanes, fused: pack.retrievalDiagnostics.fusion?.selectedKeys.length ?? pack.objects.length },
        // Counted on the built index, so columns and the request overlay (skills, hints) are in the number the answer quotes.
        admitted: { byKind: countKinds(vocabulary), ...(Object.keys(projected.dropped).length ? { dropped: projected.dropped } : {}), ...(Object.keys(projected.unindexed).length ? { unindexed: projected.unindexed } : {}), ...(pack.eligible ? { eligibleFingerprint: pack.eligible.fingerprint } : {}) },
        rankedRefs, ...(projected.source.domain ? { header: projected.source.domain } : {}),
        columnsFor: { shown: relationsWithColumns, total: Math.max(relationsTotal, relationsWithColumns) },
        timings: phases,
      },
    };
    viewCache = { key: viewKey, view };
    const vocabularyDumpPath = readEnv('ZLENS_ASK_PIPELINE_DUMP_VOCABULARY');
    if (vocabularyDumpPath) {
      try { writeFileSync(vocabularyDumpPath, `${vocabulary.renderCards({ maxChars: 1_000_000 })}\n`); } catch { /* debug only */ }
    }
    return view;
  };
  const ledgerEnvelope = (envelope: DomainContextEnvelope): NonNullable<ContextLedgerV1['envelope']> => ({
    activeDomain: envelope.activeDomain, ancestors: envelope.ancestors, descendants: envelope.descendants ?? [], allowedImports: envelope.allowedImports.length,
    ...(envelope.purpose ? { purpose: envelope.purpose } : {}), ...(envelope.modelAreaId ? { modelAreaId: envelope.modelAreaId } : {}), ...(envelope.skillRefs ? { skillRefs: envelope.skillRefs } : {}),
    source: envelope.source, confidence: envelope.confidence,
  });
  const countKinds = (vocabulary: VocabularyIndex): Record<string, number> => {
    const counts: Record<string, number> = {};
    for (const entry of vocabulary.entries) counts[entry.kind] = (counts[entry.kind] ?? 0) + 1;
    return counts;
  };

  // A relationship the warehouse proved holds for as long as the snapshot and
  // the connection do; proving it twice would ask the same question twice.
  const provenJoins = new Map<string, Map<string, { steps: RelationalJoinStep[]; expiresAt: number; generationToken?: string }>>();
  const prepareDeps = (connection: ConnectionConfig, vocabulary: VocabularyIndex | (() => VocabularyIndex), engine?: PrepareDeps['engine'], signal?: AbortSignal, scope: string = SHARED_EXECUTION_SCOPE): PrepareDeps => {
    const currentVocabulary = () => typeof vocabulary === 'function' ? vocabulary() : vocabulary;
    const layer = deps.getSemanticLayer();
    /**
     * The semantic runtime must compile against the exact relation Ask has
     * admitted for this request.  Do not hand it the project-default runtime
     * snapshot: that snapshot can describe DB_A while this Ask run discovered
     * DB_B.  Where one logical semantic table has multiple physical bindings,
     * select only a single complete target-bound observation; otherwise leave
     * the table unmapped and let the semantic engine report the ambiguity.
     */
    const semanticCompileContext = (semanticRequest: SemanticCompileRequest): AskSemanticCompileContext => {
      const current = currentVocabulary();
      const target = fingerprintText(connectionKey(connection));
      const relationBindings = current.entries
        .filter((entry) => entry.kind === 'relation' && entry.physical?.binding)
        .map((entry) => entry.physical!.binding!)
        .filter((binding, index, all) => all.findIndex((candidate) => physicalRelationIdentity(physicalRelationText(candidate)) === physicalRelationIdentity(physicalRelationText(binding))) === index)
        // A binding acquired for another execution identity is not evidence
        // for this connection, even if its table tail looks identical.
        .filter((binding) => binding.executionTargetFingerprint === target);
      const requestedNames = new Set([
        ...semanticRequest.metrics,
        ...semanticRequest.dimensions,
        ...(semanticRequest.filters?.flatMap((filter) => filter.dimension ? [filter.dimension] : []) ?? []),
        ...(semanticRequest.timeDimension ? [semanticRequest.timeDimension.name] : []),
      ].map((name) => name.toLowerCase()));
      const namesDefinition = (name: string, table?: string) => requestedNames.has(name.toLowerCase())
        || (table ? requestedNames.has(`${table}.${name}`.toLowerCase()) : false)
        || [...requestedNames].some((requested) => requested.endsWith(`.${name.toLowerCase()}`));
      const semanticTables = new Set<string>();
      for (const metric of layer?.listMetrics() ?? []) {
        if (!namesDefinition(metric.name, metric.table)) continue;
        if (metric.table) semanticTables.add(metric.table);
        else {
          const measureName = (metric as { typeParams?: { measure?: { name?: string } } }).typeParams?.measure?.name;
          const measure = measureName ? layer?.listMeasures().find((candidate) => candidate.name === measureName) : undefined;
          if (measure?.table) semanticTables.add(measure.table);
        }
      }
      for (const measure of layer?.listMeasures() ?? []) if (namesDefinition(measure.name, measure.table) && measure.table) semanticTables.add(measure.table);
      for (const dimension of layer?.listDimensions(undefined, { includeVariants: true }) ?? []) if (namesDefinition(dimension.name, dimension.table) && dimension.table) semanticTables.add(dimension.table);

      const suffixMatches = (logical: string, semanticTable: string): boolean => {
        const logicalParts = parsePhysicalIdentifier(logical);
        const semanticParts = parsePhysicalIdentifier(semanticTable);
        if (logicalParts.length === 0 || semanticParts.length === 0 || logicalParts.length < semanticParts.length) return false;
        return semanticParts.every((part, index) => {
          const candidate = logicalParts[logicalParts.length - semanticParts.length + index]!;
          const render = (value: PhysicalIdentifierPartV1) => value.quoted ? `"${value.value.replace(/"/g, '""')}"` : value.value;
          return physicalRelationIdentity(render(candidate)) === physicalRelationIdentity(render(part));
        });
      };
      const selected = new Map<string, PhysicalRelationBindingV1>();
      // Bindings already attached to an admitted semantic entry are the most
      // specific proof. They take precedence over logical-name inference.
      for (const entry of current.entries) {
        if (!entry.physical?.binding || !['metric', 'measure', 'dimension', 'entity'].includes(entry.kind)) continue;
        const table = entry.model;
        if (!namesDefinition(entry.sourceId ?? entry.name, table)) continue;
        const binding = entry.physical.binding;
        if (binding.executionTargetFingerprint === target) selected.set(physicalRelationIdentity(physicalRelationText(binding)), binding);
      }
      for (const semanticTable of semanticTables) {
        const candidates = relationBindings.filter((binding) => suffixMatches(binding.logicalRelation, semanticTable));
        const complete = candidates.filter((binding) => binding.columnCompleteness === 'complete');
        const choice = complete.length === 1 ? complete[0] : candidates.length === 1 ? candidates[0] : undefined;
        // More than one complete DB/schema/table is an actual ambiguity. Do
        // not turn a suffix match into a default-database selection.
        if (choice) selected.set(physicalRelationIdentity(physicalRelationText(choice)), choice);
      }
      return {
        snapshotId: deps.getManifest().snapshotId,
        executionTargetFingerprint: target,
        vocabulary: current,
        physicalBindings: [...selected.values()],
      };
    };
    const provenScope = `${deps.getManifest().snapshotId}|${scopedKey(connectionKey(connection), scope)}`;
    if (!provenJoins.has(provenScope)) setBounded(provenJoins, provenScope, new Map(), SCOPED_CACHE_ENTRIES);
    const provenJoinPath = provenJoins.get(provenScope)!;
    const dialect = getDialect(connectionSqlFlavor(connection));
    const relationOfCube = new Map<string, string>();
    const cubeOfRelation = new Map<string, string>();
    for (const cube of layer?.listCubes() ?? []) {
      const relation = normalizeRelationName(cube.table) ?? cube.name;
      relationOfCube.set(cube.name, relation);
      cubeOfRelation.set(relation, cube.name);
    }
    // A physical name as the warehouse knows it (Snowflake folds unquoted
    // names; dbt creates them unquoted), an alias as this program mints it.
    const quotePhysical = (name: string) => renderPhysicalIdentifier(name, connection.driver, (value) => dialect.quoteIdentifier(value));
    const databases = relationDatabases(deps.getManifest().manifest);
    const bindingForRelation = (relation: string) => {
      const candidates = currentVocabulary().entries
        .filter((entry) => entry.kind === 'relation' && (entry.model === relation || entry.physical?.binding?.logicalRelation === relation || entry.physical?.binding?.aliases?.includes(relation)))
        .map((entry) => entry.physical?.binding)
        .filter((binding): binding is NonNullable<typeof binding> => Boolean(binding));
      const exact = new Map(candidates.map((binding) => [physicalRelationText(binding), binding]));
      return exact.size === 1 ? [...exact.values()][0] : undefined;
    };
    const quoteRelation = (relation: string) => {
      const binding = bindingForRelation(relation);
      const physical = binding ? physicalRelationText(binding) : physicalRelationName(relation, databases, connection.driver);
      return renderPhysicalRelation(physical, connection.driver, (value) => dialect.quoteIdentifier(value));
    };
    const joinGraph = modelingJoinGraph(deps.getManifest().manifest, quoteRelation);
    const semanticJoinPath = (fromRelation: string, toRelation: string): RelationalJoinStep[] | undefined => {
      if (!layer) return undefined;
      const from = cubeOfRelation.get(fromRelation);
      const to = cubeOfRelation.get(toRelation);
      if (!from || !to) return undefined;
      const path = layer.findJoinPath(from, to);
      if (path.length === 0) return undefined;
      return path.map((join) => {
        const left = relationOfCube.get(join.left) ?? join.left;
        const right = relationOfCube.get(join.right) ?? join.right;
        // The compiler owns this join (REL-002 source one): the ledger says so
        // instead of calling it a declared edge of unknown authority.
        const domains = { from: joinGraph.domainsOf(left), to: joinGraph.domainsOf(right) };
        const authority: JoinAuthorityV1 = {
          version: 1, from: left, to: right, keys: [], source: 'semantic_layer', authority: 'certified',
          scope: !joinGraph.hasDomains ? 'no_domains' : domains.from.length === 1 && domains.to.length === 1 && domains.from[0] === domains.to[0] ? 'within_domain' : 'cross_domain_certified',
          domains, snapshotId: deps.getManifest().snapshotId,
        };
        return { relation: right, on: join.sql.replace(/\$\{left\}/g, quoteRelation(left)).replace(/\$\{right\}/g, quoteRelation(right)), authority };
      });
    };
    const declaredJoinPath = joinGraph.path;
    const sessionProvenPath = (fromRelation: string, toRelation: string): RelationalJoinStep[] | undefined => {
      const prefix = `${fromRelation}->${toRelation}|`;
      const now = Date.now();
      for (const [key, entry] of provenJoinPath) if (key.startsWith(prefix) && entry.expiresAt > now) return entry.steps;
      return undefined;
    };
    return {
      ...(layer ? {
        compileSemantic: async (request) => withDraftedWords(withJoinTrust(await deps.compileSemantic({ ...request, ...(signal ? { signal } : {}) }, connection, semanticCompileContext(request)), deps.getManifest().manifest), deps.getManifest().manifest, deps.projectRoot),
        // Different periods are separate MetricFlow/dbt semantic requests, but
        // every branch retains the same selected adapter, connection and
        // cancellation signal.  The host returns executable SQL per branch;
        // the pipeline aligns rows only after the engine has produced them.
        compileSemanticProgram: async (program) => {
          let selectedEngine: string | undefined;
          let joinPath: SemanticCompileOutput['joinPath'] = [];
          const branches: typeof program.branches = [];
          for (const branch of program.branches) {
            if (signal?.aborted) throw new Error('the semantic execution program was cancelled before every period compiled');
            const branchRequest = { ...branch.request, ...(signal ? { signal } : {}) };
            const compiled = await deps.compileSemantic(branchRequest, connection, semanticCompileContext(branchRequest));
            if (selectedEngine && selectedEngine !== compiled.engine) {
              throw new Error(`semantic execution program selected more than one adapter (${selectedEngine}, ${compiled.engine}); all periods must compile on one target`);
            }
            selectedEngine = compiled.engine;
            joinPath = compiled.joinPath && joinPath ? [...joinPath, ...compiled.joinPath] : undefined;
            branches.push({ ...branch, sql: compiled.sql, engine: compiled.engine });
          }
          if (!selectedEngine) throw new Error('the semantic execution program had no compiled branches');
          return withJoinTrust({
            // `executeCandidate` executes branches, not this marker. Keeping a
            // deterministic SQL fingerprint retains existing receipts/caches.
            sql: branches.map((branch) => `-- ${branch.id}\n${branch.sql ?? ''}`).join('\n'),
            engine: selectedEngine,
            program: { ...program, branches },
            strategy: `${branches.length} bounded semantic period branches`,
            ...(joinPath ? { joinPath } : {}),
          }, deps.getManifest().manifest);
        },
      } : {}),
      // Joins over raw tables are the AI's to write (preferred joins are hints
      // in its context); no tier here composes, proves or authorizes a join.
      dialect: { quoteIdentifier: (name) => dialect.quoteIdentifier(name), quotePhysical, qualifyRelation: quoteRelation, dateTrunc: (grain, expr) => dialect.dateTrunc(grain, expr), limitClause: (limit) => dialect.limitClause(limit) },
      blockSql: (ref) => currentVocabulary().get(ref)?.sql,
      prepareBlock: (ref, context) => prepareBlockForAsk(deps.projectRoot, currentVocabulary().get(ref), context, connection?.driver, layer && deps.composeSemanticBlock ? {
        layer,
        // A certified semantic block runs on the tables this request admitted, as a From Metrics answer does.
        compose: (source, parameters, request) => deps.composeSemanticBlock!(source, parameters, connection, semanticCompileContext(request)),
      } : undefined),
      ...(engine ? { engine } : {}),
    };
  };

  const openRequest = async (
    { runId, request, emit }: AskRouteContext,
    options: { route?: AskEmittedRoute } = {},
  ): Promise<{ blocked: AgentRouteExecutorResult } | { scope: AskRequestScope; answer: () => Promise<AgentRouteExecutorResult> }> => {
    const route: AskEmittedRoute = options.route ?? 'generated_answer';
    const startedAt = Date.now();
    const provider = await deps.selectProvider(request);
    if (!provider) {
      // No model ran: the run says so (`providerMissing`), so nothing labels it AI-generated (round 3).
      return { blocked: failure(runId, 'No AI model is configured for this project, so the question could not be interpreted.', 'provider_error', startedAt, { providerMissing: true }) };
    }
    const scopeMessage = askScopeProblem(deps.getManifest().manifest, request.workspaceContext, deps.getManifest().snapshotId);
    if (scopeMessage) return { blocked: scopeFailure(runId, scopeMessage, startedAt) };
    // A question that names a block Ask does not answer from (a draft, a
    // retired block, a certified block whose metadata contradicts itself) is
    // told so at once, by name, with what to do. It is never sent on to
    // AI-written SQL that treats the block's name as values to filter on.
    // Where the host restricts which sources a person may see, a block's
    // existence is not disclosed here.
    const notServed = deps.admitSources ? undefined : namedBlockNotServed(request.question, deps.getManifest().manifest);
    if (notServed) return { blocked: namedBlockFailure(runId, notServed, startedAt) };
    // Interpretation never needs a warehouse: a greeting, a definition, a
    // clarification or a modeling gap is answered without one. A missing
    // connection surfaces verbatim at the first execution instead.
    let connection: ConnectionConfig | undefined;
    let connectionError: unknown;
    emit({ type: 'executor.started', message: 'Assembling the governed context for this question.', route });
    const contextStarted = Date.now();
    try {
      connection = await deps.resolveConnection(request);
    } catch (error) {
      connectionError = error;
    }
    // Whose connection this request's statements run on (a host's per-person sign-in), asked once: everything this
    // run remembers from the warehouse is kept under it. `shared` without a host or without that hook.
    const executionScope = await executionScopeFor(deps.executor, connection);
    const view = await vocabularyFor(request, connection, executionScope);
    const contextMs = Date.now() - contextStarted;
    const vocabulary = view.vocabulary;
    // Discovery may hydrate a relation after the first interpretation. Keep
    // one request-local pointer so every later consumer (prepare, final SQL
    // validation, execution evidence and receipt) reads the same bindings.
    let requestVocabulary = vocabulary;
    const currentVocabulary = () => requestVocabulary;
    const priorTurn = request.threadId ? await deps.priorIntent(request) : undefined;
    // The thread's compacted memory, read once for this run (a host store answers with a Promise).
    const threadMemory = await deps.conversation?.(request);
    // RFC 0010 HH-5: an earlier answer's text and the thread's memory carry its figures. They reach this model only
    // inside the privacy boundary; otherwise the reading and the drafter get the earlier reading and its SQL (what
    // was asked and how it was answered), never what it found.
    const valuesAllowed = deps.valuesMayReachModel
      ? await Promise.resolve().then(() => deps.valuesMayReachModel!(request, provider)).then((allowed) => allowed === true, () => false)
      : true;
    const prior = valuesAllowed || !priorTurn ? priorTurn : { ...priorTurn, summary: undefined };
    const conversationMemory = valuesAllowed ? threadMemory : undefined;
    // Outside the boundary, the earlier reading's values (a member as typed, or as the warehouse stores it) and its
    // SQL's literals are values too: the model reads them named by position, and gets them back in what it writes.
    const priorMask = !valuesAllowed && priorTurn ? priorWithoutValues(priorTurn.intent, priorTurn.sql ? sqlStringValues(priorTurn.sql) : []) : undefined;
    const shownToModel = (text: string): string => (priorMask ? priorMask.maskText(text) : text);
    let engine: PrepareDeps['engine'];
    try { engine = await deps.semanticEngine?.(); } catch { engine = undefined; }
    // The context is assembled BEFORE the first model call; a run that ends
    // in this phase must show where its time went, so the assembly is an event.
    const phaseSummary = Object.entries(view.context?.timings ?? {}).filter(([, ms]) => ms >= 50).map(([phase, ms]) => `${phase} ${ms} ms`).join(' · ');
    // THE RUN'S STORY. Steps the host takes (the search, the tables the
    // drafter chose) stream beside the pipeline's own and are kept on the
    // receipt in order, so a finished answer can replay how it was reached.
    const liveStep = (step: AskStoryStepV1) => emit({ type: 'executor.started', message: step.title, route, payload: { askStep: step } });
    const stepFor = (state: AskRunState) => (entry: Omit<AskStoryStepV1, 'version' | 'at'>) => {
      const full: AskStoryStepV1 = { version: 1, at: Date.now(), ...entry };
      state.steps.push(full);
      state.onStep(full);
    };
    const newRunState = (onStep: (step: AskStoryStepV1) => void = liveStep): AskRunState => ({ draftDispatches: [], hostChecks: [], checkRound: 0, steps: [], onStep });
    // Ask's one run shares the request's state: its story starts with the context step.
    const requestState = newRunState();
    const hostSteps = requestState.steps;
    const hostStep = stepFor(requestState);
    {
      const counts = new Map<string, number>();
      for (const entry of vocabulary.entries) counts.set(entry.kind, (counts.get(entry.kind) ?? 0) + 1);
      const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
      const found = [
        counts.get('block') ? plural(counts.get('block')!, 'certified saved query', 'certified saved queries') : '',
        (counts.get('metric') ?? 0) + (counts.get('measure') ?? 0) ? plural((counts.get('metric') ?? 0) + (counts.get('measure') ?? 0), 'metric', 'metrics') : '',
        counts.get('dimension') ? plural(counts.get('dimension')!, 'dimension', 'dimensions') : '',
        counts.get('relation') ? plural(counts.get('relation')!, 'table', 'tables') : '',
        counts.get('column') ? plural(counts.get('column')!, 'column', 'columns') : '',
        counts.get('term') ? plural(counts.get('term')!, 'business term', 'business terms') : '',
      ].filter(Boolean).join(', ');
      hostStep({ phase: 'context', title: `Searched the project: ${found || 'no governed objects in scope'}`, state: found ? 'done' : 'missed', ms: contextMs, ...(phaseSummary ? { detail: phaseSummary } : {}) });
    }
    emit({ type: 'executor.started', message: `Context assembled in ${contextMs} ms: ${vocabulary.entries.length} governed objects${engine ? ` · semantic engine ${engine}` : ''}${phaseSummary ? ` (${phaseSummary})` : ''}.`, route });
    emit({ type: 'executor.started', message: prior ? 'Reading the question as an edit of the previous analysis.' : 'Reading the question against the governed vocabulary.', route });
    const ledgered = withLedger(provider, deps, request);
    // How long new AI calls are still admitted: the route's soft target, well before the deadline on a slow provider
    // (Cortex: 120 s of 180 s).
    const dispatchWindow = (): number => request.runBudget
      ? Math.min(request.runBudget.softTargetMs(route as Parameters<NonNullable<AgentRunRequest['runBudget']>['softTargetMs']>[0]) - request.runBudget.elapsedMs(), request.runBudget.remainingMs() - 4_000)
      : Number.POSITIVE_INFINITY;
    // KINDS OF ROWS A CODED KEY TELLS APART (a game type): when each kind's rows fall, measured once per snapshot on
    // a table with the key, a date and a period; and what a reader calls each kind, named once from the rules and
    // those dates.
    const relationColumns = (relation: string): string[] => {
      const identity = physicalRelationIdentity(relation);
      const listed = (view.source?.relations ?? []).find((item) => physicalRelationIdentity(item.binding ? physicalRelationText(item.binding) : [item.schema, item.name].filter(Boolean).join('.')) === identity);
      const fromEntries = currentVocabulary().entries
        .filter((item) => item.kind === 'column' && (() => { const physical = entryPhysicalRelation(item); return physical !== undefined && physicalRelationIdentity(physical) === identity; })())
        .map((item) => item.physical?.column ?? item.name.split('.').pop()!);
      return [...new Set([...(listed ? [...listed.columns, ...(listed.embeddedColumns ?? [])].map((column) => column.name) : []), ...fromEntries])];
    };
    const kindDatesOf = (kinds: CodeKinds, tables: string[]): Promise<CodeKinds['dates']> => {
      if (!connection) return Promise.resolve(undefined);
      const cacheKey = `${deps.getManifest().snapshotId}|${scopedKey(connectionKey(connection), executionScope)}|${kinds.code.toLowerCase()}`;
      const cached = KIND_DATES.get(cacheKey);
      if (cached) return cached;
      const ruleTable = currentVocabulary().entries.flatMap((entry) => entry.kind === 'relation' && entryPhysicalRelation(entry) && sameTable(entryPhysicalRelation(entry)!, kinds.table, 'tail') ? [entryPhysicalRelation(entry)!] : []);
      const table = [...tables, ...ruleTable].map((relation) => {
        const columns = relationColumns(relation);
        return {
          relation,
          code: columns.find((column) => holdsCode(column, kinds.code)),
          date: columns.find((column) => /(^|_)date$/i.test(column.replace(/"/g, ''))),
          period: columns.find((column) => /^(season|year|fiscal_year|season_year)$/i.test(column.replace(/"/g, ''))),
        };
      }).find((item) => item.code && item.date && item.period);
      // No table here holds the dates: a later run's tables may.
      if (!table) return Promise.resolve(undefined);
      const target = connection;
      const measured = (async () => {
        try {
          const quote = (identifier: string) => getDialect(connectionSqlFlavor(target)).quoteIdentifier(identifier.replace(/"/g, ''));
          const result = await deps.executor.executeQuery(kindDatesSql(table.relation, table.code!, table.date!, table.period!, quote), [], {}, target, { maxRows: 10, ...(request.signal ? { signal: request.signal } : {}), ...(request.runBudget ? { deadlineMs: Math.min(10_000, request.runBudget.remainingMs()) } : {}) });
          return kindDatesFrom(result.rows ?? [], table.period!.replace(/"/g, ''));
        } catch { return undefined; }
      })();
      setBounded(KIND_DATES, cacheKey, measured, SCOPED_CACHE_ENTRIES);
      return measured;
    };
    // Named only from evidence (the dates), once, when the rule does not name every kind itself.
    const nameKinds = (kinds: CodeKinds, dates: CodeKinds['dates']): Promise<void> | undefined => {
      if (!connection || !dates || kinds.values.every((value) => kinds.names?.[value.first])) return undefined;
      const key = kindNamesKey(connection, kinds, executionScope);
      const known = KIND_NAMES.get(key);
      if (known && (known.pending || known.names || (known.retryAt ?? 0) > Date.now())) return known.pending;
      const entry: KindNames = {};
      const signal = request.signal ? AbortSignal.any([request.signal, AbortSignal.timeout(KIND_NAMING_MS)]) : AbortSignal.timeout(KIND_NAMING_MS);
      entry.pending = (async () => {
        const trace = deps.dispatchOptions?.('draft', request);
        try {
          const reply = await provider.generate(kindNamesMessages({ ...kinds, dates }), { temperature: 0, ...(trace?.options ?? {}), signal });
          trace?.settle('ok');
          const parsed = kindNamesFrom(reply, kinds);
          if (parsed?.names) entry.names = parsed.names;
          if (parsed?.words) entry.words = parsed.words;
          if (!parsed?.names) entry.retryAt = Date.now() + 10 * 60_000;
        } catch (error) {
          try { trace?.settle(signal.aborted ? 'cancelled' : 'error', error); } catch { /* the run that started it has ended */ }
          // A call cut short (the run was stopped) is asked again by the next run; one the model failed, later.
          if (request.signal?.aborted) KIND_NAMES.delete(key);
          else entry.retryAt = Date.now() + 10 * 60_000;
        } finally {
          entry.pending = undefined;
        }
      })();
      setBounded(KIND_NAMES, key, entry, SCOPED_CACHE_ENTRIES);
      return entry.pending;
    };
    // THE KINDS ARE NAMED BESIDE THE READING: the call starts with the run and costs it no time, so the answer, the
    // reading's correction and the stated-value check have the names when they need them.
    if (connection) {
      for (const kinds of codeKindsFrom(deps.getManifest().manifest?.modeling?.rules)) {
        if (kinds.values.every((value) => kinds.names?.[value.first])) continue;
        const known = KIND_NAMES.get(kindNamesKey(connection, kinds, executionScope));
        if (known && (known.pending || known.names || (known.retryAt ?? 0) > Date.now())) continue;
        void kindDatesOf(kinds, []).then((dates) => nameKinds(kinds, dates)).catch(() => undefined);
      }
    }
    // ON-DEMAND DESCRIPTION: a relation the reading names whose columns the
    // bounded probe never reached is described now, for this one run.
    const describeRelations = async (relations: string[], max = 5) => {
      if (!connection) return [];
      const { source } = await baseSourceFor(connection);
      const remaining = request.runBudget?.remainingMs();
      // Up to five when a reading or a widened search names a table; every
      // table chosen for the draft when the draft's tables are read (up to
      // DRAFT_DESCRIBE_TABLES). A table it cannot describe cannot be drafted over.
      return probeColumns(connection, source, deps.getManifest().snapshotId, relations.slice(0, max), remaining, request.signal, executionScope);
    };
    // THE LAST TIER'S DRAFT: one read-only statement from the reading and the
    // admitted relations and columns, validated against the catalog before
    // the tier may even consider it. Review-required by construction.
    const makeDraftSql = (state: AskRunState): NonNullable<PrepareDeps['draftSql']> => async ({ question, intent, vocabulary: initial, reason, previous, followUp }) => {
      const hostStep = stepFor(state);
      let current = initial;
      const refs = intent ? [...intent.measures.flatMap((measure) => measure.derived ? [measure.derived.numerator, measure.derived.denominator] : [measure.ref]), ...intent.groupBy.map((group) => group.ref), ...intent.display, ...intent.filters.map((filter) => filter.ref), ...(intent.time?.ref ? [intent.time.ref] : [])] : [];
      const relationOf = (ref: string): string | undefined => {
        const entry = current.get(ref) ?? current.resolve(ref);
        if (entry) return entryPhysicalRelation(entry);
        // A ref the governed vocabulary rejected still names a table: the part
        // before the column, matched on its last two parts.
        const path = ref.replace(/^[a-z_]+:/i, '').split('.');
        if (path.length < 3) return undefined;
        const tail = path.slice(-3, -1).join('.').toLowerCase();
        const relation = current.entries.find((item) => item.kind === 'relation' && [item.model ?? '', ...item.aliases, ...(item.physical?.binding?.aliases ?? [])].some((name) => name.toLowerCase() === tail || name.toLowerCase().endsWith(`.${tail}`)));
        return relation ? entryPhysicalRelation(relation) : undefined;
      };
      // THE USER'S OWN QUESTION NAMES TABLES TOO (Snowflake test 1, B17 and B21). A research or series reading is
      // drafted from the program's own words ("CANCELLED by month over all periods."), which name no table; the
      // question the user asked ("... in Flights live ...") does. Plain Ask drafts from the user's question already.
      const askedByUser = state.researchProgramReading ? ` ${request.question ?? ''} `.toLowerCase() : '';
      const namesOfTable = (entry: VocabularyEntry) => [entry.name, entry.model ?? '', ...(entry.physical?.binding?.aliases ?? [])].filter(Boolean);
      const namesTable = (text: string) => (entry: VocabularyEntry) => entry.kind === 'relation' && namesOfTable(entry).some((name) => mentionsName(text, name));
      // THE LONGEST NAME WINS in the user's words: "Flights live" names FLIGHTS_LIVE, not FLIGHTS as well. Words a
      // longer table name already matched do not also name a shorter one; "flights and flights live" names both.
      const userNamed = (() => {
        if (!askedByUser.trim()) return [] as string[];
        const found = current.entries
          .filter((entry) => entry.kind === 'relation')
          .map((entry) => ({ relation: entryPhysicalRelation(entry), spans: namesOfTable(entry).flatMap((name) => nameSpans(askedByUser, name)) }))
          .filter((item): item is { relation: string; spans: Array<[number, number]> } => Boolean(item.relation) && item.spans.length > 0);
        const insideLonger = (span: [number, number], own: string) => found.some((other) => !sameTable(other.relation, own, 'shared')
          && other.spans.some(([start, end]) => start <= span[0] && span[1] <= end && end - start > span[1] - span[0]));
        return found.filter((item) => item.spans.some((span) => !insideLonger(span, item.relation))).map((item) => item.relation);
      })();
      const text = ` ${question} ${intent?.reading ?? ''} `.toLowerCase();
      const named = [...current.entries
        .filter(namesTable(text))
        .map((entry) => entryPhysicalRelation(entry))
        .filter((relation): relation is string => Boolean(relation)), ...userNamed];
      const mentioned = [...`${reason ?? ''} ${previous?.error ?? ''}`.matchAll(/\b(?:column|relation|dimension|metric|measure):[A-Za-z0-9_.$"]+/g)].map((match) => match[0]);
      // A FOLLOW-UP TO AN AI-DRAFTED ANSWER starts from the tables that statement read.
      const priorDraftRelations = prior?.drafted && prior.sql
        ? relationsInSql(prior.sql).filter((relation) => (view.source?.relations ?? []).some((admitted) => physicalRelationIdentity(admitted.binding ? physicalRelationText(admitted.binding) : [admitted.schema, admitted.name].filter(Boolean).join('.')) === physicalRelationIdentity(relation)))
        : [];
      // A metric the reading uses may be defined over more tables than its own
      // (a flag joined in from another model): the tables its definition
      // names are part of what the draft needs.
      const definitionRelations = refs.flatMap((ref) => {
        const entry = current.get(ref) ?? current.resolve(ref);
        if (!entry || (entry.kind !== 'metric' && entry.kind !== 'measure')) return [];
        const definition = ` ${[entry.expr, entry.engineOnly, entry.description, entry.derived?.expr].filter(Boolean).join(' ')} `.toLowerCase();
        return current.entries
          .filter((item) => item.kind === 'relation' && [item.name, item.model ?? ''].some((name) => name && mentionsName(definition, tableName(name))))
          .map((item) => entryPhysicalRelation(item))
          .filter((relation): relation is string => Boolean(relation));
      });
      let relations = [...new Set([...refs, ...mentioned].map(relationOf).filter((relation): relation is string => Boolean(relation)).concat(named, definitionRelations, priorDraftRelations))].slice(0, 8);
      // THE TABLES THE QUESTION IS ABOUT. With no reading to name them, the
      // question's own words choose them, the same relation-first discovery
      // context assembly uses; they are described before any SQL is written.
      // WHAT THE USER HAS SAID counts as much as what the reading named: the
      // conversation so far and the clauses the reading could not govern
      // choose tables too ("the competitor is in the deal notes").
      const conversation = conversationMemory;
      const contextText = [conversation?.summary, conversation?.pendingClarification].filter(Boolean).join(' ');
      const open = intent?.unresolved.map((item) => `${item.clause} ${item.question ?? ''}`).join(' ') ?? '';
      // THE CATALOG'S OWN SEARCH first: names, descriptions and documented
      // columns, held to the request's domains, kept only when admitted.
      const sourceColumns = (relation: string): string[] => {
        const found = (view.source?.relations ?? []).find((item) => physicalRelationIdentity(item.binding ? physicalRelationText(item.binding) : [item.schema, item.name].filter(Boolean).join('.')) === physicalRelationIdentity(relation));
        return found ? [...found.columns, ...(found.embeddedColumns ?? [])].map((column) => column.name) : [];
      };
      const readingRelations = [...new Set(refs.map(relationOf).filter((relation): relation is string => Boolean(relation)))];
      // A RESEARCH READING ON A TABLE THE QUESTION NAMED READS ONLY THE READING'S TABLES (Snowflake test 1, B17).
      // "Why did cancellations in Flights live change?" measured its headline on the Flight table, which holds the
      // year before, while the rest of the answer read the view: one answer over two tables. When the user's own
      // question names a table the reading's fields are on, the draft is shown only those tables, a statement that
      // reads another is refused, and a period they hold no rows for has no data. A question that names no table,
      // and every plain Ask question, chooses its tables as before.
      const namedRead = readingRelations.filter((relation) => userNamed.some((named) => sameTable(named, relation, 'shared')));
      const heldTo = namedRead.length > 0 ? readingRelations : undefined;
      // A TABLE THAT NAMES THE KEYS of the held tables (airline names for airline codes) still labels the rows, as it
      // does on every other answer: the table the names-not-keys code below adds for a key column of a held table.
      // It may give the names and the column they join on; the figures, the dates and the filters come from the
      // held tables, and a statement that does not read the table the question named is refused.
      const namesLabels: KeyLabel[] = [];
      // A TABLE BETWEEN two of the held tables, on a route the team modeled (order lines to orders to customers),
      // stays allowed too, for the join only: the columns its modeled join uses.
      const bridges: Array<{ relation: string; columns: string[] }> = [];
      const isBound = (relation: string) => Boolean(heldTo?.some((held) => sameTable(held, relation, 'shared')));
      const namesOf = (relation: string) => namesLabels.filter((item) => sameTable(item.labelRelation, relation, 'shared'));
      const bridgeOf = (relation: string) => bridges.find((item) => sameTable(item.relation, relation, 'shared'));
      const allowBridge = (between: string[], through: string[], edges: ModelingRelationshipEdge[]) => {
        if (!between.every((end) => isBound(end))) return;
        for (const relation of through) {
          if (isBound(relation)) continue;
          const columns = edges.flatMap((edge) => [
            ...(sameTable(edge.fromRelation, relation, 'tail') ? edge.keys.map((key) => key.from) : []),
            ...(sameTable(edge.toRelation, relation, 'tail') ? edge.keys.map((key) => key.to) : []),
          ]);
          const known = bridgeOf(relation);
          if (known) known.columns = [...new Set([...known.columns, ...columns])];
          else bridges.push({ relation, columns: [...new Set(columns)] });
        }
      };
      const allowNames = (items: KeyLabel[]) => {
        for (const item of items) {
          if (!isBound(item.keyRelation) || isBound(item.labelRelation)) continue;
          if (!namesLabels.some((known) => sameTable(known.labelRelation, item.labelRelation, 'shared') && known.labelKey === item.labelKey && known.label === item.label)) namesLabels.push(item);
        }
      };
      const isHeld = (relation: string) => !heldTo || isBound(relation) || namesOf(relation).length > 0 || bridgeOf(relation) !== undefined;
      const holdsNoRows = () => `a period ${heldTo!.length === 1 ? 'it holds' : 'they hold'} no rows for has no data`;
      const heldOutside = (outside: string[]) => {
        const names = [...new Set(namesLabels.map((item) => item.labelRelation))];
        const between = bridges.map((item) => item.relation);
        return `the drafted SQL reads ${outside.join(', ')}; the question named ${namedRead.join(', ')}, so this reading reads only ${heldTo!.join(', ')}${between.length ? `, and ${between.join(', ')} to join them` : ''}${names.length ? `, and ${names.join(', ')} for the names of its keys` : ''}, and ${holdsNoRows()}`;
      };
      // What a statement may read under the hold: every table it reads is held or names a held table's keys, it
      // reads the table the question named, and from a names table it takes only the names and the join column.
      const heldStatementProblem = (read: string[], columns?: Array<{ relation?: string; column: string }>): string | undefined => {
        if (!heldTo) return undefined;
        const outside = read.filter((relation) => !isHeld(relation));
        if (outside.length > 0) return heldOutside(outside);
        const unread = namedRead.filter((named) => !read.some((relation) => sameTable(relation, named, 'shared')));
        if (unread.length > 0) return `the drafted SQL does not read ${unread.join(', ')}; the question named it, so this reading takes its figures, dates and filters from ${unread.join(', ')}, and ${holdsNoRows()}`;
        const namesRead = read.filter((relation) => !isBound(relation));
        if (!columns || namesRead.length === 0) return undefined;
        const plain = (name: string) => name.replace(/["`[\]]/g, '').toLowerCase();
        const holds = (relation: string, column: string) => knownColumns(relation).some((known) => plain(known) === plain(column));
        const misused: Array<{ relation: string; column: string }> = [];
        for (const item of columns) {
          // A column whose table is not written is the held table's when that table has it.
          const owner = item.relation
            ? namesRead.find((relation) => sameTable(relation, item.relation, 'shared'))
            : read.some((relation) => isBound(relation) && holds(relation, item.column)) ? undefined : namesRead.find((relation) => holds(relation, item.column));
          if (!owner) continue;
          const allowed = [...namesOf(owner).flatMap((label) => [label.labelKey, label.label]), ...(bridgeOf(owner)?.columns ?? [])].map(plain);
          if (!allowed.includes(plain(item.column)) && !misused.some((known) => sameTable(known.relation, owner, 'shared') && plain(known.column) === plain(item.column))) misused.push({ relation: owner, column: item.column });
        }
        if (misused.length === 0) return undefined;
        const owners = [...new Set(misused.map((item) => item.relation))];
        const purposes = [
          ...(owners.some((owner) => bridgeOf(owner)) ? [`to join ${heldTo.join(', ')}`] : []),
          ...(owners.some((owner) => namesOf(owner).length > 0) ? [`for the names of the keys of ${heldTo.join(', ')}`] : []),
        ];
        return `the drafted SQL uses ${misused.map((item) => item.column).join(', ')} of ${owners.join(', ')}, which this reading reads only ${purposes.join(' and ')}; its figures, dates and filters come from ${heldTo.join(', ')}`;
      };
      if (heldTo) {
        relations = [...heldTo];
        hostStep({ phase: 'schema', title: `Read only ${heldTo.join(', ')}: the question named ${namedRead.join(', ')}`, state: 'done', detail: `this reading reads no other table, except one on a modeled route between its tables, for the join, and one that names its keys, for the names; ${holdsNoRows()}` });
      }
      const reachesReading = (candidate: string) => joinsAnyRelation(candidate, readingRelations, sourceColumns);
      // Tables that share a key with the reading's tables come first; the rest
      // stay available. Whether a table is "right" is the AI's call, disclosed.
      // On a modeled project the Modeling map decides reach: a table on the map
      // reaches the reading only through modeled relationships (two hops at
      // most), so a table that merely shares a column name ranks last.
      const modeledEdges = readingRelations.length > 0 ? modelingRelationshipEdges(deps.getManifest().manifest) : [];
      const onMap = (name: string) => modeledEdges.some((edge) => sameTable(edge.fromRelation, name, 'tail') || sameTable(edge.toRelation, name, 'tail'));
      const reachOf = (name: string): number => {
        if (modeledEdges.length > 0 && onMap(name)) {
          return readingRelations.some((relation) => sameTable(relation, name, 'tail') || modeledJoinPaths([name, relation], modeledEdges, { maxHops: 2, maxAdded: 2 }).paths.length > 0) ? 2 : 0;
        }
        return reachesReading(name) ? 1 : 0;
      };
      const rankByReach = (names: string[]): string[] => names.map((name, index) => ({ name, index, reach: reachOf(name) })).sort((left, right) => right.reach - left.reach || left.index - right.index).map((item) => item.name);
      const catalogPick = (text: string, exclude: string[], max: number, objectTypes: string[] = ['dbt_column', 'dbt_model', 'dbt_source', 'warehouse_table']): string[] => {
        if (!deps.searchCatalog || !text.trim()) return [];
        try {
          // Tables that reach the reading's facts are ranked first.
          const hits = deps.searchCatalog(request, view.envelope, text, { objectTypes, limit: 40 });
          return rankByReach(relationsFromCatalogHits(hits, view.source, exclude, 12)).slice(0, max);
        } catch { return []; }
      };
      // THE TABLE INDEX (table-index.ts): a warehouse-first schema too large to
      // show whole, so the model chooses from one line per table.
      const indexSource = warehouseFirstCatalog(deps.getManifest().manifest, deps.projectRoot)
        ? view.source ?? (await baseSourceFor(connection).catch(() => undefined))?.source
        : undefined;
      const indexRelations = (indexSource?.relations ?? []).map((item) => ({
        name: (item.binding ? physicalRelationText(item.binding) : [item.schema, item.name].filter(Boolean).join('.')),
        ...(item.description ? { description: item.description } : {}),
        columns: [...item.columns, ...(item.embeddedColumns ?? [])].map((column) => column.name),
      }));
      const briefChars = indexRelations.reduce((total, item) => total + item.name.length + 30 + item.columns.reduce((sum, column) => sum + column.length + 16, 0), 0);
      let indexPicked = heldTo ? [] : state.tableIndexPicks ?? [];
      if (!heldTo && briefChars > WHOLE_SCHEMA_CHARS && !state.tableIndexPicks) {
        const ranked = catalogPick(`${question} ${open} ${contextText}`, [], indexRelations.length);
        const lines = tableIndexLines(indexRelations, ranked);
        const offered = lines.map((line) => line.slice(2, line.indexOf(': ')));
        const trace = deps.dispatchOptions?.('draft', request);
        const started = Date.now();
        const dispatch: AskRunState['draftDispatches'][number] = { purpose: 'intent:tables', ms: 0, attempt: state.draftDispatches.length + 1 };
        const messages = tableIndexMessages(`${question} ${open} ${contextText}`.trim(), lines);
        try {
          const reply = await provider.generate(messages, { temperature: 0, ...(trace?.options ?? {}), ...(request.signal ? { signal: request.signal } : {}) });
          trace?.settle('ok');
          indexPicked = parseTablePicks(reply, offered);
          Object.assign(dispatch, { reply: reply.slice(0, 1500), outcome: indexPicked.length ? 'sql' : 'declined' });
        } catch (error) {
          trace?.settle(request.signal?.aborted ? 'cancelled' : 'error', error);
          if (request.signal?.aborted) throw error;
          Object.assign(dispatch, { reply: (error instanceof Error ? error.message : String(error)).slice(0, 300), outcome: 'error' });
        } finally {
          Object.assign(dispatch, { ms: Date.now() - started, at: Date.now(), promptChars: messages.reduce((sum, message) => sum + message.content.length, 0) });
          state.draftDispatches.push(dispatch);
        }
        // A second attempt at the same question reads the same tables.
        state.tableIndexPicks = indexPicked;
      }
      if (indexPicked.length > 0) {
        for (const relation of indexPicked) {
          if (relations.length < TABLE_INDEX_PICKS && !relations.some((known) => physicalRelationIdentity(known) === physicalRelationIdentity(relation))) relations.push(relation);
        }
      }
      const catalogPicked = indexPicked.length || heldTo ? [] : catalogPick(`${question} ${open} ${contextText}`, relations, 3);
      for (const relation of catalogPicked) if (relations.length < 5) relations.push(relation);
      if (relations.length < 4 && indexPicked.length === 0 && !heldTo) {
        try {
          // THE ENVELOPE HOLDS: drafted SQL chooses among the relations this
          // request admits, not every relation in the project.
          const source = view.source ?? (await baseSourceFor(connection)).source;
          for (const relation of rankByReach(relevantRelationsForQuestion(source, `${question} ${open} ${contextText}`, 5, { splitNames: true }))) {
            if (relations.length >= 5) break;
            if (!relations.some((known) => physicalRelationIdentity(known) === physicalRelationIdentity(relation))) relations.push(relation);
          }
        } catch { /* the relations named so far stand */ }
      }
      // THE TABLES BETWEEN: when the team modeled how the chosen tables
      // connect, the tables on that route are drafted over too, and each hop
      // is shown as a preferred join. Only relations this request admits are added.
      const modeledRoutes: Array<{ name: string; certified: boolean; from: string; to: string; keys: Array<{ from: string; to: string }>; cardinality?: string }> = [];
      const bridged: string[] = [];
      const draftSource = view.source ?? (await baseSourceFor(connection).catch(() => undefined))?.source;
      const admitted = (name: string): string | undefined => {
        const found = (draftSource?.relations ?? []).find((item) => sameTable(item.binding ? physicalRelationText(item.binding) : [item.schema, item.name].filter(Boolean).join('.'), name, 'tail'));
        return found ? (found.binding ? physicalRelationText(found.binding) : [found.schema, found.name].filter(Boolean).join('.')) : undefined;
      };
      const mapEdges = modelingRelationshipEdges(deps.getManifest().manifest);
      // A MARKER TABLE brings the table its values live on.
      for (const item of heldTo ? [] : markerTables(relations, mapEdges, sourceColumns)) {
        const base = relations.find((relation) => sameTable(relation, item.base, 'tail')) ?? admitted(item.base);
        if (base && !relations.some((relation) => physicalRelationIdentity(relation) === physicalRelationIdentity(base))) { relations.push(base); bridged.push(base); }
      }
      if (relations.length >= 2) {
        try {
          const physicalOf = (name: string) => relations.find((relation) => sameTable(relation, name, 'tail')) ?? admitted(name);
          const { paths } = modeledJoinPaths(relations, mapEdges);
          for (const path of paths) {
            const through = path.through.map(admitted);
            if (through.some((relation) => !relation)) continue;
            // Held to the table the question named (B17): a route between two of the held tables, for the join only.
            if (heldTo) allowBridge(path.between, through as string[], path.edges);
            if (through.some((relation) => !isHeld(relation!))) continue;
            for (const relation of through as string[]) {
              if (!relations.some((known) => physicalRelationIdentity(known) === physicalRelationIdentity(relation))) { relations.push(relation); bridged.push(relation); }
            }
            for (const edge of path.edges) {
              const from = physicalOf(edge.fromRelation);
              const to = physicalOf(edge.toRelation);
              if (from && to) modeledRoutes.push({ name: edge.name, certified: edge.level === 'certified', from, to, keys: edge.keys, cardinality: edge.cardinality });
            }
          }
        } catch { /* the tables chosen so far stand */ }
      }
      // NAMES, NOT KEYS (key-labels.ts). The reading groups by a thing's key
      // (a store's location_id on the orders); the table that names those rows
      // is found from the Modeling map, the semantic entities or the column
      // names, read as the warehouse table, never a semantic model's bare name
      // (`locations` is not a table the warehouse has). When the chosen tables
      // do not already include it, it is added and the join is spelled out, so
      // the draft can show names. A statement that still groups by a bare key
      // is sent back once (finalize below).
      const qualifiedText = (item: NonNullable<VocabularySource['relations']>[number]) => item.binding ? physicalRelationText(item.binding) : [item.schema, item.name].filter(Boolean).join('.');
      const physicalTables = (draftSource?.relations ?? []).map(qualifiedText).filter((name) => parsePhysicalIdentifier(name).length >= 2);
      const warehouseTable = (name: string): string | undefined => {
        if (parsePhysicalIdentifier(name).length >= 2) {
          const exact = physicalTables.find((table) => physicalRelationIdentity(table) === physicalRelationIdentity(name));
          if (exact) return exact;
        }
        const matches = physicalTables.filter((table) => sameTable(table, name, 'tail'));
        return matches.length === 1 ? matches[0] : undefined;
      };
      const knownColumns = (relation: string): string[] => {
        const fromEntries = current.entries
          .filter((item) => item.kind === 'column' && (() => { const physical = entryPhysicalRelation(item); return physical !== undefined && physicalRelationIdentity(physical) === physicalRelationIdentity(relation); })())
          .map((item) => item.physical?.column ?? item.name.split('.').pop()!);
        return [...new Set([...sourceColumns(relation), ...fromEntries])];
      };
      const entityKeys: EntityKey[] = current.entries
        .filter((entry) => entry.kind === 'entity' && entry.physical?.relation && entry.physical.column)
        .map((entry) => ({ name: entry.ref.split('.').pop()!, type: entry.entityType ?? '', relation: entry.physical!.relation, column: entry.physical!.column! }));
      const probeOne = async (sql: string): Promise<boolean> => {
        if (!connection) return false;
        const options = { maxRows: 1, ...(request.signal ? { signal: request.signal } : {}), ...(request.runBudget ? { deadlineMs: Math.min(8_000, request.runBudget.remainingMs()) } : {}) };
        const result = deps.executor.executePositional
          ? await deps.executor.executePositional(sql, [], connection, options)
          : await deps.executor.executeQuery(sql, [], {}, connection, options);
        return (result.rows?.length ?? 0) > 0;
      };
      // A NAME THAT ONLY REPEATS ITS KEY NAMES NOTHING. DIM_SEASONS.SEASON_NAME holds the season itself ("2007" for
      // 2007): asking for it added a column that repeats the season while the player and the team stayed IDs
      // (new-user test V13, Q8 "2003 · 2003 · 93" and Q11). The warehouse says whether a label ever differs from
      // its key; one that never does is no label, and a key named only by it is readable as it is.
      const repeatingLabels = new Set<string>();
      const checkedLabels = new Set<string>();
      const labelId = (item: KeyLabel) => `${physicalRelationIdentity(item.labelRelation)}|${item.labelKey.toLowerCase()}|${item.label.toLowerCase()}`;
      const settleLabels = async (items: KeyLabel[]): Promise<void> => {
        for (const item of items) {
          const id = labelId(item);
          if (checkedLabels.has(id) || !connection) continue;
          checkedLabels.add(id);
          const cacheKey = `${scopedKey(connectionKey(connection), executionScope)}|${id}`;
          let differs = LABEL_DIFFERS.get(cacheKey);
          if (differs === undefined) {
            try {
              differs = await probeOne(`SELECT 1 FROM ${item.labelRelation} WHERE ${item.label} IS NOT NULL AND CAST(${item.label} AS VARCHAR(400)) <> CAST(${item.labelKey} AS VARCHAR(400)) LIMIT 1`);
              if (LABEL_DIFFERS.size > 2_000) LABEL_DIFFERS.clear();
              LABEL_DIFFERS.set(cacheKey, differs);
            } catch { differs = true; }
          }
          if (!differs) repeatingLabels.add(id);
        }
      };
      const labelsFor = (keys: KeyReference[]): KeyLabel[] => keyLabels(keys, { edges: mapEdges, entities: entityKeys, relations: physicalTables, columnsOf: knownColumns, resolve: warehouseTable })
        .filter((item) => !repeatingLabels.has(labelId(item)));
      const readingKeys: KeyReference[] = (intent?.groupBy ?? []).flatMap((group) => {
        const entry = current.get(group.ref) ?? current.resolve(group.ref);
        const keyLike = group.role === 'key' || entry?.kind === 'entity' || entry?.roles.includes('key');
        if (!entry || !keyLike || !entry.physical?.column) return [];
        const table = warehouseTable(entry.physical.relation) ?? entryPhysicalRelation(entry);
        return table ? [{ relation: table, column: entry.physical.column }] : [];
      });
      const keyLines: string[] = [];
      const namingTables: string[] = [];
      await settleLabels(keyLabels(readingKeys, { edges: mapEdges, entities: entityKeys, relations: physicalTables, columnsOf: knownColumns, resolve: warehouseTable }));
      for (const item of labelsFor(readingKeys)) {
        const missing = [item.keyRelation, item.labelRelation].filter((relation) => !relations.some((known) => physicalRelationIdentity(known) === physicalRelationIdentity(relation)));
        // Held to the table the question named (B17): only the names of its own keys.
        if (heldTo) { if (!isBound(item.keyRelation)) continue; allowNames([item]); }
        if (missing.length === 0) continue;
        for (const relation of missing) { relations.push(relation); namingTables.push(relation); }
        keyLines.push(keyLabelLine(item));
      }
      // THE THINGS THE QUESTION ASKS TO LIST ("which teams") are listed by name. When the table that names them is
      // not among the chosen tables, it is added and the draft is told where the names are before it is written
      // (new-user test V13, Q11: a count of teams per season instead of the teams); the check after the draft holds
      // every statement to it either way.
      const askedNames = (): UnlistedThing[] => unlistedAskedThings('', question, { tables: [...relations, ...physicalTables], label: labelsFor, columnsOf: knownColumns });
      await settleLabels(askedNames().map((item) => item.label));
      for (const item of askedNames()) {
        const missing = [item.label.keyRelation, item.label.labelRelation].filter((relation) => !relations.some((known) => physicalRelationIdentity(known) === physicalRelationIdentity(relation)));
        if (heldTo) { if (!isBound(item.label.keyRelation)) continue; allowNames([item.label]); }
        if (missing.length === 0) continue;
        for (const relation of missing) { relations.push(relation); namingTables.push(relation); }
        keyLines.push(askedThingLine(item));
      }
      // THE WHOLE SCHEMA WHEN IT FITS. On a warehouse-first project the synced
      // catalog is the entire account of the data, and a plain text-to-SQL
      // prompt reads every table of it. Choosing five by word overlap meant a
      // needed table was simply never shown. When every described table fits
      // the budget, the drafter sees all of them, the chosen ones first (with
      // the tables that name a grouped key, added above, among them), with the
      // keys the warehouse declares. Above the budget it chooses as before.
      const warehouseKeys = warehouseFirstCatalog(deps.getManifest().manifest, deps.projectRoot);
      const hasMeaningFiles = deps.projectRoot ? meaningFilesHaveWords(readMeaningFiles(deps.projectRoot)) : false;
      // WHAT THE COLUMNS HOLD, when the project opted in (agent.valueProfile)
      // and the profile describes this catalog: a few stored values or the
      // range beside each column. The values reach the provider with this
      // prompt, which is why it is opt-in and never under a host.
      const valueProfile = warehouseKeys && deps.valueProfileAllowed?.() === true
        ? readValueProfile(deps.projectRoot, deps.getManifest().manifest?.dbtProvenance?.warehouseCatalogFingerprint)
        : undefined;
      const profiled = new Map(Object.entries(valueProfile?.relations ?? {}).map(([relation, columns]) => [physicalRelationIdentity(relation), new Map(Object.entries(columns).map(([column, profile]) => [column.toLowerCase(), profile]))]));
      const columnCard = (item: VocabularyEntry): string => {
        const card = renderCard(item);
        const relation = entryPhysicalRelation(item);
        if (!profiled.size || !relation) return card;
        const column = (item.physical?.column ?? item.name.split('.').pop() ?? '').toLowerCase();
        return `${card}${renderColumnProfile(profiled.get(physicalRelationIdentity(relation))?.get(column))}`;
      };
      // The values take room: the whole schema may be larger when they are shown.
      const wholeSchemaChars = profiled.size ? WHOLE_SCHEMA_WITH_VALUES_CHARS : WHOLE_SCHEMA_CHARS;
      let wholeSchema = false;
      // THE REST IN BRIEF. Above the budget the chosen tables keep their detail
      // and every other table is one line of column names and types, with its
      // keys. Word overlap can miss a table ("revenue" is no table's name), and
      // a table the drafter never sees is a table it says does not exist.
      const chosenTables = new Set(relations.map((relation) => physicalRelationIdentity(relation)));
      const briefRelations = new Set<string>();
      const declaredKeyLines = (relation: string): string[] => {
        const declared = warehouseKeys?.keysOf(relation);
        // A foreign key names the table it points at as the cards spell it.
        const shownAs = (target: string) => { const table = warehouseKeys?.keysOf(target); return (table && relations.find((known) => warehouseKeys?.keysOf(known) === table)) ?? target; };
        return [
          // What one row is, and how this table points at others, as the
          // warehouse declares them (warehouse-first projects only).
          ...(declared?.primaryKey ? [`  primary key (${declared.primaryKey.join(', ')}): one row per ${declared.primaryKey.join(', ')}`] : []),
          ...(declared?.foreignKeys ?? []).map((key) => `  foreign key (${key.columns.join(', ')}) references ${shownAs(key.references.relation)} (${key.references.columns.join(', ')})`),
        ];
      };
      const briefColumns = new Map<string, string[]>();
      // A table's columns in one line, from the warehouse catalog when it is
      // synced, else from the columns this request has described.
      const describedColumns = (relation: string): string[] => current.entries
        .filter((item) => { if (item.kind !== 'column') return false; const physical = entryPhysicalRelation(item); return physical !== undefined && physicalRelationIdentity(physical) === physicalRelationIdentity(relation); })
        .map((item) => [item.physical?.column ?? item.name.split('.').pop()!, item.dataType].filter(Boolean).join(' '));
      const briefCard = (relation: string): string => `- executable relation:${relation} [in brief]: ${(briefColumns.get(physicalRelationIdentity(relation)) ?? describedColumns(relation)).join(', ')}`;
      if (warehouseKeys && !heldTo) {
        const described = current.entries
          .filter((item) => item.kind === 'relation' && entryPhysicalRelation(item) !== undefined && current.entries.some((column) => column.kind === 'column' && samePhysicalEntry(column, item)))
          .map((item) => entryPhysicalRelation(item)!);
        const keyChars = (names: string[]) => names.reduce((total, relation) => total + declaredKeyLines(relation).join('\n').length + 1, 0);
        const size = current.entries.filter((item) => item.kind === 'column').reduce((total, item) => total + columnCard(item).length + 1, 0) + described.length * 160 + keyChars(described);
        const unseen = described.filter((relation) => !relations.some((known) => physicalRelationIdentity(known) === physicalRelationIdentity(relation)));
        if (unseen.length > 0 && size <= wholeSchemaChars) {
          relations.push(...unseen);
          wholeSchema = true;
        } else if (unseen.length > 0) {
          let chosenSize = 0;
          for (const item of current.entries) {
            const physical = item.kind === 'column' ? entryPhysicalRelation(item) : undefined;
            if (!physical) continue;
            const identity = physicalRelationIdentity(physical);
            const named = [item.physical?.column ?? item.name.split('.').pop()!, item.dataType].filter(Boolean).join(' ');
            const columns = briefColumns.get(identity);
            if (columns) columns.push(named);
            else briefColumns.set(identity, [named]);
            if (chosenTables.has(identity)) chosenSize += columnCard(item).length + 1;
          }
          const briefChars = (names: string[]) => names.reduce((total, relation) => total + briefCard(relation).length + 1, 0) + keyChars(names);
          // Every table is always listed: a chosen table past its budget goes in brief too.
          const chosenChars = chosenSize + relations.length * 160 + keyChars(relations);
          const reserved = chosenChars <= DRAFT_TABLES_CHARS ? chosenChars : DRAFT_TABLES_CHARS + briefChars(relations);
          if (reserved + briefChars(unseen) <= wholeSchemaChars) {
            for (const relation of unseen) briefRelations.add(physicalRelationIdentity(relation));
            relations.push(...unseen);
            wholeSchema = true;
          }
        }
      }
      // THE WHOLE MODEL (RFC 0012, F1). A project with a business model shows
      // the drafter every table the model answers from: the tables its
      // entities bind, less the ones a person deprecated and the look-alikes a
      // drafted pick says to use another instead of, the chosen ones first.
      // Choosing a few by word overlap left the right table out of 17 of 40
      // fresh NBA questions on a dbt project whose drafted model named it.
      // Only a model small enough to read whole. A larger one, at enterprise
      // scale, is shown one subject area at a time (model-at-scale design S6):
      // the areas the question belongs to, and the Shared tables they join,
      // within the same budget; when no area matches, search chooses as before.
      let wholeModel = 0;
      let routed: ModelRoute | undefined;
      // Tables outside the model the reading named, shown in brief beside a routed area (R3).
      const outsideBrief = new Set<string>();
      if (!wholeSchema && !heldTo) {
        const builtManifest = deps.getManifest().manifest;
        // A dbt-bound table by the relation dbt builds; a warehouse-bound one
        // (hybrid or warehouse-first) by its own relation.
        // A warehouse-bound table not in the vocabulary (a hybrid project's
        // warehouse tables) is shown by its own relation, as the catalog
        // search names it.
        const relationEntries = current.entries.filter((entry) => entry.kind === 'relation');
        const entryFor = (name: string | undefined) => {
          const model = normalizeRelationName(name);
          if (!model) return undefined;
          // By the vocabulary's own name, else by schema and table (a warehouse
          // relation spelled with its database).
          return relationEntries.find((entry) => entry.model === model) ?? relationEntries.find((entry) => sameTable(entryPhysicalRelation(entry) ?? entry.model, model, 'tail'));
        };
        const relationOfEntity = (entity: { dbtUniqueId: string; relation?: string }): string | undefined => {
          const item = entryFor(builtManifest?.dbtProvenance?.nodes[entity.dbtUniqueId]?.relation ?? entity.relation);
          if (item) return entryPhysicalRelation(item);
          return entity.relation && !entity.dbtUniqueId.startsWith('model.') ? entity.relation : undefined;
        };
        const modeledEntities = Object.values(builtManifest?.modeling?.entities ?? {});
        const answerRelations = [...new Set(modeledEntities
          .filter((entity) => entity.status !== 'deprecated' && !entity.useInstead)
          .map(relationOfEntity)
          .filter((relation): relation is string => Boolean(relation)))];
        const unseenOf = (list: string[]) => list.filter((relation) => !relations.some((known) => physicalRelationIdentity(known) === physicalRelationIdentity(relation)));
        if (answerRelations.length > 0 && answerRelations.length <= WHOLE_MODEL_TABLES) {
          relations.push(...unseenOf(answerRelations));
          wholeModel = answerRelations.length;
        } else if (answerRelations.length > WHOLE_MODEL_TABLES && process.env.ZLENS_ASK_AREA_ROUTING !== 'off') {
          // A join names its tables by record key, qualified id, or a local id unique in the model.
          const byReference = new Map<string, (typeof modeledEntities)[number]>();
          const localIds = new Map<string, number>();
          for (const [key, entity] of Object.entries(builtManifest?.modeling?.entities ?? {})) {
            byReference.set(key, entity);
            if (entity.qualifiedId) byReference.set(entity.qualifiedId, entity);
            localIds.set(entity.localId ?? entity.id, (localIds.get(entity.localId ?? entity.id) ?? 0) + 1);
          }
          for (const entity of modeledEntities) if (localIds.get(entity.localId ?? entity.id) === 1) byReference.set(entity.localId ?? entity.id, entity);
          const joins = Object.values(builtManifest?.modeling?.relationships ?? {}).flatMap((relationship): Array<[string, string]> => {
            const from = byReference.get(relationship.from);
            const to = byReference.get(relationship.to);
            const a = from ? relationOfEntity(from) : undefined;
            const b = to ? relationOfEntity(to) : undefined;
            return a && b ? [[a, b]] : [];
          });
          const routeInput = {
            groups: modelAnswerGroups(builtManifest, relationOfEntity, (relation) => entryFor(relation)?.columns ?? [], (relation) => entryFor(relation)?.description),
            question: `${question} ${open}`,
            anchors: [...relations],
            joins,
            budget: WHOLE_MODEL_TABLES,
            // Search names a table with its database, the model by schema and table.
            same: (a: string, b: string) => sameTable(a, b, 'tail'),
          };
          let route = routeQuestionToAreas(routeInput);
          // AN AREA TOO LARGE TO SHOW WHOLE (ask-area-ranking design, R2): the
          // model chooses from one line per table of the chosen areas, as it
          // does for a warehouse schema too large to show, and the question's
          // words order the rest. Words alone missed the right table when the
          // question's words were not the tables' (10 of 29 GitLab questions
          // reworded; the pick found 28). A failed call leaves the words to it.
          if (route.pool.length > WHOLE_MODEL_TABLES) {
            if (!state.areaPicks) {
              const lines = tableIndexLines(route.pool.map((relation) => ({ name: relation, ...(entryFor(relation)?.description ? { description: entryFor(relation)!.description! } : {}), columns: [...(entryFor(relation)?.columns ?? [])] })), route.relations);
              const offered = lines.map((line) => line.slice(2, line.indexOf(': ')));
              const trace = deps.dispatchOptions?.('draft', request);
              const started = Date.now();
              const dispatch: AskRunState['draftDispatches'][number] = { purpose: 'intent:tables', ms: 0, attempt: state.draftDispatches.length + 1 };
              const messages = tableIndexMessages(`${question} ${open} ${contextText}`.trim(), lines);
              try {
                const reply = await provider.generate(messages, { temperature: 0, ...(trace?.options ?? {}), ...(request.signal ? { signal: request.signal } : {}) });
                trace?.settle('ok');
                const picks = parseTablePicks(reply, offered);
                state.areaPicks = picks.length ? { picks, offered: offered.length } : { picks: [], offered: offered.length, failed: 'its reply named no table of the index' };
                Object.assign(dispatch, { reply: reply.slice(0, 1500), outcome: picks.length ? 'sql' : 'declined' });
              } catch (error) {
                trace?.settle(request.signal?.aborted ? 'cancelled' : 'error', error);
                if (request.signal?.aborted) throw error;
                state.areaPicks = { picks: [], offered: offered.length, failed: 'the call failed' };
                Object.assign(dispatch, { reply: (error instanceof Error ? error.message : String(error)).slice(0, 300), outcome: 'error' });
              } finally {
                Object.assign(dispatch, { ms: Date.now() - started, at: Date.now(), promptChars: messages.reduce((sum, message) => sum + message.content.length, 0) });
                state.draftDispatches.push(dispatch);
              }
            }
            if (state.areaPicks.picks.length) route = routeQuestionToAreas({ ...routeInput, picks: state.areaPicks.picks });
          }
          if (route.relations.length > 0) {
            // THE CARDS' ORDER (R3): the AI's picks first, then what search
            // and the reading chose that the model holds, then the area by
            // the question's words. A table outside the model the reading
            // named (a raw source sharing a word, as `RAW.cornerstone.users`
            // did on GitLab) goes last and in brief, unless the catalog search
            // also found it: it took the room the area's tables needed.
            const inModel = (relation: string) => answerRelations.some((known) => sameTable(known, relation, 'tail'));
            const picked = (relation: string) => (state.areaPicks?.picks ?? []).some((pick) => sameTable(pick, relation, 'tail'));
            const outside = relations.filter((relation) => !inModel(relation) && !catalogPicked.includes(relation));
            const ordered = [...route.relations.filter(picked), ...relations.filter((relation) => !outside.includes(relation)), ...route.relations.filter((relation) => !picked(relation)), ...outside];
            relations = ordered.filter((relation, index) => ordered.findIndex((other) => physicalRelationIdentity(other) === physicalRelationIdentity(relation)) === index);
            for (const relation of outside) outsideBrief.add(physicalRelationIdentity(relation));
            routed = route;
          }
        }
      }
      if (relations.length === 0) {
        // NO TABLES AT ALL is a setup problem, said as one: "nothing matches"
        // would read as an answer about the data (ZLens 0.1.0 e2e, F3).
        const readable = (view.source ?? (await baseSourceFor(connection).catch(() => undefined))?.source)?.relations?.length ?? 0;
        if (readable === 0) {
          const builtManifest = deps.getManifest().manifest;
          const modelingMode = builtManifest?.modeling?.mode;
          const warehouseModeling = modelingMode === 'warehouse-first' || modelingMode === 'hybrid' || Boolean(builtManifest?.dbtProvenance?.warehouseCatalogPath);
          return {
            unavailable: true,
            error: warehouseModeling
              ? 'this project lists no tables Ask may read: warehouse modeling is on (modeling.mode in dql.config.json) and no warehouse catalog has been synced yet. Sync the schema from Settings, run `zlens sync warehouse`, or apply the dbt project from Settings → Project & dbt'
              : 'this project lists no tables Ask may read for this request. Check that the dbt manifest is readable (target/manifest.json) or sync the warehouse schema from Settings',
          };
        }
        return { error: `none of the ${readable} tables this project lists could be chosen from the words of the question; name a table or a field` };
      }
      // A TABLE A PERSON MARKED DEPRECATED (the modeled entity that binds it)
      // is left out of the draft unless the question names it or nothing else
      // is left: the team said not to answer from its rows.
      const relationEntryOf = (relation: string) => current.entries.find((item) => item.kind === 'relation' && entryPhysicalRelation(item) !== undefined && physicalRelationIdentity(entryPhysicalRelation(item)!) === physicalRelationIdentity(relation));
      const askedText = question.toLowerCase();
      // Named by the question, or, for a research or series reading, by the user's own question (B17, B21).
      const questionNames = (relation: string) => askedText.includes(((tableName(relation) || relation)).replace(/["`\[\]]/g, '').toLowerCase())
        || userNamed.some((named) => sameTable(named, relation, 'shared'));
      const deprecatedLeftOut = heldTo ? [] : relations.filter((relation) => relationEntryOf(relation)?.deprecated === true
        && !questionNames(relation));
      if (deprecatedLeftOut.length > 0 && deprecatedLeftOut.length < relations.length) {
        relations = relations.filter((relation) => !deprecatedLeftOut.includes(relation));
      } else deprecatedLeftOut.length = 0;
      // A DRAFTED TABLE PICK (RFC 0012): a table the drafted model says
      // another holds better (wider coverage, no repeated rows, a later
      // layer) is swapped for that one, unless the question names it. A
      // preference, not a removal: a person confirms it by deprecating.
      const preferred: string[] = [];
      relations = relations.flatMap((relation) => {
        if (heldTo || questionNames(relation)) return [relation];
        let target: string | undefined;
        let reason: string | undefined;
        for (let entry = relationEntryOf(relation), hops = 0; entry?.useInstead && hops < 3; hops += 1) {
          const next = current.entries.find((item) => item.kind === 'relation' && item.model === entry!.useInstead!.relation);
          const physical = next ? entryPhysicalRelation(next) : undefined;
          if (!next || !physical) break;
          reason = reason ?? entry.useInstead.reason;
          target = physical;
          entry = next;
        }
        if (!target || physicalRelationIdentity(target) === physicalRelationIdentity(relation)) return [relation];
        preferred.push(`${target} instead of ${relation}${reason ? ` (${reason})` : ''}`);
        return relations.some((other) => physicalRelationIdentity(other) === physicalRelationIdentity(target!)) ? [] : [target];
      });
      relations = relations.filter((relation, index) => relations.findIndex((other) => physicalRelationIdentity(other) === physicalRelationIdentity(relation)) === index);
      const needsColumns = relations.filter((relation) => {
        const entry = current.entries.find((item) => item.kind === 'relation' && entryPhysicalRelation(item) !== undefined && physicalRelationIdentity(entryPhysicalRelation(item)!) === physicalRelationIdentity(relation));
        return !entry || entry.physical?.binding?.columnCompleteness !== 'complete' || !current.entries.some((item) => item.kind === 'column' && samePhysicalEntry(item, entry));
      });
      if (needsColumns.length > 0) {
        // Tables the Modeling map added come first: they are how the others
        // join, and a table without described columns is dropped below.
        // On a model too large to show whole, every chosen table is described,
        // not five: on GitLab's 4,742 tables the SQL writer was told it saw a
        // 30-table area and got 4 to 11 tables, and tables the catalog search
        // had found were dropped without a word (ask-area-ranking design, R1).
        // The columns stay in this request's vocabulary: a later question
        // reads only the tables it chooses. A model shown whole keeps five for
        // now: describing more changes what the jaffle golden suite's recorded
        // drafts were written from, and widening it there waits for a live
        // re-record.
        const ordered = [...needsColumns.filter((relation) => bridged.includes(relation) || namingTables.includes(relation)), ...needsColumns.filter((relation) => !bridged.includes(relation) && !namingTables.includes(relation))];
        try {
          const found = await describeRelations(ordered, wholeModel ? 5 : DRAFT_DESCRIBE_TABLES);
          if (found.length > 0) {
            current = mergeDiscoveredRelations(current, found);
            requestVocabulary = current;
          }
        } catch { /* draft over what is already described */ }
      }
      // THE TABLES' CARDS, in the order chosen: each table in full while the
      // draft's table budget lasts, then in brief (one line of column names
      // and types) rather than cut part-way. A routed subject area may take the
      // whole-schema budget: thirty GitLab tables in brief are about 22,000
      // characters (ask-area-ranking design, R1). A whole warehouse schema
      // keeps its own rule: in full while it fits, else the rest in brief.
      const tableCards = (list: string[]) => {
        const cards: string[] = [];
        const full: string[] = [];
        const brief: string[] = [];
        const cut: string[] = [];
        let chars = 0;
        const cap = wholeSchema ? wholeSchemaChars : routed ? WHOLE_SCHEMA_CHARS : DRAFT_TABLES_CHARS;
        for (const relation of list) {
          const entry = current.entries.find((item) => {
            if (item.kind !== 'relation') return false;
            const physical = entryPhysicalRelation(item);
            return physical !== undefined && physicalRelationIdentity(physical) === physicalRelationIdentity(relation);
          });
          const fullCard = [
            // What a table is, in a warehouse's, a person's or a draft's words,
            // once the project keeps meaning files. A project without them
            // keeps the prompt it had.
            entry ? `- executable relation:${relation} [${entry.physical?.binding?.columnCompleteness ?? 'partial'} columns; logical ${entry.physical?.binding?.logicalRelation ?? entry.model ?? relation}]${hasMeaningFiles && entry.description ? ` ${entry.description.replace(/\s+/g, ' ').slice(0, 400)}` : ''}${modeledMeaning(entry)}` : `- executable relation:${relation}`,
            ...current.entries.filter((item) => item.kind === 'column' && samePhysicalEntry(item, entry)).map((item) => columnCard(item)),
            ...declaredKeyLines(relation),
          ];
          const overflow = chars + fullCard.join('\n').length + 1 > DRAFT_TABLES_CHARS;
          const inBrief = briefRelations.has(physicalRelationIdentity(relation)) || outsideBrief.has(physicalRelationIdentity(relation)) || (overflow && (!wholeSchema || briefRelations.size > 0));
          const lines = inBrief ? [briefCard(relation), ...declaredKeyLines(relation)] : fullCard;
          let shown = 0;
          for (const line of lines) { if (chars + line.length > cap) break; cards.push(line); chars += line.length + 1; shown += 1; }
          (shown === 0 ? cut : inBrief ? brief : full).push(relation);
        }
        return { cards, full, brief, cut };
      };
      // A TABLE SPELLED WITHOUT ITS DATABASE. A hybrid project's warehouse
      // entry can name a model table `schema.table` while the warehouse
      // describes it as `database.schema.table`, so its columns never matched
      // and the table was dropped: in the 95-table NBA crowd, none of the
      // NBA area's routed tables reached the SQL writer. A table already shown
      // under a fuller spelling is that one; else the one fuller spelling the
      // warehouse described stands in for it. Two databases describing it
      // leave it as it was (ask-area-ranking design, R1).
      const describedSpellings = [...new Set(current.entries.filter((item) => item.kind === 'column').map((item) => entryPhysicalRelation(item)).filter((relation): relation is string => Boolean(relation)))];
      relations = relations.flatMap((relation) => {
        if (describedColumns(relation).length > 0) return [relation];
        if (relations.some((other) => other !== relation && sameTable(other, relation, 'shared') && describedColumns(other).length > 0)) return [];
        const fuller = describedSpellings.filter((known) => sameTable(known, relation, 'shared'));
        return fuller.length === 1 ? [fuller[0]!] : [relation];
      });
      relations = relations.filter((relation, index) => relations.findIndex((other) => physicalRelationIdentity(other) === physicalRelationIdentity(relation)) === index);
      // Only tables whose columns are known can be drafted over; the step
      // names the ones left out, so nothing is dropped without a word.
      const unread = relations.filter((relation) => describedColumns(relation).length === 0);
      relations = relations.filter((relation) => describedColumns(relation).length > 0);
      if (relations.length === 0) return { unavailable: true, error: 'the tables that match the question could not be described on this connection' };
      const plan = tableCards(relations);
      // The step counts what the SQL writer read. A table cut for room is
      // named in the detail, not counted as shown: GitLab's routed steps said
      // "the 30 tables it answers from, and 8 more" over 21 tables.
      const inPrompt = relations.filter((relation) => !plan.cut.includes(relation));
      const reachedWriter = (list: string[]) => list.filter((relation) => inPrompt.some((known) => physicalRelationIdentity(known) === physicalRelationIdentity(relation) || sameTable(known, relation, 'shared')));
      const routedChosen = routed ? routed.relations.length - routed.shared.length : 0;
      const routedTables = routed ? reachedWriter(routed.relations.filter((relation) => !routed!.shared.includes(relation))).length : 0;
      const routedShared = routed ? reachedWriter(routed.shared).length : 0;
      const room = plan.brief.length ? ` (${plan.full.length} in full, ${plan.brief.length} in brief)` : '';
      hostStep({ phase: 'schema', title: routed ? `Showed the ${routed.groups.map((group) => group.name).join(' and ')} area${routed.groups.length === 1 ? '' : 's'}: ${routedTables === routedChosen ? `the ${routedTables} table${routedTables === 1 ? '' : 's'}` : `${routedTables} of the ${routedChosen} tables`} ${routed.groups.length === 1 ? 'it answers' : 'they answer'} from${routedShared ? `, and ${routedShared} Shared table${routedShared === 1 ? '' : 's'} ${routedTables === 1 ? 'it joins' : 'they join'}` : ''}${inPrompt.length > routedTables + routedShared ? `, and ${inPrompt.length - routedTables - routedShared} more the question needs` : ''}${room}` : wholeModel && !wholeSchema ? `Showed the whole model: the ${wholeModel} table${wholeModel === 1 ? '' : 's'} it answers from${relations.length > wholeModel ? `, and ${relations.length - wholeModel} more the question needs` : ''}` : wholeSchema ? `Showed the whole schema: all ${relations.length} tables${briefRelations.size ? ', the rest in brief' : ''}${relations.some((relation) => { const keys = warehouseKeys?.keysOf(relation); return Boolean(keys?.primaryKey || keys?.foreignKeys.length); }) ? ', with the keys the warehouse declares' : ''}` : `Chose ${relations.length === 1 ? 'the table' : 'the tables'} ${relations.join(', ')}`, state: 'done', relations: inPrompt, detail: `picked from ${indexPicked.length ? `a one-line index of ${indexRelations.length} tables, by AI` : refs.length ? 'the fields the reading named' : 'the words of the question'}${catalogPicked.length ? `; found by the catalog search: ${catalogPicked.join(', ')}` : ''}${bridged.length ? `; added to connect them over modeled relationships: ${bridged.join(', ')}` : ''}${namingTables.length ? `; added because they name what the answer groups by: ${namingTables.join(', ')}` : ''}${needsColumns.length ? `; columns of ${needsColumns.slice(0, 4).join(', ')} read from the warehouse` : ''}${deprecatedLeftOut.length ? `; left out as deprecated in the model: ${deprecatedLeftOut.join(', ')}` : ''}${preferred.length ? `; used as the drafted table pick: ${preferred.join('; ')}` : ''}${routed && state.areaPicks ? (state.areaPicks.picks.length ? `; the AI chose ${state.areaPicks.picks.join(', ')} from the area's index of ${state.areaPicks.offered} tables, and the question's words ordered the rest` : `; ordered by the question's words: the AI pick from the area's index of ${state.areaPicks.offered} tables gave none (${state.areaPicks.failed})`) : ''}${outsideBrief.size ? `; in brief, outside the model: ${relations.filter((relation) => outsideBrief.has(physicalRelationIdentity(relation))).join(', ')}` : ''}${unread.length ? `; left out, no columns could be read in time: ${unread.join(', ')}` : ''}${plan.cut.length ? `; left out, no room in the prompt: ${plan.cut.join(', ')}` : ''}` });
      // THE CONTEXT THE DRAFT READS: what the user said, the previous reading,
      // and what the project says about this data (domain notes, business
      // terms the question uses, approved hints).
      const spoken = ` ${question} ${contextText} `.toLowerCase();
      const termLines = current.entries
        .filter((entry) => entry.kind === 'term' && [entry.name, entry.label ?? '', ...entry.aliases].some((name) => name.length > 2 && spoken.includes(name.toLowerCase())))
        .slice(0, 5)
        .map((entry) => `- business term ${entry.label ?? entry.name}: ${[entry.description, ...(entry.rules ?? [])].filter(Boolean).join(' ').slice(0, 300)}`);
      const draftedTerms = current.entries
        .filter((entry) => entry.kind === 'term' && entry.description?.startsWith('AI draft:') && termLines.some((line) => line.startsWith(`- business term ${entry.label ?? entry.name}:`)))
        .map((entry) => entry.label ?? entry.name);
      // THE MODEL'S RULES for the domains of the chosen tables' entities: which
      // rows count, what a code means, how not to fan out. Rules that name a
      // chosen table come first.
      const chosenDomains = new Set(relations.map((relation) => relationEntryOf(relation)?.domain).filter((domain): domain is string => Boolean(domain)));
      const chosenNames = relations.map((relation) => ((tableName(relation) || relation)).replace(/["`\[\]]/g, '').toLowerCase());
      // A rule that names a chosen table is the drafter's to read whatever domain it was filed under: tables read
      // straight from a warehouse may carry no domain, which left every rule out (new-user test B1, V7 retest).
      const modelRuleLines = Object.values(deps.getManifest().manifest?.modeling?.rules ?? {})
        .filter((rule) => (chosenDomains.has(rule.domain) || chosenNames.some((name) => rule.expression.toLowerCase().includes(name))) && rule.expression.trim() && rule.status !== 'deprecated')
        .map((rule) => ({ rule, named: chosenNames.some((name) => rule.expression.toLowerCase().includes(name)) }))
        .sort((a, b) => Number(b.named) - Number(a.named) || a.rule.localId.localeCompare(b.rule.localId))
        .slice(0, MODEL_RULES_IN_DRAFT)
        .map(({ rule }) => `- model rule ${rule.localId}: ${clipText(rule.expression, MODEL_RULE_CHARS)}`);
      // A year the question states is the period of that number, for every kind of row, unless it says "calendar
      // year": the model rule above says which calendar year some rows fall in, not how a stated year is read (V2).
      const statedSeasonLines = modelRuleLines.length ? calendarAfterRules(deps.getManifest().manifest?.modeling?.rules).flatMap((rule) => {
        const years = [...new Set([...question.matchAll(/(?<![\d-])((?:19|20)\d{2})(?![\d-])/g)].map((match) => match[1]!))].filter((year) => !asksCalendarYear(question, year));
        return years.length ? [`- a year the question states is ${rule.column} of that number (${years.map((year) => `"${year}" is ${rule.column} = ${year}`).join(', ')}), for every kind of row, also the ones that fall in the calendar year after their ${rule.column}; only a question that says "calendar year" means the calendar year`] : [];
      }).slice(0, 1) : [];
      // KINDS OF ROWS a coded key tells apart (a game type), for the tables in this draft: a kind the question
      // names is filtered on, and a question that names none counts every kind (new-user test V8 retest: playoff
      // and preseason questions lost their kind, and "the 2012 season" was read as the regular season only).
      const readsKindsOf = (tables: string[], kinds: CodeKinds) => tables.some((relation) => knownColumns(relation).some((column) => holdsCode(column, kinds.code)))
        || summaryKindsRead(deps.getManifest().manifest?.modeling?.rules, tables).some((item) => item.code.toLowerCase() === kinds.code.toLowerCase());
      // When each kind's rows fall, and what a reader calls each kind: named beside the reading, waited for here
      // only while the run can spare it.
      const withKindDates = async (kinds: CodeKinds): Promise<CodeKinds> => {
        if (!connection) return kinds;
        const dates = await kindDatesOf(kinds, relations);
        const key = kindNamesKey(connection, kinds, executionScope);
        const pending = KIND_NAMES.get(key)?.pending ?? nameKinds(kinds, dates);
        if (pending) {
          // Never at the cost of the draft: it must still start inside the window.
          const spare = Math.min(20_000, dispatchWindow() - 40_000);
          if (spare > 0) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            await Promise.race([pending, new Promise<void>((resolve) => { timer = setTimeout(resolve, spare); timer.unref?.(); })]);
            if (timer) clearTimeout(timer);
          }
        }
        const named = KIND_NAMES.get(key);
        return {
          ...kinds,
          ...(dates ? { dates } : {}),
          // A name the rule writes is the project's own and wins.
          ...(named?.names || kinds.names ? { names: { ...(named?.names ?? {}), ...(kinds.names ?? {}) } } : {}),
          ...(named?.words ? { words: named.words } : {}),
        };
      };
      const codeKinds: CodeKinds[] = [];
      for (const kinds of codeKindsFrom(deps.getManifest().manifest?.modeling?.rules)) codeKinds.push(readsKindsOf(relations, kinds) ? await withKindDates(kinds) : kinds);
      const kindLines = codeKinds.filter((kinds) => readsKindsOf(relations, kinds)).map(kindsContextLine);
      const briefing = view.pack?.domainBriefing;
      const hintLines = (view.pack?.appliedHints ?? []).slice(0, 5)
        .map((hint) => hint.lesson?.rule || hint.guidance)
        .filter((rule): rule is string => Boolean(rule))
        .map((rule) => `- approved hint: ${rule.slice(0, 300)}`);
      // A GOVERNED METRIC the question or the reading names is computed the
      // governed way: its definition is part of the context, never re-invented.
      const measureRefs = new Set(intent ? intent.measures.flatMap((measure) => measure.derived ? [measure.derived.numerator, measure.derived.denominator] : [measure.ref]) : []);
      const metricLines = current.entries
        .filter((entry) => (entry.kind === 'metric' || entry.kind === 'measure') && (measureRefs.has(entry.ref) || [entry.name.replace(/_/g, ' '), entry.label ?? '', ...entry.aliases].some((name) => name.length > 3 && spoken.includes(name.toLowerCase()))))
        .slice(0, 5)
        .map((entry) => {
          // An authored semantic metric the engine did not run is rebuilt from
          // its definition as written, never re-invented from its name.
          if (entry.engineOnly) return `- semantic ${entry.kind} ${entry.label ?? entry.name} (semantic engine only: ${entry.engineOnly}; rebuild it exactly from this definition): ${entry.expr ?? 'as described'}${entry.timeRef ? `, time ${entry.timeRef}` : ''}${entry.description ? ` (${entry.description.slice(0, 300)})` : ''}`;
          const physical = entry.physical;
          const definition = entry.derived
            ? `${entry.derived.expr} over ${entry.derived.inputs.map((input) => `${input.alias} = ${input.ref}`).join(', ')}`
            : physical?.expr
              ? physical.expr
              : physical?.column
                ? `${(physical.aggregate ?? entry.aggregation ?? 'sum').toUpperCase()}(${physical.column})`
                : entry.expr ?? 'as described';
          return `- semantic ${entry.kind} ${entry.label ?? entry.name}: ${definition}${physical?.relation ? ` on ${physical.relation}` : ''}${entry.timeRef ? `, time ${entry.timeRef}` : ''}${entry.description ? ` (${entry.description.slice(0, 120)})` : ''}`;
        });
      // PREFERRED JOINS: hints for how two of these tables join, never a gate.
      const relationshipTables = modelingRelationshipTables(deps.getManifest().manifest);
      const joinHints = preferredJoinHints(current.entries, relations, sourceColumns, (entry) => {
        const qualified = entry.domain ? relationshipTables.get(`${entry.domain}::relationship::${entry.name}`) : undefined;
        return qualified ?? relationshipTables.get(entry.name);
      });
      // A modeled hop is shown unless a hint above already covers that pair of
      // tables, so a draft that already had its joins reads the same as before.
      const pairKey = (a: string, b: string) => [physicalRelationIdentity(a), physicalRelationIdentity(b)].sort().join(' ~ ');
      const hinted = new Set(joinHints.map((hint) => pairKey(hint.from, hint.to)));
      const routeLines = modeledRoutes
        .filter((route) => relations.some((relation) => physicalRelationIdentity(relation) === physicalRelationIdentity(route.from)) && relations.some((relation) => physicalRelationIdentity(relation) === physicalRelationIdentity(route.to)))
        .filter((route) => !hinted.has(pairKey(route.from, route.to)))
        .map(preferredJoinLine);
      const joinLines = [...new Set([...routeLines, ...joinHints.map(preferredJoinLine)])];
      const markerLines = markerTables(relations, mapEdges, sourceColumns)
        .map((item) => ({ ...item, base: relations.find((relation) => sameTable(relation, item.base, 'tail')) ?? item.base }))
        .map(markerTableLine);
      // The number people know a table's rows by, beside its internal key.
      const identifierLines = businessIdentifiers(relations, sourceColumns).map(businessIdentifierLine);
      // THE TEAM'S CERTIFIED REPORTS NEAR THE QUESTION: their SQL is how the
      // team joins and defines these tables, reused where the question
      // overlaps. Draft blocks are never shown; the answer stays review-required.
      const draftTables = briefRelations.size ? relations.filter((relation) => chosenTables.has(physicalRelationIdentity(relation))) : [...relations];
      const draftBlocks = certifiedBlocksForDraft(current.entries, `${question} ${intent?.reading ?? ''}`, draftTables);
      const blockLines = draftBlocks
        .map((entry) => `- certified block ${entry.label ?? entry.name} (how the team joins these tables and defines its measures, for a report near this question: reuse its joins and definitions where the question overlaps it; which rows to keep, the grouping and the output come from the question, not the block; write the SQL for ${connection?.driver === 'file' ? 'duckdb' : connection?.driver ?? 'duckdb'} even where the block's syntax differs)${entry.description ? `: ${entry.description.replace(/\s+/g, ' ').slice(0, 300)}` : ''}. Its certified SQL: ${entry.sql!.replace(/\s+/g, ' ').slice(0, 1500)}`);
      // THE PROJECT'S WRITTEN RULES: the skills selected for this request whose
      // text shares the most words with the question and the chosen tables,
      // long enough to carry a definition (the reading step sees a short card).
      const skillLines = skillsForDraft(current.entries, `${question} ${intent?.reading ?? ''} ${draftTables.join(' ')}`)
        .map((entry) => `- project skill ${entry.label ?? entry.name}: ${(entry.skill?.guidance ?? entry.description ?? '').replace(/\s+/g, ' ').slice(0, 1500)}`);
      const contextLines = [
        // A FOLLOW-UP WITH NO READING (the reading ran out of time) is told which question it follows, first: in a
        // long chat the conversation summary can be about earlier turns (new-user test V12, long-chat N4 lost "those").
        ...(followUp ? [`- this question follows up on the question just before it, "${shownToModel(followUp).slice(0, 300)}": a word like "those", "them", "that" or "it" means the rows of that question's answer, and its restrictions still hold unless this question changes them`] : []),
        ...(contextText ? [`- conversation so far: ${contextText.slice(0, 600)}`] : []),
        ...(prior?.intent.reading ? [`- previous reading: ${shownToModel(prior.intent.reading).slice(0, 300)}${prior.summary ? `; its answer: ${prior.summary.slice(0, 300)}` : ''}`] : []),
        ...(prior?.drafted && prior.sql ? [`- previous AI-drafted SQL in this conversation (this question follows up on it: edit it, and keep every restriction it applies unless the question changes it): ${shownToModel(prior.sql.replace(/\s+/g, ' ')).slice(0, 1500)}`] : []),
        ...(briefing ? [`- domain ${briefing.name}${briefing.description ? `: ${briefing.description.slice(0, 300)}` : ''}${briefing.caveats.length ? `; caveats: ${briefing.caveats.slice(0, 3).join('; ')}` : ''}${briefing.requiredFilters.length ? `; required filters: ${briefing.requiredFilters.slice(0, 3).join('; ')}` : ''}`] : []),
        ...termLines,
        ...modelRuleLines,
        ...statedSeasonLines,
        ...kindLines,
        ...metricLines,
        ...joinLines,
        ...keyLines,
        ...blockLines,
        ...markerLines,
        ...identifierLines,
        ...skillLines,
        ...hintLines,
      ];
      const attemptDraft = async (note?: string, label?: 'fix' | 'widen'): Promise<Awaited<ReturnType<NonNullable<PrepareDeps['draftSql']>>>> => {
        const unresolvedPhysical = current.entries
          .filter((entry) => entry.kind === 'relation' && relations.some((relation) => {
            const physical = entryPhysicalRelation(entry);
            return physical !== undefined && physicalRelationIdentity(physical) === physicalRelationIdentity(relation);
          }))
          .filter((entry) => !entry.physical?.binding || (connection?.driver.toLowerCase() === 'snowflake' && !entry.physical.binding.database));
        if (unresolvedPhysical.length > 0) {
          return { error: `the relation ${unresolvedPhysical.map((entry) => entry.model ?? entry.name).join(', ')} does not have one exact physical database binding for this target; refresh metadata or resolve the duplicate database identity before drafting SQL` };
        }
        const { cards } = tableCards(relations);
        // The SQL flavour checks the draft; the model is told the engine in words (AW2).
        const dialect = connectionSqlFlavor(connection) ?? 'duckdb';
        const messages: AgentMessage[] = [
          { role: 'system', content: `You write exactly ONE read-only SQL statement for ${sqlFlavorForModel(dialect)} that answers the question from the tables below. No certified block or semantic metric answers it, so you choose the tables, columns, joins and filters. Use ONLY the executable physical relations and columns listed below, spelled exactly as listed (including database and quoting where shown). Join two relations only on columns that exist in both. Apply every restriction the question states; when unsure how a text value is stored, match it case-insensitively; aggregate at the grain the question asks for; when the answer lists people or things, select and group by their id column beside the name (two can share a name); a term with a standard definition (a double-double, a win rate, a repeat customer) is computed from the listed columns that define it, and the definition is not a missing field; order and limit as it asks; never return more than 500 rows. No DDL or DML, no comments, no explanation. The CONTEXT lines are what the user and the project have said about this data (definitions, rules, where values are kept): follow them, and use a table or field the user names as named. A semantic metric listed in CONTEXT is computed exactly as it is defined there. A preferred join listed in CONTEXT is how those tables join unless the question needs another. When no column is dedicated to a restriction the question states, apply it to the text, tag, category or custom field that most plausibly holds that value, matched case-insensitively (a partial match is allowed). Reply exactly NO_SQL: followed by one sentence naming what is missing only when no listed column could hold a measure or a restriction the question asks for, and never substitute a different measure for the one asked. Otherwise return the SQL only.` },
          { role: 'user', content: `QUESTION: ${question}\n${reason ? `WHY NO GOVERNED ANSWER: ${reason.slice(0, 600)}\n` : ''}${intent && !(warehouseKeys && readEnv('ZLENS_ASK_DRAFT_WITHOUT_READING') === '1') ? `READING: ${shownToModel(intent.reading)}\nINTENT: ${shownToModel(JSON.stringify({ measures: intent.measures, groupBy: intent.groupBy, display: intent.display, filters: intent.filters, time: intent.time ?? null, ordering: intent.ordering ?? null, limit: intent.limit ?? null }))}\n` : ''}${contextLines.length ? `CONTEXT:\n${contextLines.join('\n')}\n` : ''}${warehouseKeys && DIALECT_NOTES[dialect.toLowerCase()] ? `DIALECT NOTES (${dialect}): ${DIALECT_NOTES[dialect.toLowerCase()]}\n` : ''}${note ? `NOTE: ${note}\n` : ''}${previous ? (ranWithoutError(previous.error, Boolean(warehouseKeys)) ? `PREVIOUS SQL (it ran; this is why it needs another look):\n${shownToModel(previous.sql)}\nWHAT TO CHANGE: ${shownToModel(previous.error.slice(0, 800))}\n` : `PREVIOUS SQL (the warehouse rejected it; fix it):\n${shownToModel(previous.sql)}\nWAREHOUSE ERROR: ${shownToModel(previous.error.slice(0, 600))}\n`) : ''}RELATIONS AND COLUMNS:\n${cards.join('\n')}` },
        ];
        const draftStarted = Date.now();
        const trace = deps.dispatchOptions?.('draft', request);
        // What this call was for and what it returned, kept for the run views.
        const dispatch: AskRunState['draftDispatches'][number] = {
          purpose: 'intent:draft', ms: 0, attempt: state.draftDispatches.length + 1,
          ...(draftBlocks.length ? { blocks: draftBlocks.map((entry) => entry.ref) } : {}),
          label: label ?? (note ? 'fix' : undefined) ?? (previous ? (/^the statement ran and returned no rows/.test(previous.error) ? 'retry_empty' : REVIEW_REVISION.test(previous.error) ? 'revise' : 'redraft') : 'draft'),
        };
        let raw: string;
        let replied: string | undefined;
        let failed: string | undefined;
        try {
          if (request.signal?.aborted) throw new Error('the request was cancelled before SQL drafting started');
          raw = await provider.generate(messages, { temperature: 0, ...(trace?.options ?? {}), ...(request.signal ? { signal: request.signal } : {}) });
          replied = raw;
          trace?.settle('ok');
        } catch (error) {
          failed = error instanceof Error ? error.message : String(error);
          trace?.settle(request.signal?.aborted ? 'cancelled' : 'error', error);
          throw error;
        } finally {
          Object.assign(dispatch, {
            ms: Date.now() - draftStarted, at: Date.now(), promptChars: messages.reduce((sum, message) => sum + message.content.length, 0),
            ...(replied !== undefined ? { reply: replied.slice(0, 1500) } : failed !== undefined ? { reply: failed.slice(0, 300), outcome: 'error' as const } : {}),
          });
          state.draftDispatches.push(dispatch);
        }
        const declined = /^\s*NO_SQL\s*:?\s*([\s\S]*)$/i.exec(raw.trim());
        if (declined) { dispatch.outcome = 'declined'; return { declined: declined[1]!.trim() || 'the available tables do not hold what the question asks for' }; }
        // The statement only: from its fence, or past the sentences a model sometimes writes before it. Every check
        // below reads the statement, never the words around it (a year said only in those words is not a filter).
        const drafted = draftedStatement(raw);
        // The earlier values the model read by position are the real ones again in what it drafted.
        const sql = drafted ? await withStatedSeasons(await withSeasonYears(await withBothNameParts(priorMask ? priorMask.restoreText(drafted) : drafted))) : drafted;
        if (!sql) { dispatch.outcome = 'error'; return { error: 'the provider returned no SQL' }; }
        dispatch.outcome = 'sql';
        // A reading held to the table the question named: a statement that names another table is refused (B17).
        const namedOutside = heldTo ? relationsInSql(sql).filter((relation) => parsePhysicalIdentifier(relation).length >= 2 && !isHeld(relation)) : [];
        if (namedOutside.length > 0) return { error: heldOutside(namedOutside) };
        const runtimeSchema = runtimeSchemaForVocabulary(current)
          .filter((table) => relations.some((relation) => physicalRelationIdentity(relation) === physicalRelationIdentity(table.relation)));
        const validation = validateSqlAgainstLocalContext(sql, view.pack, {
          dialect,
          question,
          runtimeSchema,
          runtimeSchemaExact: true,
          ...(connection ? { executionTargetFingerprint: fingerprintText(connectionKey(connection)) } : {}),
          enforceGenerationReadiness: false,
        });
        if (!validation.ok) {
          if (!/could not be parsed/i.test(validation.error)) return { error: `the drafted SQL was not accepted: ${validation.error}` };
          // No grammar could read it. Most of that is the warehouse's own dialect
          // (ASOF JOIN, LATERAL VIEW), so it's proved by the relations it names.
          // With a host, what a statement reads decides what a person sees, and a
          // name can't prove that: it gets the one correction, then it's refused.
          if (deps.unreadableSqlRefused) return { error: `the drafted SQL was not accepted: ${validation.error}` };
          const read = relationsInSql(sql).filter((relation) => parsePhysicalIdentifier(relation).length >= 2);
          const foreign = read.find((relation) => !inspectedRelationMatches(relation, runtimeSchema, dialect));
          if (foreign) return { error: `the drafted SQL reads ${foreign}, which this request did not inspect` };
          if (read.length === 0) return { error: 'the drafted SQL names no inspected relation' };
          const unreadableHeld = heldStatementProblem(read);
          if (unreadableHeld) return { error: unreadableHeld };
          return { sql, relations: read, proof: [`reads only the inspected physical bindings: ${read.join(', ')} (no SQL grammar could read this statement; relations proven by name)`], engine: dialect };
        }
        const heldProblem = heldStatementProblem(validation.referencedRelations, validation.referencedColumns);
        if (heldProblem) return { error: heldProblem };
        return { sql, relations: validation.referencedRelations, proof: [`validated against the inspected physical bindings: it reads ${validation.referencedRelations.join(', ') || 'admitted relations only'}`, ...validation.warnings.slice(0, 3)], engine: dialect };
      };
      // THE CHECKS BEFORE ANYTHING RUNS. Every value the question states and
      // every required filter of the project must be in the statement, and a
      // join that repeats its key on both sides must not feed an aggregate.
      // One redraft names the failure; a failure that survives it is refused,
      // never run. What passes is row-guarded and says what it filters on.
      // A block the question names as a block is a project object, not a
      // value: "Using the certified block Eligible Top Players" never asks the
      // SQL to filter on "Eligible" or "Players".
      const namedBlocks = blocksNamedByQuestion(question, Object.values(deps.getManifest().manifest?.blocks ?? {}).map((block) => block.name));
      const stated = statedValues(question, intent, { namedBlocks });
      const requiredTexts = [...new Set([
        ...current.entries.filter((entry) => entry.kind === 'skill').flatMap((entry) => entry.skill?.requiredFilters ?? []),
        ...(view.pack?.domainBriefing?.requiredFilters ?? []),
      ])];
      const required = requiredTexts.map((text) => requiredFilterFromText(text)).filter((item): item is NonNullable<typeof item> => Boolean(item));
      // The relationships on the Modeling map, as edges between the warehouse
      // relations a statement names.
      const relationshipEdges = modelingRelationshipEdges(deps.getManifest().manifest);
      // Key columns in a probe are quoted the warehouse's way: a double-quoted
      // name is a string literal on MySQL, where GROUP BY "id" groups every
      // row into one and reports a repeating key that is not there.
      const keyDialect = connection ? getDialect(connectionSqlFlavor(connection)) : undefined;
      const quoteKey = (column: string) => {
        const bare = column.replace(/^["`\[]|["`\]]$/g, '');
        return keyDialect ? keyDialect.quoteIdentifier(bare) : `"${bare.replace(/"/g, '')}"`;
      };
      // A NAME IS MATCHED BY ALL OF ITS PARTS when either part alone picks other rows: "Los Angeles Lakers" as
      // NICKNAME ILIKE '%Lakers%' OR CITY ILIKE '%Los Angeles%' counts the Clippers too (V12 gate, G3). The
      // warehouse says whether the parts pick the same rows ("Golden State" OR "Warriors" is one team either way);
      // when they do not, the host joins them with AND itself. Asking the AI to fix it cost a call, and once it
      // declined the question outright.
      const withBothNameParts = async (sql: string): Promise<string> => {
        let fixed = sql;
        for (const split of namePartsMatchedByOr(sql, stated)) {
          if (!split.relation) continue;
          const [first, second] = split.conditions;
          let wider = false;
          try { wider = await probeOne(`SELECT 1 FROM ${split.relation} WHERE (${second}) AND NOT (${first})`) || await probeOne(`SELECT 1 FROM ${split.relation} WHERE (${first}) AND NOT (${second})`); } catch { wider = false; }
          if (!wider) continue;
          fixed = fixed.replace(split.text, split.text.replace(/\s+or\s+/i, ' AND '));
          hostStep({ phase: 'schema', title: `Matched "${split.name}" by both of its parts`, state: 'done', detail: `"${split.parts[0]}" or "${split.parts[1]}" alone also matches other rows in ${tableName(split.relation)!.replace(/"/g, '')}` });
        }
        return fixed;
      };
      // A YEAR IS A SEASON WHERE THE TABLES KEEP ONE. "How many playoff games did the Warriors win in 2015?" written
      // from the words after a slow reading read 2015 as the calendar year of GAME_DATE (the 2014-15 playoffs: 16)
      // while every other answer reads SEASON (15) (new-user test V13, PO-2). A stated year applied to a date's
      // calendar year is applied to the table's season column instead, when it has one that holds that year, unless
      // the question says calendar year or names a month or a date. The answer says which season it read.
      const seasonReads = new Map<string, { column: string; season: string }>();
      // Only SQL written from the words: a reading the AI made says which year it means, and the draft follows it.
      const fromWords = !intent?.reading?.trim();
      const withSeasonYears = async (sql: string): Promise<string> => {
        if (!fromWords) return sql;
        let fixed = sql;
        for (const item of stated.filter((value) => value.kind === 'year')) {
          if (asksCalendarYear(question, item.value)) continue;
          const seasons = new Map<string, string>();
          for (const filter of calendarYearFilters(fixed, item.value)) {
            if (!filter.relation) continue;
            const season = seasonColumnOf(knownColumns(warehouseTable(filter.relation) ?? filter.relation));
            if (!season) continue;
            let holds = false;
            try { holds = await probeOne(`SELECT 1 FROM ${filter.relation} WHERE ${season} = ${item.value} LIMIT 1`); } catch { holds = false; }
            if (holds) seasons.set(filter.text, season);
          }
          if (seasons.size === 0) continue;
          const rewritten = withSeasonForCalendarYear(fixed, item.value, (filter) => seasons.get(filter.text));
          for (const replaced of rewritten.replaced) {
            seasonReads.set(item.value, { column: replaced.column, season: replaced.season });
            hostStep({ phase: 'schema', title: `Read ${item.value} as the ${item.value} season, not the calendar year`, state: 'done', detail: `the table keeps ${replaced.season}, which the other answers read; the calendar year of ${replaced.column} would count another season's games` });
          }
          fixed = rewritten.sql;
        }
        return fixed;
      };
      // ONE RULE FOR A STATED YEAR, IN ASK AND IN NOTEBOOK AI: the season of that number (V2, tester V14 retest).
      // "How many playoff games did the Warriors win in 2015?" was read as SEASON 2015 by Ask (15) and as SEASON 2014
      // by Notebook AI (16): the model's rule says playoff rows fall in the calendar year after their SEASON, and the
      // drafter sometimes followed it. Ask's reading stays the default, as every other answer and the tester's own SQL
      // read it (K1, G2, PO-1): a statement that applied the rule (SEASON = 2014 for "2015") is set back to SEASON
      // 2015 when that season holds rows. A question that says "calendar year" keeps the rule's reading. Either way
      // the answer says how it read the year and how to ask for the other.
      const yearRules = calendarAfterRules(deps.getManifest().manifest?.modeling?.rules);
      const kindNamesOf = (rule: CalendarAfterRule, firsts: string[]): string => {
        const kinds = codeKinds.find((item) => item.code.toLowerCase() === rule.code.toLowerCase());
        const names = firsts.map((first) => kinds?.names?.[first]);
        return names.length && names.every(Boolean) ? joinKindNames(names as string[]) : `${kindNoun(rule.code)}s with ${rule.code} starting with ${orList(firsts)}`;
      };
      const withStatedSeasons = async (sql: string): Promise<string> => {
        if (!yearRules.length) return sql;
        let fixed = sql;
        const years = stated.filter((value) => value.kind === 'year').map((value) => value.value);
        for (const year of years) {
          if (asksCalendarYear(question, year) || new RegExp(`(?<![0-9])${year}(?![0-9])`).test(fixed)) continue;
          const before = String(Number(year) - 1);
          // "2014 and 2015": SEASON 2014 is a year the question states, never the other one set back. A statement
          // that also restricts dates is left as written: its dates would contradict another season.
          if (years.includes(before) || new RegExp(`'(?:${year}|${before})-\\d\\d`).test(fixed)) continue;
          for (const rule of yearRules) {
            const applied = new RegExp(`((?:^|[^A-Za-z0-9_$])"?${rule.column}"?\\s*=\\s*)('?)${before}\\2(?![0-9])`, 'gi');
            if (!new RegExp(applied.source, 'i').test(fixed)) continue;
            // Only for a statement that keeps the kinds the rule is about: the drafter set the year back for them.
            const kept = kindFilterOf(fixed, rule.code);
            if (!kept.filtered || !kept.kinds.some((first) => rule.firsts.includes(first))) continue;
            let holds = false;
            for (const relation of relationsInSql(fixed).filter((name) => knownColumns(warehouseTable(name) ?? name).some((column) => column.replace(/"/g, '').toLowerCase() === rule.column.toLowerCase()))) {
              try { holds = await probeOne(`SELECT 1 FROM ${relation} WHERE ${rule.column} = ${year} LIMIT 1`); } catch { holds = false; }
              if (holds) break;
            }
            if (!holds) continue;
            fixed = fixed.replace(applied, (_match, lead: string, quote: string) => `${lead}${quote}${year}${quote}`);
            hostStep({ phase: 'schema', title: `Read ${year} as ${rule.column} ${year}, the year the question states`, state: 'done', detail: `the drafted SQL read it as ${rule.column} ${before}, because ${kindNamesOf(rule, rule.firsts)} fall in the calendar year after their ${rule.column}; a question says "calendar year ${year}" for that reading` });
            break;
          }
        }
        return fixed;
      };
      // How a stated year was read where the kinds the question keeps are played in the calendar year after their
      // season: said every time, with how to ask for the other reading.
      const seasonKindReads = (sql: string): Array<{ year: string; line: string }> => stated.filter((value) => value.kind === 'year').flatMap((item) => {
        if (asksCalendarYear(question, item.value)) return [];
        for (const rule of yearRules) {
          if (!new RegExp(`(?:^|[^A-Za-z0-9_$])"?${rule.column}"?\\s*=\\s*'?${item.value}'?(?![0-9])`, 'i').test(sql)) continue;
          const kept = kindFilterOf(sql, rule.code);
          const later = kept.filtered ? rule.firsts.filter((first) => kept.kinds.includes(first)) : [];
          if (!later.length) continue;
          const names = kindNamesOf(rule, later);
          const next = String(Number(item.value) + 1);
          const before = String(Number(item.value) - 1);
          return [{ year: item.value, line: `caveat: it reads ${item.value} as ${rule.column} ${item.value}, whose ${names} are played in ${next}; to count the ${names} played in ${item.value} (${rule.column} ${before}) instead, say "calendar year ${item.value}"` }];
        }
        return [];
      });
      // Which season a stated year was read as, said beside the reading: always after a rewrite above, and when the
      // SQL was written from the words alone (no reading said "season").
      const seasonCaveats = (sql: string): string[] => {
        const kindReads = seasonKindReads(sql);
        return [...kindReads.map((item) => item.line), ...stated.filter((value) => value.kind === 'year' && !kindReads.some((read) => read.year === value.value)).flatMap((item) => {
          const read = seasonReads.get(item.value);
          const applied = new RegExp(`(?:^|[^\\w$])"?(season|season_year|season_id)"?\\s*=\\s*'?${item.value}'?(?![\\d])`, 'i').exec(sql);
          if (!applied) return [];
          if (read) return [`caveat: it reads ${item.value} as the ${item.value} season (${applied[1]!.toUpperCase()} ${item.value}), not the calendar year of ${read.column}`];
          if (!fromWords || /\bseasons?\b/i.test(question)) return [];
          return [`caveat: it reads ${item.value} as the ${item.value} season (${applied[1]!.toUpperCase()} ${item.value}), not the calendar year`];
        })];
      };
      // A YEAR READ THROUGH THE MODEL'S OWN RULE. "The playoffs of calendar year 2008" written as SEASON = 2007,
      // because a rule says those rows fall in the calendar year after their SEASON, applies 2008: the answer says how
      // it read it instead of refusing it as "does not apply 2008" (V12 gate, K4). Without "calendar year" the
      // statement is set back to SEASON 2008 above, unless that season holds no rows.
      const shiftedYears = (sql: string): Array<{ year: string; column: string; value: string; kinds: string }> => {
        const found: Array<{ year: string; column: string; value: string; kinds: string }> = [];
        for (const item of stated.filter((value) => value.kind === 'year')) {
          if (new RegExp(`(?<![0-9])${item.value}(?![0-9])`).test(sql)) continue;
          for (const rule of yearRules) {
            const value = String(Number(item.value) - 1);
            if (!new RegExp(`(^|[^A-Za-z0-9_])"?${rule.column}"?\\s*=\\s*'?${value}'?(?![0-9])`, 'i').test(sql)) continue;
            found.push({ year: item.value, column: rule.column, value, kinds: kindNamesOf(rule, rule.firsts) });
            break;
          }
        }
        return found;
      };
      // A JOIN KEY THAT IS MOSTLY EMPTY MATCHES FEW ROWS (the Snowflake large test, 26 Nov 2026: "Which teams did
      // Kevin Durant play for, and in which seasons?" joined FCT_PLAYER_JOURNEY to DIM_TEAMS_CLEANSED on TEAM_ID,
      // which is empty in 5,866 of the journey's 6,305 rows, and showed no team at all). The warehouse says how many
      // rows have each side's key, once per table and key. A statement that joins on a mostly empty key is sent back
      // once to take the key from a table where it is filled; one that keeps it (a question about only the rows that
      // have it) runs, and the answer says how few rows the join could match.
      type EmptyKeyJoin = { table: string; other: string; columns: string[]; rows: number; empty: number };
      const probingKeys = new Map<string, Promise<{ rows: number; empty: number } | null>>();
      const emptyKeyRows = async (side: JoinKeyGroup['left']): Promise<{ rows: number; empty: number } | null> => {
        if (!connection || side.columns.length === 0) return null;
        const cacheKey = `${scopedKey(connectionKey(connection), executionScope)}|${physicalRelationIdentity(side.relation)}|${side.columns.map((column) => column.toLowerCase()).join(',')}`;
        if (KEY_EMPTY_ROWS.has(cacheKey)) return KEY_EMPTY_ROWS.get(cacheKey)!;
        // The same table and key on two sides (a self-join, two joins to one table) is counted once.
        const inFlight = probingKeys.get(cacheKey);
        if (inFlight) return inFlight;
        // Always within a limit: the default, or what is left of the run's budget; too little left, not judged.
        const deadlineMs = keyProbeDeadlineMs(request.runBudget?.remainingMs());
        if (deadlineMs === null) return null;
        const probing = measureEmptyKey(side, cacheKey, deadlineMs);
        probingKeys.set(cacheKey, probing);
        try {
          return await probing;
        } finally {
          probingKeys.delete(cacheKey);
        }
      };
      const measureEmptyKey = async (side: JoinKeyGroup['left'], cacheKey: string, deadlineMs: number): Promise<{ rows: number; empty: number } | null> => {
        if (!connection) return null;
        let measured: { rows: number; empty: number } | null = null;
        try {
          const options = { maxRows: 1, deadlineMs, ...(request.signal ? { signal: request.signal } : {}) };
          // One column: COUNT(*) - COUNT(key), which Snowflake answers from its table metadata without a scan. A key
          // of several columns is empty when any of them is.
          const sql = side.columns.length === 1
            ? `SELECT COUNT(*) AS key_rows, COUNT(*) - COUNT(${quoteKey(side.columns[0]!)}) AS key_empty FROM ${side.relation}`
            : `SELECT COUNT(*) AS key_rows, SUM(CASE WHEN ${side.columns.map((column) => `${quoteKey(column)} IS NULL`).join(' OR ')} THEN 1 ELSE 0 END) AS key_empty FROM ${side.relation}`;
          const result = deps.executor.executePositional
            ? await deps.executor.executePositional(sql, [], connection, options)
            : await deps.executor.executeQuery(sql, [], {}, connection, options);
          const row = result.rows?.[0] as Record<string, unknown> | undefined;
          const value = (name: string) => Number(row ? Object.entries(row).find(([key]) => key.toLowerCase() === name)?.[1] : undefined);
          const rows = value('key_rows');
          const emptyRows = value('key_empty');
          measured = Number.isFinite(rows) && Number.isFinite(emptyRows) ? { rows, empty: emptyRows } : null;
        } catch {
          // Too slow or not readable: the join is not judged. Only a probe that had the whole limit is remembered
          // as too slow; one cut short by a run's budget, or stopped, is tried again by the next answer.
          if (deadlineMs < KEY_PROBE_DEADLINE_MS || request.signal?.aborted) return null;
          measured = null;
        }
        if (KEY_EMPTY_ROWS.size > 2_000) KEY_EMPTY_ROWS.clear();
        KEY_EMPTY_ROWS.set(cacheKey, measured);
        return measured;
      };
      const emptyKeyJoins = async (sql: string, record = true): Promise<EmptyKeyJoin[]> => {
        const groups = joinKeyGroups(sql).slice(0, 3);
        const sides = groups.flatMap((group) => [[group.left, group.right], [group.right, group.left]] as const);
        // Every side is counted at once: an answer waits for the slowest probe, not for their sum.
        const measures = await Promise.all(sides.map(([side]) => emptyKeyRows(side)));
        const found: EmptyKeyJoin[] = [];
        sides.forEach(([side, other], index) => {
          const measured = measures[index];
          if (!measured || measured.rows === 0 || measured.empty / measured.rows <= MOSTLY_EMPTY_KEY_SHARE) return;
          found.push({ table: tableName(side.relation)?.replace(/"/g, '') ?? side.relation, other: tableName(other.relation)?.replace(/"/g, '') ?? other.relation, columns: side.columns, ...measured });
        });
        if (record && groups.length > 0) {
          state.hostChecks.push({ id: 'join_keys_filled', label: 'Joins on keys most rows have', passed: found.length === 0, message: found.length ? emptyKeyProblem(found[0]!) : 'every join key it was checked on is filled in most rows', attempt: state.checkRound });
        }
        return found;
      };
      const share = (item: EmptyKeyJoin) => `${Math.round((item.empty / item.rows) * 100)}%`;
      const emptyKeyProblem = (item: EmptyKeyJoin) => `its join of ${item.table} and ${item.other} on ${item.columns.join(', ')} matches few rows: ${item.columns.join(', ')} is empty in ${item.empty.toLocaleString('en-US')} of ${item.rows.toLocaleString('en-US')} ${item.table} rows (${share(item)}); take ${item.columns.join(', ')} from a table where it is filled, or reach ${item.other} another way, and keep this join only if the question is about just the ${item.table} rows that have it`;
      const emptyKeyCaveat = (item: EmptyKeyJoin) => `caveat: ${item.columns.join(', ')} is empty in ${share(item)} of ${item.table} rows (${item.empty.toLocaleString('en-US')} of ${item.rows.toLocaleString('en-US')}), so the join to ${item.other} leaves most of them unmatched; no better way to link them was found`;
      // A JOIN KEY THAT REPEATS is probed like an empty one. The ORDERS x CUSTOMER answer on Snowflake (26 Nov 2026)
      // spent 6.6 s and then 1.3 s on its two repeat checks, one after the other, with no limit when the run had no
      // budget. A statement's repeat checks now start at once, beside its empty-key counts, each within 8 s or what is
      // left of the run (KEY_REPEAT_PROBE_DEADLINE_MS); a table and key is probed once per request. A probe that runs
      // out of time or cannot be read is unknown (null): its join is not judged, and it never counts as a key without
      // repeats.
      const repeatProbes = new Map<string, Promise<boolean | null>>();
      const keyRepeats = (relation: string, keys: string[]): Promise<boolean | null> => {
        if (!connection || keys.length === 0) return Promise.resolve(null);
        const id = `${physicalRelationIdentity(relation)}|${keys.map((key) => key.toLowerCase()).join(',')}`;
        const started = repeatProbes.get(id);
        if (started) return started;
        const deadlineMs = keyProbeDeadlineMs(request.runBudget?.remainingMs(), KEY_REPEAT_PROBE_DEADLINE_MS);
        if (deadlineMs === null) return Promise.resolve(null);
        const probing = measureKeyRepeats(relation, keys, deadlineMs);
        repeatProbes.set(id, probing);
        return probing;
      };
      const measureKeyRepeats = async (relation: string, keys: string[], deadlineMs: number): Promise<boolean | null> => {
        try {
          if (!connection) return null;
          const probe = repeatedKeyProbe(relation, keys.map(quoteKey), connection.driver);
          const options = { maxRows: 1, deadlineMs, ...(request.signal ? { signal: request.signal } : {}) };
          const result = deps.executor.executePositional
            ? await deps.executor.executePositional(probe.sql, [], connection, options)
            : await deps.executor.executeQuery(probe.sql, [], {}, connection, options);
          if (!probe.counts) return (result.rows?.length ?? 0) > 0;
          const row = result.rows?.[0] as Record<string, unknown> | undefined;
          const value = (name: string) => Number(row ? Object.entries(row).find(([key]) => key.toLowerCase() === name)?.[1] : undefined);
          const rows = value('key_rows');
          const groups = value('key_groups');
          return Number.isFinite(rows) && Number.isFinite(groups) ? rows > groups : null;
        } catch {
          return null;
        }
      };
      const keyName = (relation: string, keys: string[]) => `${tableName(relation)?.replace(/"/g, '') ?? relation}.${keys.join(', ')}`;
      const failedChecks = async (sql: string): Promise<string[]> => {
        const failures: string[] = [];
        const shifted = new Set(shiftedYears(sql).map((item) => item.year));
        // A stated kind ("Playoffs") is applied by a statement that keeps that kind by its code (V10 retest).
        const keepsStatedKind = (value: string) => codeKinds.some((kinds) => {
          const firsts = statedKindFirsts(value, kinds);
          const filter = firsts.length ? kindFilterOf(sql, kinds.code) : undefined;
          return Boolean(filter?.filtered && firsts.some((first) => filter.kinds.includes(first)));
        });
        const missing = missingStatedValues(sql, stated).filter((item) => (item.kind !== 'text' || !keepsStatedKind(item.name ?? item.value)) && !(item.kind === 'year' && shifted.has(item.value)));
        if (missing.length) failures.push(`it does not apply ${missing.map((item) => item.kind === 'fiscal_year' ? `"${item.value}" (fiscal year ${item.value.replace(/^FY/i, '').length === 2 ? `20${item.value.replace(/^FY/i, '')}` : item.value.replace(/^FY/i, '')}: restrict a fiscal-year field, or the dates that fiscal year spans)` : `"${item.value}"`).join(', ')} from the question`);
        // A KIND THE QUESTION NAMES IS KEPT. A statement that counts every kind together (an unfiltered key, or a
        // summary table that adds them all up) does not answer a question about one kind; a follow-up's reading
        // carries the kind its question kept (new-user test V11 retest, N4: "Which of those had a winning record?"
        // after a 2019 regular-season question read win rates over every kind of game).
        const sqlRelations = relationsInSql(sql);
        // A question that asks for every row ("Counting every game together, preseason, regular season and
        // playoffs, …", "over all games") is not held to the kinds it lists or carried.
        // A follow-up whose own words and reading name no kind keeps the kind its previous question named (V12
        // gate: N4's reading said "the 2019 season", dropping "regular").
        const everyRow = /\b(every|all)\b/i.test(question);
        const ownText = `${question} ${prior ? intent?.reading ?? '' : ''}`;
        for (const kinds of everyRow ? [] : codeKinds) {
          const own = kindsNamedIn(ownText, kinds, kinds.dates?.period);
          const named = own.length || !prior ? own : kindsNamedIn(prior.intent.reading ?? '', kinds, kinds.dates?.period);
          if (!named.length || named.length >= kinds.values.length) continue;
          const asked = joinKindNames(named.map((first) => kinds.names![first]!));
          // A total of every kind read beside a filtered part still counts every kind (V12 gate: points per game
          // kept to the regular season, win rates read from a season total of every game).
          const totals = summaryKindsRead(deps.getManifest().manifest?.modeling?.rules, sqlRelations).filter((item) => item.code.toLowerCase() === kinds.code.toLowerCase());
          if (totals.length) {
            failures.push(`it reads ${totals.map((item) => item.summary).join(', ')}, which adds up every kind of ${kindNoun(kinds.code)} together, but the question asks about ${asked} only: compute that part from ${orList([...new Set(totals.map((item) => item.detail))])}, keeping the rows whose ${kinds.code} starts with ${orList(named)}`);
            continue;
          }
          if (kindFilterOf(sql, kinds.code).filtered || !sqlRelations.some((relation) => knownColumns(relation).some((column) => holdsCode(column, kinds.code)))) continue;
          failures.push(`it counts every kind of ${kindNoun(kinds.code)} together, but the question asks about ${asked} only: keep only the rows whose ${kinds.code} starts with ${orList(named)}, from a table that has ${kinds.code}`);
        }
        const missingRequired = missingRequiredFilters(sql, required);
        if (missingRequired.length) failures.push(`it does not apply the required filter ${missingRequired.map((item) => item.text).join(', ')}`);
        // CERTIFIED RELATIONSHIPS BIND AI-WRITTEN JOINS. Two tables a person
        // certified a relationship between are joined on exactly its keys; a
        // draft or validated relationship stays a hint, and every join is
        // recorded with the relationship behind it.
        const joinUses = classifySqlJoins(joinKeyPairs(sql), relationshipEdges);
        const certifiedFailures = certifiedJoinViolations(sql, joinUses);
        failures.push(...certifiedFailures);
        // Two tables linked only by a parent they both reference are not
        // linked by it when the team modeled how they connect.
        failures.push(...sharedParentShortcuts(joinUses, relationshipEdges));
        // A LEFT JOIN whose table is used nowhere else restricts nothing: the
        // restriction it stood for was not applied. Judged only with the
        // table's complete column list, so a bare column is never misread.
        const completeColumnsOf = (relation: string): string[] | undefined => {
          const entry = current.entries.find((item) => item.kind === 'relation' && entryPhysicalRelation(item) !== undefined && sameTable(entryPhysicalRelation(item)!, relation, 'tail'));
          const listed = entry && entry.physical?.binding?.columnCompleteness === 'complete'
            ? current.entries.filter((item) => item.kind === 'column' && samePhysicalEntry(item, entry)).map((item) => item.physical?.column ?? item.name.split('.').pop()!)
            : [];
          const read = sourceColumns(relation);
          return read.length ? read : listed.length ? listed : undefined;
        };
        // An inner join used nowhere else only restricts, which is harmless
        // when it matches one row per row; when its key repeats, every total
        // of the other tables is counted once per match.
        const totals = /\b(sum|avg|count)\s*\(\s*(?!distinct\b)/i.test(sql);
        const unused = unusedJoins(sql, completeColumnsOf);
        // A join repeats rows when its WHOLE key repeats: the tuple of
        // columns it matches on together, probed as one GROUP BY. A column
        // of a composite key repeats on its own by design (a ball number
        // recurs in every over), so probing it alone condemned correct
        // joins on the full key.
        const fanoutGroups = aggregatesRows(sql) ? joinKeyGroups(sql).slice(0, 3) : [];
        // EVERY KEY PROBE OF THE STATEMENT STARTS AT ONCE: the repeat checks
        // below, and the empty-key counts emptyKeyJoins reads after these
        // checks. The checks wait for the slowest probe, never for their sum.
        for (const join of unused) if (!join.left && totals && join.keys.length > 0) void keyRepeats(join.relation, join.keys);
        for (const group of fanoutGroups) for (const side of [group.left, group.right]) void keyRepeats(side.relation, side.columns);
        for (const group of joinKeyGroups(sql).slice(0, 3)) for (const side of [group.left, group.right]) void emptyKeyRows(side).catch(() => null);
        // Keys a probe could not settle (too slow, or not readable): their
        // joins are not judged, and the check says which.
        const unchecked = new Set<string>();
        for (const join of unused) {
          const name = tableName(join.relation)!.replace(/"/g, '');
          if (join.left) {
            failures.push(`it LEFT JOINs ${name} but uses none of its columns, so the join restricts nothing (a LEFT JOIN keeps every row) and can only repeat rows; if ${name} marks which rows count, join it with an inner join, otherwise leave it out`);
            continue;
          }
          if (!totals || join.keys.length === 0) continue;
          const repeats = await keyRepeats(join.relation, join.keys);
          if (repeats === null) unchecked.add(keyName(join.relation, join.keys));
          if (repeats === true) failures.push(`it joins ${name} but uses none of its columns, and ${name} has several rows per ${join.keys.join(', ')}, so every total is counted once per matching ${name} row; leave the join out, or aggregate ${name} at its own grain first if it restricts which rows count`);
        }
        state.hostJoins = ledgerJoins(joinUses);
        const certifiedUses = joinUses.filter((use) => use.relationship?.level === 'certified');
        for (const group of fanoutGroups) {
          const [leftRepeats, rightRepeats] = await Promise.all([keyRepeats(group.left.relation, group.left.columns), keyRepeats(group.right.relation, group.right.columns)]);
          if (leftRepeats === null) unchecked.add(keyName(group.left.relation, group.left.columns));
          if (rightRepeats === null) unchecked.add(keyName(group.right.relation, group.right.columns));
          const on = group.left.columns.map((column, index) => `${column} = ${group.right.columns[index]}`).join(' and ');
          if (leftRepeats === true && rightRepeats === true) failures.push(`its join of ${group.left.relation} and ${group.right.relation} on ${on} repeats the key on both sides, so totals would count rows more than once`);
          else if (leftRepeats === true || rightRepeats === true) {
            // ONE ROW PER KEY ON ONE SIDE, SEVERAL ON THE OTHER: a total of the
            // one side's columns (an order's cost) is counted once per matching
            // row of the other (each order item). It is aggregated at its own
            // grain before the join, or the number is wrong. When the one
            // side's probe did not settle, that holds whatever its grain, but
            // "one row per key" is not said.
            const one = leftRepeats === true ? group.right : group.left;
            const many = leftRepeats === true ? group.left : group.right;
            const oneSettled = (leftRepeats === true ? rightRepeats : leftRepeats) === false;
            if (one.qualifier && aggregatesColumnOf(sql, one.qualifier)) {
              failures.push(oneSettled
                ? `it aggregates columns of ${one.relation} (one row per ${one.columns.join(', ')}) across its join to ${many.relation}, which has several rows per ${many.columns.join(', ')}, so those totals count each ${one.relation} row once per ${many.relation} row; aggregate ${one.relation} at its own grain (a subquery or CTE) before joining`
                : `it aggregates columns of ${one.relation} across its join to ${many.relation}, which has several rows per ${many.columns.join(', ')}, so those totals can count each ${one.relation} row more than once; aggregate ${one.relation} at its own grain (a subquery or CTE) before joining`);
            }
          }
        }
        // The same verdicts, recorded as checks for the run views.
        const attempt = ++state.checkRound;
        const joinFailure = failures.find((message) => /repeats the key on both sides|across its join to|which both only reference|uses none of its columns/.test(message));
        const statedFailure = failures.find((message) => /from the question$|^it counts every kind of |^it reads .*, which adds up every kind of /.test(message));
        state.hostChecks.push(
          { id: 'catalog_columns', label: 'Uses only tables and columns the project lists', passed: true, message: 'every table and column it reads was inspected', attempt },
          { id: 'stated_values', label: 'Applies every value the question states', passed: !statedFailure, message: statedFailure ?? (stated.length ? `applies ${stated.map((item) => item.value).join(', ')}` : 'the question states no specific values'), attempt },
          ...(required.length ? [{ id: 'required_filters' as const, label: 'Applies the required filters', passed: missingRequired.length === 0, message: missingRequired.length ? `does not apply ${missingRequired.map((item) => item.text).join(', ')}` : `applies ${required.map((item) => item.text).join(', ')}`, attempt }] : []),
          { id: 'join_fanout', label: 'Joins do not count rows more than once', passed: !joinFailure, message: joinFailure ?? (unchecked.size ? `no join it could check multiplies the rows it totals; ${[...unchecked].join(', ')} could not be checked for repeats (too slow, or not readable)` : 'no join multiplies the rows it totals'), attempt },
          // Only a statement that joins certified tables carries this check.
          ...(certifiedUses.length ? [{ id: 'certified_joins' as const, label: 'Joins certified tables on their certified keys', passed: certifiedFailures.length === 0, message: certifiedFailures[0] ?? `joins on the keys of ${certifiedUses.map((use) => use.relationship!.name).join(', ')}`, attempt }] : []),
        );
        return failures;
      };
      // A statement that groups by a key whose rows have a reachable name it
      // does not show (key-labels.ts), recorded as a check for the run views.
      // NAMES, NOT IDS, for every id the answer groups by or shows (player, team, game where a name exists), and
      // the names of the things the question asks to list. A label that only repeats its key never counts (V13, Q11).
      type Unnamed = { keys: KeyLabel[]; things: UnlistedThing[]; problems: string[] };
      const unnamedKeysOf = async (sql: string, record = true): Promise<Unnamed> => {
        const options = { edges: mapEdges, entities: entityKeys, relations: physicalTables, columnsOf: knownColumns, resolve: warehouseTable };
        await settleLabels(groupingKeyLabels(sql, question, (keys) => keyLabels(keys, options), knownColumns));
        const thingOptions = { tables: [...relations, ...physicalTables], label: labelsFor, columnsOf: knownColumns };
        await settleLabels(unlistedAskedThings(sql, question, { ...thingOptions, label: (keys: KeyReference[]) => keyLabels(keys, options) }).map((item) => item.label));
        const grouped = groupingKeyLabels(sql, question, labelsFor, knownColumns);
        // Held to the table the question named (B17): the names of its own keys only, and those may be read.
        const keys = unnamedGroupingKeys(sql, question, labelsFor, knownColumns).filter((item) => !heldTo || isBound(item.keyRelation));
        const things = unlistedAskedThings(sql, question, thingOptions).filter((item) => !heldTo || isBound(item.label.keyRelation));
        if (heldTo) allowNames([...keys, ...things.map((item) => item.label)]);
        const problems = [...things.map(unlistedThingFailure), ...keys.map(unnamedKeyFailure)];
        // Recorded when there is something to judge, and after a statement that failed it (the fix is seen to pass).
        const judgedBefore = state.hostChecks.some((check) => check.id === 'key_labels');
        if (record && (grouped.length > 0 || things.length > 0 || judgedBefore)) {
          const shownLabels = [...new Set(grouped.map((item) => item.label))];
          state.hostChecks.push({ id: 'key_labels', label: 'Shows names, not bare keys', passed: problems.length === 0, message: problems[0] ?? (shownLabels.length ? `shows ${shownLabels.join(', ')} for the ids it shows` : 'shows names for what the question asks to list'), attempt: state.checkRound });
        }
        return { keys, things, problems };
      };
      const includeRelations = async (wanted: string[]): Promise<void> => {
        const fresh = [...new Set(wanted)].filter((relation) => isHeld(relation) && !relations.some((known) => physicalRelationIdentity(known) === physicalRelationIdentity(relation)));
        if (fresh.length === 0) return;
        const undescribed = fresh.filter((relation) => !current.entries.some((item) => item.kind === 'column' && (() => { const physical = entryPhysicalRelation(item); return physical !== undefined && physicalRelationIdentity(physical) === physicalRelationIdentity(relation); })()));
        if (undescribed.length > 0) {
          try {
            const described = await describeRelations(undescribed);
            if (described.length > 0) { current = mergeDiscoveredRelations(current, described); requestVocabulary = current; }
          } catch { /* drafted over what is described */ }
        }
        for (const relation of fresh) {
          if (current.entries.some((item) => item.kind === 'column' && (() => { const physical = entryPhysicalRelation(item); return physical !== undefined && physicalRelationIdentity(physical) === physicalRelationIdentity(relation); })())) relations.push(relation);
        }
      };
      type Drafted = Awaited<ReturnType<typeof attemptDraft>>;
      const finalize = async (drafted: Drafted): Promise<Drafted> => {
        // A statement rejected before running (a column the tables do not have,
        // a table nobody inspected) gets the same one correction a failed check
        // gets, with the reason, before anything is given up.
        if (drafted && 'error' in drafted && /^the drafted SQL /.test(drafted.error)) {
          state.hostChecks.push({ id: 'catalog_columns', label: 'Uses only tables and columns the project lists', passed: false, message: drafted.error, attempt: ++state.checkRound });
          hostStep({ phase: 'schema', title: 'The drafted SQL named something the tables do not have: asking the AI to fix it', state: 'failed', detail: drafted.error });
          const retried = await attemptDraft(`The previous statement was rejected before running: ${drafted.error}. Use only the columns listed under each relation, spelled as listed, and join only on columns both relations list.`);
          if (!retried || !('sql' in retried)) return retried;
          drafted = retried;
        }
        if (!drafted || !('sql' in drafted)) return drafted;
        let chosen = drafted;
        let failures = await failedChecks(chosen.sql);
        let unnamed = await unnamedKeysOf(chosen.sql);
        const emptyKeys = await emptyKeyJoins(chosen.sql);
        if (failures.length > 0 || unnamed.problems.length > 0 || emptyKeys.length > 0) {
          const problems = [...failures, ...unnamed.problems, ...emptyKeys.map(emptyKeyProblem)];
          hostStep({ phase: 'schema', title: 'The drafted SQL failed a check: asking the AI to fix it', state: 'failed', detail: problems.join('; ') });
          // The tables that name those keys are drafted over the second time.
          await includeRelations([...unnamed.keys, ...unnamed.things.map((item) => item.label)].flatMap((item) => [item.keyRelation, item.labelRelation]));
          const repaired = await attemptDraft(`The previous statement was not run because ${problems.join('; ')}. Fix exactly that and keep everything else the question asks.`);
          // Bare keys and mostly empty join keys alone never refuse a statement that is otherwise right: when the fix
          // fails, the first statement runs and the answer says what identifies its rows, or how few rows its join
          // could match.
          const keysOnly = failures.length === 0;
          const firstUnnamed = unnamed;
          if (!repaired || !('sql' in repaired)) {
            if (!keysOnly) return repaired;
          } else {
            const repairedFailures = await failedChecks(repaired.sql);
            // A repair for names is taken only when it names more: one that adds a season's name while the player
            // and the team stay ids is no repair (V13, Q11).
            const repairedUnnamed = repairedFailures.length === 0 ? await unnamedKeysOf(repaired.sql, false) : undefined;
            const repairedEmpty = repairedFailures.length === 0 ? await emptyKeyJoins(repaired.sql) : undefined;
            // A repair is taken only when it makes things better and nothing worse: fewer bare keys or fewer mostly
            // empty join keys.
            const better = repairedUnnamed !== undefined && repairedEmpty !== undefined
              && repairedUnnamed.problems.length <= firstUnnamed.problems.length && repairedEmpty.length <= emptyKeys.length
              && (repairedUnnamed.problems.length < firstUnnamed.problems.length || repairedEmpty.length < emptyKeys.length);
            if (repairedFailures.length === 0 && (!keysOnly || better)) chosen = repaired;
            else if (!keysOnly) return { refused: repairedFailures.join('; ') };
            // The first statement stands; its own checks are the ones recorded last.
            else await failedChecks(chosen.sql);
          }
          failures = [];
          unnamed = await unnamedKeysOf(chosen.sql);
        }
        // ONE KIND, OR EVERY KIND (new-user test B1, and the V8 retest, 2026-11-10). A coded key's first character
        // tells kinds of rows apart (a game type). A statement that counts every kind, because it reads a table the
        // model's rule says adds up every kind or a table with the key and no filter on it, gets one focused second
        // look when the question may name a kind: it reads a total, the reading left a clause open, or the reading
        // dropped a word of the question no table or column is named for ("preseason"). The drafter sees the kinds
        // and the rules, and answers a named kind from a table with the key, filtered; a question that names no kind
        // comes back unchanged.
        const modelRules = deps.getManifest().manifest?.modeling?.rules;
        const totalsRead = summaryKindsRead(modelRules, chosen.relations);
        const unfiltered = codeKinds.filter((kinds) => readsKindsOf(chosen.relations, kinds) && !kindFilterOf(chosen.sql, kinds.code).filtered);
        const known = relations.flatMap((relation) => [relation, ...knownColumns(relation)]);
        // Only a reading can drop a word: a statement drafted from the question itself saw every word.
        const dropped = intent?.reading?.trim() ? droppedQuestionWords(question, intent.reading, known) : [];
        if (totalsRead.length > 0 || (unfiltered.length > 0 && (open.trim().length > 0 || dropped.length > 0))) {
          const details = totalsRead.flatMap((item) => {
            const entry = current.entries.find((candidate) => candidate.kind === 'relation' && entryPhysicalRelation(candidate) !== undefined && sameTable(entryPhysicalRelation(candidate)!, item.detail, 'tail'));
            return entry ? [entryPhysicalRelation(entry)!] : [];
          });
          if (totalsRead.length === 0 || details.length > 0) {
            await includeRelations(details);
            const kindsHere = unfiltered.length ? unfiltered : codeKinds.filter((kinds) => totalsRead.some((item) => item.code.toLowerCase() === kinds.code.toLowerCase()));
            const code = totalsRead[0]?.code ?? kindsHere[0]!.code;
            const why = totalsRead.length ? `reads ${totalsRead.map((item) => item.summary).join(', ')}, a total of every kind of ${code}` : `counts every kind of ${code}${dropped.length ? ` and the reading left out ${dropped.slice(0, 3).map((word) => `"${word}"`).join(', ')}` : ', and the reading left part of the question open'}`;
            hostStep({ phase: 'schema', title: `The SQL ${why}: asking the AI whether the question means one kind`, state: 'done', detail: [...kindsHere.flatMap((item) => item.expressions), ...totalsRead.map((item) => item.expression)].join(' ') });
            const second = await attemptDraft(kindsLookNote(kindsHere, totalsRead));
            if (second && 'sql' in second && second.sql.trim() !== chosen.sql.trim()) {
              const secondFailures = await failedChecks(second.sql);
              if (secondFailures.length === 0) {
                chosen = second;
                unnamed = await unnamedKeysOf(chosen.sql);
              } else {
                // The first statement stands; its own checks are the ones recorded last.
                await failedChecks(chosen.sql);
              }
            }
          }
        }
        const applied = appliedConditions(chosen.sql);
        // A join that stayed on a mostly empty key says so (its measure is kept from above).
        const finalEmptyKeys = await emptyKeyJoins(chosen.sql, false);
        // WHICH KINDS IT COUNTS IS SAID, in words a reader can check: every kind together, or only some.
        const finalTotals = summaryKindsRead(modelRules, chosen.relations);
        const kindsRead: Array<{ kinds: CodeKinds | undefined; code: string; filter: { filtered: boolean; kinds: string[] } }> = [];
        const kindCaveats = [...new Set([...codeKinds.map((item) => item.code), ...finalTotals.map((item) => item.code)].map((code) => code.toLowerCase()))].flatMap((lower) => {
          const kinds = codeKinds.find((item) => item.code.toLowerCase() === lower);
          const code = kinds?.code ?? finalTotals.find((item) => item.code.toLowerCase() === lower)!.code;
          const total = finalTotals.some((item) => item.code.toLowerCase() === lower);
          if (!total && !(kinds && readsKindsOf(chosen.relations, kinds))) return [];
          const filter = total ? { filtered: false, kinds: [] as string[] } : kindFilterOf(chosen.sql, code);
          kindsRead.push({ kinds, code, filter });
          const line = kindsAnswerLine(kinds, code, filter);
          return line ? [`caveat: ${line}`] : [];
        });
        // THE READING AGREES WITH THE ANSWER. A statement that reads the coded key can tell its kinds apart, so a
        // reading that says the project cannot is corrected, and a kind the statement keeps is said in it.
        let correctedReading: string | undefined;
        if (intent?.reading?.trim() && kindsRead.length) {
          const terms = kindsRead.flatMap(({ kinds, code }) => [
            ...Object.values(kinds?.names ?? {}).flatMap((name) => [name, name.replace(new RegExp(`\\s+${kindNoun(code)}s?$`), '')]),
            ...Object.values(kinds?.words ?? {}).flat(),
            `${kindNoun(code)} type`, `${kindNoun(code)}-type`, 'type of game', 'kind of game',
          ]);
          const filteredNamed = kindsRead.find(({ kinds, filter }) => filter.filtered && filter.kinds.length && filter.kinds.every((first) => kinds?.names?.[first]));
          const corrected = readingWithoutKindClaims(intent.reading, [...terms, ...droppedQuestionWords(question, intent.reading, known)]);
          if (corrected !== undefined) {
            const base = corrected.trim() || question.trim();
            const keptNames = filteredNamed ? [...filteredNamed.filter.kinds].sort().map((first) => filteredNamed.kinds!.names![first]!) : [];
            // "playoff games" is mentioned by "playoff", "regular-season games" by "regular".
            const mentioned = keptNames.every((name) => base.toLowerCase().includes(name.split(/[\s-]+/)[0]!));
            correctedReading = keptNames.length && !mentioned ? `${base.replace(/[.\s?]+$/, '')}, counting only ${joinKindNames(keptNames)}` : base;
          }
        }
        // AI-DRAFTED WORDS ARE SAID, every time they stand behind an answer.
        // They help find a table; they change no trust label.
        const draftedWords = draftedMeaningRelations(deps.getManifest().manifest, deps.projectRoot)
          .filter((relation) => chosen.relations.some((read) => sameTable(read, relation, 'tail')))
          .map((relation) => relation.split('.').slice(-2).join('.'));
        hostStep({ phase: 'schema', title: 'Checked the drafted SQL', state: 'done', detail: [stated.length ? `applies ${stated.map((item) => item.value).join(', ')}` : '', required.length ? `required filters present: ${required.map((item) => item.text).join(', ')}` : '', applied ? `filters on ${applied}` : ''].filter(Boolean).join('; ') || 'read-only and in scope' });
        return {
          ...chosen,
          // "The most" is the largest value, never an empty one: on Snowflake,
          // PostgreSQL and Redshift a bare DESC puts NULL first.
          sql: withRowGuard(withoutDrafterCap(withNullsLastWhenDescending(chosen.sql, connectionSqlFlavor(connection)), deps.maxRows ?? 500, `${question} ${open}`), (deps.maxRows ?? 500) + 1),
          proof: [
            ...chosen.proof,
            ...(applied ? [`applied on the data: ${applied}`] : []),
            ...(stated.length ? [`stated values applied: ${stated.map((item) => item.value).join(', ')}`] : []),
            ...(required.length ? [`required filters present: ${required.map((item) => item.text).join(', ')}`] : []),
            ...joinHints.filter((hint) => joinHintUsed(chosen.sql, hint.keys)).map((hint) => `joined as the ${hint.certified ? 'certified' : 'declared (not validated)'} relationship ${hint.name} says`),
            ...kindCaveats,
            ...seasonCaveats(chosen.sql),
            ...shiftedYears(chosen.sql).map((item) => `caveat: it reads ${item.year} as ${item.column} ${item.value}: ${item.kinds} are played in the calendar year after their ${item.column}, so those of ${item.year} are ${item.column} ${item.value}; to count ${item.column} ${item.year} instead, say "the ${item.year} ${item.column.toLowerCase()}"`),
            ...(correctedReading !== undefined ? [`reading: ${correctedReading}`] : []),
            ...(draftedWords.length ? [`caveat: used AI-drafted descriptions of ${draftedWords.join(', ')}, which nobody has reviewed`] : []),
            ...(draftedTerms.length ? [`caveat: used AI-drafted ${draftedTerms.length === 1 ? 'term' : 'terms'} ${draftedTerms.join(', ')}, which nobody has certified`] : []),
            ...unnamed.things.map((item) => `caveat: it does not list the ${item.thing}s by name; ${tableName(item.label.labelRelation)!.replace(/"/g, '')}.${item.label.label} names them, and the statement could not be made to show it`),
            ...unnamed.keys.map((item) => `caveat: ${groupedColumns(chosen.sql).some((grouped) => grouped.column.toLowerCase() === item.key.toLowerCase()) ? `the rows are grouped by ${item.key}` : `it shows ${item.key}`}, an internal key; ${tableName(item.labelRelation)!.replace(/"/g, '')}.${item.label} names them, and the statement could not be made to show it`),
            ...finalEmptyKeys.map(emptyKeyCaveat),
          ],
        };
      };
      // WHERE A STATED VALUE LIVES. A name the question states ("Splunk") is
      // looked for in the stored values of text columns the project allows to
      // be searched (agent.runtimeValueGrounding.searchSafeColumns). The probe
      // answers only whether the value occurs, never what else is stored, and
      // a column nobody allowlisted is never read.
      const textValues = stated.filter((item) => item.kind === 'text').slice(0, 3);
      if (textValues.length > 0 && connection) {
        const allowed = deps.literalProbeAllowed;
        const asked = relevanceWords([`${question} ${open} ${contextText}`], true);
        const candidates: Array<{ relation: string; column: string; rank: number }> = [];
        if (allowed) {
          for (const relation of view.source?.relations ?? []) {
            const name = relation.binding ? physicalRelationText(relation.binding) : [relation.schema, relation.name].filter(Boolean).join('.');
            if (!isHeld(name)) continue;
            for (const column of [...relation.columns, ...(relation.embeddedColumns ?? [])]) {
              if (column.dataType && !/char|text|string|variant|array|json|object/i.test(column.dataType)) continue;
              if (!allowed(name, column.name)) continue;
              const overlap = [...relevanceWords([column.name, column.description], true)].filter((word) => asked.has(word)).length;
              candidates.push({ relation: name, column: column.name, rank: (chosenTables.has(physicalRelationIdentity(name)) ? 10 : 0) + (reachesReading(name) ? 5 : 0) + overlap });
            }
          }
        }
        const probes = candidates.sort((left, right) => right.rank - left.rank || left.relation.localeCompare(right.relation)).slice(0, 6);
        const probeDialect = getDialect(connectionSqlFlavor(connection));
        const quoteName = (value: string) => renderPhysicalIdentifier(value, connection.driver, (part) => probeDialect.quoteIdentifier(part));
        for (const item of textValues) {
          if (probes.length === 0) {
            hostStep({ phase: 'search', title: `Did not look for "${item.value}" in stored values`, state: 'missed', detail: 'no text column of these tables is allowlisted for value search (agent.runtimeValueGrounding.searchSafeColumns); the AI chooses the field from names and descriptions' });
            continue;
          }
          let found: { relation: string; column: string } | undefined;
          for (const probe of probes) {
            const relationSql = parsePhysicalIdentifier(probe.relation).map((part) => part.quoted ? `"${part.value.replace(/"/g, '""')}"` : quoteName(part.value)).join('.');
            // The value is the question's own text: quotes are escaped and a
            // wildcard in it is dropped, so it can neither break nor widen the probe.
            const pattern = item.value.toLowerCase().replace(/[%_]/g, '').replace(/'/g, "''");
            try {
              if (await probeOne(`SELECT 1 AS hit FROM ${relationSql} WHERE LOWER(CAST(${quoteName(probe.column)} AS VARCHAR)) LIKE '%${pattern}%'`)) { found = probe; break; }
            } catch { /* a column that cannot be read is not where the value lives */ }
          }
          if (!found) {
            hostStep({ phase: 'search', title: `Looked for "${item.value}" in stored values: not found`, state: 'missed', detail: `searched ${probes.map((probe) => `${probe.relation}.${probe.column}`).join(', ')}` });
            continue;
          }
          contextLines.push(`- the value "${item.value}" occurs in ${found.relation}.${found.column}`);
          hostStep({ phase: 'search', title: `Found where "${item.value}" is stored: ${found.relation}.${found.column}`, state: 'done' });
          if (!relations.some((relation) => physicalRelationIdentity(relation) === physicalRelationIdentity(found!.relation)) && relations.length < 6) {
            relations.push(found.relation);
            const hasColumns = current.entries.some((entry) => entry.kind === 'column' && (() => { const physical = entryPhysicalRelation(entry); return physical !== undefined && physicalRelationIdentity(physical) === physicalRelationIdentity(found!.relation); })());
            if (!hasColumns) {
              try {
                const described = await describeRelations([found.relation]);
                if (described.length > 0) { current = mergeDiscoveredRelations(current, described); requestVocabulary = current; }
              } catch { /* drafted over what is described */ }
            }
          }
        }
      }
      const shown = [...relations];
      let first = await attemptDraft();
      // A KIND THE DRAFTER DID NOT SEE (new-user test V8 retest: "the Celtics' playoff record in 2008" was refused,
      // "no column identifies playoff games"). When the tables carry a coded key whose first character tells kinds
      // apart, the drafter is shown the kinds before every table is searched for a field that is not there.
      const kindsHere = codeKinds.filter((kinds) => readsKindsOf(relations, kinds));
      if (first && 'declined' in first && kindsHere.length > 0) {
        hostStep({ phase: 'schema', title: `The AI found no field for part of the question: showing it the kinds of ${kindsHere.map((kinds) => kindNoun(kinds.code)).join(', ')} that ${kindsHere.map((kinds) => kinds.code).join(', ')} tells apart`, state: 'done', detail: kindsHere.flatMap((kinds) => kinds.expressions).join(' ') });
        const again = await attemptDraft(kindsDeclineNote(kindsHere, first.declined), 'widen');
        if (again && !('declined' in again)) return finalize(again);
        if (again) first = again;
      }
      if (!first || !('declined' in first)) return finalize(first);
      // A reading held to the table the question named looks in no other table (B17).
      if (heldTo) return { declined: `${first.declined.replace(/[.\s]+$/, '')} (Ask read only ${heldTo.join(', ')}: the question named ${namedRead.join(', ')})` };
      // THE WIDER LOOK: a decline over the tables first chosen is not a
      // decline over the project. Search every table for a column the missing
      // words name, add what is found, and draft once more.
      const words = missingFieldWords(`${first.declined} ${open}`);
      const entityTexts = modelingEntityTexts(deps.getManifest().manifest);
      let wider: string[] = [];
      try {
        const source = view.source ?? (await baseSourceFor(connection)).source;
        // A missing FIELD is found by its column, not by a table's name.
        // A table listed in brief can still be the one: the search looks past the detailed tables only.
        const fromCatalog = catalogPick(words.join(' '), draftTables, 3, ['dbt_column']);
        wider = rankByReach([...fromCatalog, ...relationsWithColumnWords(source, words, `${question} ${open} ${contextText}`, [...draftTables, ...fromCatalog], 6, (name) => entityTexts.filter((item) => sameTable(item.relation, name, 'tail')).map((item) => item.text).join(' ') || undefined)]).slice(0, 3);
      } catch { wider = []; }
      if (wider.length > 0) {
        try {
          const found = await describeRelations(wider);
          if (found.length > 0) {
            current = mergeDiscoveredRelations(current, found);
            requestVocabulary = current;
          }
        } catch { /* only tables already described can be added */ }
        wider = wider.filter((relation) => current.entries.some((item) => item.kind === 'column' && (() => { const physical = entryPhysicalRelation(item); return physical !== undefined && physicalRelationIdentity(physical) === physicalRelationIdentity(relation); })()));
      }
      if (wider.length === 0) {
        hostStep({ phase: 'search', title: 'Searched every table for the missing field: none has it', state: 'missed', detail: `looked for ${words.slice(0, 4).join(', ') || 'the missing field'} beyond ${shown.join(', ')}` });
        return { declined: `${first.declined.replace(/[.\s]+$/, '')} (Ask looked through ${wholeSchema ? 'every table it can read' : 'the tables it chose'}, and no other table has a column for it)` };
      }
      // A table found in the brief list moves up to full detail, beside the chosen ones.
      const found = new Set(wider.map((relation) => physicalRelationIdentity(relation)));
      for (const identity of found) briefRelations.delete(identity);
      relations = [...draftTables, ...wider, ...relations.filter((relation) => !chosenTables.has(physicalRelationIdentity(relation)) && !found.has(physicalRelationIdentity(relation)))];
      hostStep({ phase: 'search', title: `Searched every table for the missing field: found ${wider.join(', ')}`, state: 'done', detail: `looked for ${words.slice(0, 4).join(', ')}; the first draft over ${shown.join(', ')} found none` });
      const second = await attemptDraft(`A first draft over ${shown.join(', ')} found no field for this ("${first.declined.slice(0, 240)}"). The tables ${wider.join(', ')} have columns named for it and were added; use them, joining on a key both tables carry.`, 'widen');
      if (second && 'declined' in second) return { declined: `${second.declined.replace(/[.\s]+$/, '')} (Ask also looked in the tables that have a column named for it)` };
      return finalize(second);
    };
    // THE SECOND LOOK at an AI-drafted result, where the project turns it on
    // (agent.resultReview; off by default): one small call that sees the
    // question, the SQL and the result's SHAPE (row count, each column's
    // distinct and NULL counts, repeated rows), never a value from it, and
    // names one defect or none. Certified and governed answers are not
    // reviewed: their SQL was compiled from definitions, not drafted.
    const makeResultReview = (state: AskRunState): NonNullable<AskPipelineRunInput['reviewResult']> => async ({ question, sql, result }) => {
      const messages: AgentMessage[] = [
        { role: 'system', content: RESULT_REVIEW_SYSTEM },
        { role: 'user', content: `QUESTION: ${question}\nSQL:\n${shownToModel(sql)}\nRESULT:\n${resultShapeForReview(result)}` },
      ];
      const started = Date.now();
      const trace = deps.dispatchOptions?.('draft', request);
      const dispatch: AskRunState['draftDispatches'][number] = { purpose: 'intent:review', ms: 0, attempt: state.draftDispatches.length + 1, label: 'review' };
      try {
        if (request.signal?.aborted) return undefined;
        const raw = await provider.generate(messages, { temperature: 0, ...(trace?.options ?? {}), ...(request.signal ? { signal: request.signal } : {}) });
        trace?.settle('ok');
        dispatch.reply = raw.slice(0, 600);
        const json = /\{[\s\S]*\}/.exec(raw);
        const verdict = json ? JSON.parse(json[0]) as { answers?: boolean; problem?: string } : undefined;
        const problem = verdict?.answers === false && typeof verdict.problem === 'string' && verdict.problem.trim() ? verdict.problem.trim().slice(0, 400) : undefined;
        dispatch.outcome = problem ? 'revise' : 'accepted';
        return problem ? { revise: problem } : undefined;
      } catch (error) {
        // A review that fails or cannot be read leaves the answer as it is.
        trace?.settle(request.signal?.aborted ? 'cancelled' : 'error', error);
        dispatch.outcome = 'error';
        return undefined;
      } finally {
        Object.assign(dispatch, { ms: Date.now() - started, at: Date.now(), promptChars: messages.reduce((sum, message) => sum + message.content.length, 0) });
        state.draftDispatches.push(dispatch);
      }
    };
    // THE PIPELINE AS ASK RUNS IT. A caller running a settled reading (Research)
    // overrides only what differs: the reading, the lane and where steps go.
    // WHICH KINDS A GOVERNED ANSWER COUNTS, said like an AI-drafted one's (new-user test V9 retest: a certified
    // regular-season answer to "the 2009 season" did not say it left the playoffs out). The names are the ones
    // already worked out for this snapshot, or the rule's own; without them the code says it.
    const kindsNote = ({ sql, relations }: { sql: string; relations: string[] }): string | undefined => {
      const rules = deps.getManifest().manifest?.modeling?.rules;
      const vocabulary = currentVocabulary();
      const lines = codeKindsFrom(rules).flatMap((kinds) => {
        const filter = kindFilterOf(sql, kinds.code);
        const reads = filter.filtered
          || summaryKindsRead(rules, relations).some((item) => item.code.toLowerCase() === kinds.code.toLowerCase())
          || relations.some((relation) => vocabulary.entries.some((entry) => entry.kind === 'column'
            && entryPhysicalRelation(entry) !== undefined && sameTable(entryPhysicalRelation(entry)!, relation, 'tail')
            && holdsCode(entry.physical?.column ?? entry.name.split('.').pop()!, kinds.code)));
        if (!reads) return [];
        // Names outlive a snapshot (certifying a block makes a new one): named once for this target and key.
        const cached = connection ? KIND_NAMES.get(kindNamesKey(connection, kinds, executionScope)) : undefined;
        const names = cached?.names || kinds.names ? { ...(cached?.names ?? {}), ...(kinds.names ?? {}) } : undefined;
        const line = kindsAnswerLine({ ...kinds, ...(names ? { names } : {}) }, kinds.code, filter);
        return line ? [line] : [];
      });
      return lines.length ? lines.join('; ') : undefined;
    };
    const runPipeline = (state: AskRunState, overrides: Partial<AskPipelineRunInput> = {}) => runAskPipeline({
      question: request.question,
      kindsNote,
      vocabulary: currentVocabulary(),
      provider: ledgered,
      describeRelations,
      explorationAuto: deps.autoExploration !== false,
      ...(deps.advancedAnalytics ? { advancedAnalytics: true } : {}),
      // Nothing governed at all (a warehouse-first project with no certified
      // block, metric or measure in scope): draft from the question itself.
      // ZLENS_ASK_DRAFT_FIRST=0 keeps the reading step first, for comparison.
      ...(readEnv('ZLENS_ASK_DRAFT_FIRST') !== '0' && warehouseFirstCatalog(deps.getManifest().manifest, deps.projectRoot) && !currentVocabulary().entries.some((entry) => entry.kind === 'block' || entry.kind === 'metric' || entry.kind === 'measure') ? { draftFirst: true } : {}),
      prepareDeps: { ...prepareDeps(connection ?? { driver: 'duckdb' } as ConnectionConfig, currentVocabulary, engine, request.signal, executionScope), draftSql: makeDraftSql(state) },
      ...(resultReviewEnabled(deps.resultReviewConfigured?.() === true) ? { reviewResult: makeResultReview(state) } : {}),
      executeDeps: {
        maxRows: deps.maxRows ?? 500,
        ...(request.signal ? { signal: request.signal } : {}),
        validateCandidate: (candidate) => {
          // MetricFlow owns the physical SQL it compiles against its target.
          // Relational and review-required SQL are admitted only when their
          // statement names the same inspected bindings the drafter saw.
          if (!connection || (candidate.tier !== 'relational' && candidate.tier !== 'exploratory')) return;
          const runtimeSchema = runtimeSchemaForVocabulary(currentVocabulary());
          const unbound = currentVocabulary().entries.filter((entry) => entry.kind === 'relation' && !entry.physical?.binding);
          const usesUnbound = relationsInSql(candidate.sql).find((relation) => unbound.some((entry) => {
            const logical = entry.model ?? entry.name;
            return physicalRelationIdentity(relation) === physicalRelationIdentity(logical)
              || relation.toLowerCase().endsWith(`.${logical.toLowerCase()}`);
          }));
          if (usesUnbound) throw new Error(`SQL references ${usesUnbound}, whose physical database binding is ambiguous for this target. Refresh the relation metadata before executing.`);
          // The composer's own SQL is proven by what it READS: every qualified
          // relation it names must be one this request inspected, compared by
          // the warehouse's identifier rule. That proof needs no SQL parser; a
          // third-party parser that cannot read a dialect (three-part names on
          // SQLite, a window clause) must never veto a governed statement.
          // A DuckDB statement may leave the default database out
          // (`main.claim` for the inspected `acme_insurance.main.claim`),
          // exactly as the drafted-SQL check accepts it: one matcher for both.
          const foreign = relationsInSql(candidate.sql)
            .filter((relation) => parsePhysicalIdentifier(relation).length >= 2)
            .find((relation) => !inspectedRelationMatches(relation, runtimeSchema, connectionSqlFlavor(connection)));
          if (foreign) throw new Error(`the frozen SQL reads ${foreign}, which this request did not inspect (it inspected ${runtimeSchema.map((table) => table.relation).join(', ')}). Use the exact bound physical relation.`);
          if (candidate.tier !== 'exploratory') return;
          // Drafted SQL was parsed and validated when it was drafted; the same
          // check is repeated on the frozen statement, and a parser limitation
          // falls back to the relation proof above rather than refusing.
          const validation = validateSqlAgainstLocalContext(candidate.sql, view.pack, {
            dialect: connectionSqlFlavor(connection),
            runtimeSchema,
            runtimeSchemaExact: true,
            executionTargetFingerprint: fingerprintText(connectionKey(connection)),
            enforceGenerationReadiness: false,
            positionalParameterCount: candidate.params?.length ?? 0,
          });
          if (!validation.ok && !/could not be parsed/i.test(validation.error)) throw new Error(`the frozen SQL is not bound to this execution target: ${validation.error}`);
        },
        run: async (sql, params, options) => {
          if (request.signal?.aborted) throw new Error('the request was cancelled before warehouse execution started');
          if (!connection) throw connectionError instanceof Error ? connectionError : new Error(String(connectionError ?? 'No database connection is configured.'));
          // A relation this connection has already proven it cannot see is
          // refused before SQL: the catalog lists it, the warehouse does not
          // have it, and a second round trip would say the same thing.
          // Per execution scope: a table one person's role cannot see is not missing for anyone else.
          const cacheKey = scopedKey(connectionKey(connection), executionScope);
          const known = knownMissingRelation(cacheKey, sql);
          if (known) throw new Error(`'${known}' is known to be missing on this connection: the catalog lists it, the warehouse does not have it`);
          const started = Date.now();
          const executor = deps.executor as QueryExecutor & { executePositional?: QueryExecutor['executePositional'] };
          const span = deps.traceExecution?.(request, { name: 'sql.execute', sqlFingerprint: fingerprintText(`${sql}\n${JSON.stringify(params ?? [])}`), purpose: options.purpose ?? 'query', ...(options.tier ? { tier: options.tier } : {}) });
          let result: Awaited<ReturnType<QueryExecutor['executeQuery']>>;
          try {
            options.onWarehouseAttempt?.();
            result = typeof executor.executePositional === 'function'
              ? await executor.executePositional(sql, params ?? [], connection, { maxRows: options.maxRows, ...(options.signal ?? request.signal ? { signal: options.signal ?? request.signal } : {}), ...(request.runBudget ? { deadlineMs: request.runBudget.remainingMs() } : {}) })
              : await (async () => {
                if (params?.length) throw new Error('this warehouse executor cannot bind positional parameters');
                return executor.executeQuery(sql, [], {}, connection, { maxRows: options.maxRows, ...(options.signal ?? request.signal ? { signal: options.signal ?? request.signal } : {}), ...(request.runBudget ? { deadlineMs: request.runBudget.remainingMs() } : {}) });
              })();
          } catch (error) {
            options.onWarehouseResult?.('failed');
            span?.finish('error', { safeErrorCode: 'sql_failure' });
            // With a host, the warehouse's diagnosis (its own words stay in the host's log).
            const message = hostedWarehouseError(error)?.warehouseDiagnosis ?? (error instanceof Error ? error.message : String(error));
            recordRelationEvidence(cacheKey, sql, classifyWarehouseError(message, { sql }), message);
            throw error;
          }
          options.onWarehouseResult?.('succeeded');
          recordRelationEvidence(cacheKey, sql);
          span?.finish('ok', { rowCount: result.rowCount, resultFingerprint: createHash('sha256').update(JSON.stringify({ columns: result.columns, rows: result.rows })).digest('hex') });
          // An executor may describe columns as objects or as bare names.
          const columns = result.columns.length
            ? (result.columns as Array<string | { name?: string }>).map((column, index) => typeof column === 'string' ? column : column?.name ?? Object.keys(result.rows[0] ?? {})[index] ?? `column_${index + 1}`)
            : Object.keys(result.rows[0] ?? {});
          // Calendar cells leave the warehouse as JS Dates; every consumer
          // (narration, persistence, the table) must read the same instant,
          // never a host-timezone rendering of it.
          const rows = (result.rows as Array<Record<string, unknown>>).map((row) => normalizeExecutedRow(row));
          // What the statement used, where the warehouse says so (Athena), for the answer's run details.
          const warehouseStats = warehouseStatsOf(result);
          return { columns, rows, rowCount: result.rowCount, executionTimeMs: result.executionTimeMs ?? Date.now() - started, ...(result.truncated ? { truncated: true } : {}), ...(warehouseStats ? { warehouseStats } : {}) };
        },
      },
      ...(prior ? { prior: prior.intent, ...(prior.executed === false ? { priorExecuted: false } : {}), ...(prior.summary ? { priorAnswerSummary: prior.summary } : {}), ...(priorMask ? { hidePriorValues: true } : {}) } : {}),
      ...(deps.guidance?.(request) ? { guidance: deps.guidance(request) } : {}),
      // Member spellings the warehouse holds are values: looked up only where values may reach this model.
      ...(valuesAllowed && connection && deps.probeLiteral && deps.literalProbeAllowed ? { groundLiterals: (intent: AnalyticalIntentV1) => groundIntentLiterals(intent, currentVocabulary(), connection, tracedProbes(deps, request)) } : {}),
      // A name that matched nothing exactly may still name members of the same
      // column the query already read.
      suggestMembers: async (ref: string, literal: string) => {
        if (!valuesAllowed) return [];
        const entry = currentVocabulary().get(ref);
        const relation = entryPhysicalRelation(entry);
        const column = entry?.physical?.column;
        if (!connection || !relation || !column || !entry || entry.roles.includes('time') || entry.roles.includes('numeric') || entry.roles.includes('boolean')) return [];
        const executor = deps.executor as QueryExecutor & { executePositional?: QueryExecutor['executePositional'] };
        if (typeof executor.executePositional !== 'function') return [];
        const sql = memberCandidatesSql(relation, column, (name) => renderPhysicalIdentifier(name, connection?.driver, (value) => `"${value.replace(/"/g, '""')}"`));
        const found = await executor.executePositional(sql, [`%${literal.toLowerCase()}%`], connection, { maxRows: 8, ...(request.signal ? { signal: request.signal } : {}), ...(request.runBudget ? { deadlineMs: request.runBudget.remainingMs() } : {}) });
        return (found.rows as Array<Record<string, unknown>>)
          .map((row) => row.member)
          .filter((value): value is string => typeof value === 'string' && value.trim().length > 0);
      },
      // The option the user clicked is a governed ref, and the turn that
      // follows must carry it: a selection that only reaches the prompt can be
      // ignored, and the question then comes back a second time.
      ...(selectedMeaning(request, vocabulary) ? { selection: selectedMeaning(request, vocabulary)! } : {}),
      // An identity the user settled is carried the same way: the option names
      // the dimension and the member, so the next turn reads that person.
      ...(selectedMember(request) ? { memberSelection: selectedMember(request)! } : {}),
      ...(view.context ? { context: view.context } : {}),
      ...(conversationMemory ? { conversation: conversationMemory } : {}),
      explorationOptIn: explorationOptIn(request),
      // Research branches phrase hypotheses ("because", "drivers"); the
      // full-question clause check is for questions a person asked.
      clauseCoverage: request.requestedMode !== 'research',
      ...(request.signal ? { signal: request.signal } : {}),
      onVocabularyUpdate: (next) => { requestVocabulary = next; },
      // Room for one interpreter retry after a 90 s provider timeout plus the
      // rest of the turn; the engine's own hard deadline still wins.
      deadlineMs: request.runBudget ? Math.max(1, request.runBudget.remainingMs()) : 240_000,
      // The reading keeps enough of the window for new AI calls for the SQL draft.
      ...(request.runBudget ? { dispatchWindowMs: dispatchWindow } : {}),
      preparationCache: boundedPreparations,
      cacheScope: `${deps.getManifest().snapshotId}|${connection ? scopedKey(connectionKey(connection), executionScope) : 'none'}|${vocabulary.fingerprint}`,
      ...(deps.buildIdentity ? { build: deps.buildIdentity() } : {}),
      trace: (event) => emit({ type: 'executor.started', message: `${event.stage}${typeof event.detail === 'number' ? ` ${event.detail} ms` : ''}`, route }),
      onStep: (entry) => emit({ type: 'executor.started', message: entry.title, route, payload: { askStep: entry } }),
      ...overrides,
    });
    // How long the context took to assemble, beside the stages the pipeline
    // timed itself: the receipt is the only place a latency claim can be read from.
    const keepRunEvidence = (outcome: PipelineOutcome, state: AskRunState, withContext: boolean) => {
      if (!('receipt' in outcome) || !outcome.receipt) return;
      if (withContext) outcome.receipt.timings.context = contextMs;
      outcome.receipt.story = [...state.steps, ...(outcome.receipt.story ?? [])].sort((left, right) => left.at - right.at);
      outcome.receipt.dispatches.push(...state.draftDispatches);
      if (state.hostChecks.length) outcome.receipt.checks = [...(outcome.receipt.checks ?? []), ...state.hostChecks];
      // The joins an AI-written answer made, each with the relationship it followed.
      if (outcome.kind === 'answered' && outcome.candidate.tier === 'exploratory' && state.hostJoins?.length && outcome.receipt.context?.used && outcome.receipt.context.used.joins.length === 0) {
        outcome.receipt.context.used.joins = state.hostJoins;
      }
      outcome.receipt.physicalBindings = runtimeSchemaForVocabulary(currentVocabulary()).map((table) => ({ relation: table.relation, completeness: table.columnCompleteness ?? 'partial', columns: table.columns.length, targetFingerprint: connection ? fingerprintText(connectionKey(connection)) : undefined }));
    };
    // Settled readings run side by side each extend the request vocabulary;
    // neither may drop the relations the other described.
    const mergeVocabulary = (next: VocabularyIndex) => {
      const kept = requestVocabulary.entries.filter((entry) => !next.get(entry.ref));
      requestVocabulary = kept.length ? next.withEntries(kept) : next;
    };
    const scope: AskRequestScope = {
      request, route, contextMs, contextSteps: hostSteps,
      manifest: () => deps.getManifest().manifest,
      vocabulary: currentVocabulary,
      semanticLayer: () => deps.getSemanticLayer(),
      hasConnection: Boolean(connection),
      read: async (question, runOptions = {}) => {
        const onStep = runOptions.onStep ?? liveStep;
        const state = newRunState(onStep);
        const outcome = await runPipeline(state, {
          // A clarification the user picked for this question applies to its reading.
          question, stopAfter: 'reading', clauseCoverage: false,
          // Advanced analytics: a forecast, "unusual" or "since when" question read for the series programs.
          ...(runOptions.seriesReading ? { seriesReading: true } : {}),
          ...(runOptions.guidance ? { guidance: [deps.guidance?.(request), runOptions.guidance].filter(Boolean).join('\n\n') } : {}),
          explorationAuto: (runOptions.allowAiSql ?? true) && deps.autoExploration !== false,
          ...(runOptions.deadlineMs ? { deadlineMs: runOptions.deadlineMs } : {}),
          trace: undefined, onStep, onVocabularyUpdate: mergeVocabulary,
        });
        keepRunEvidence(outcome, state, false);
        return outcome;
      },
      runIntent: async (intent, runOptions) => {
        const onStep = runOptions.onStep ?? (() => undefined);
        const state = newRunState(onStep);
        if ((runOptions.origin ?? 'research_program') === 'research_program') state.researchProgramReading = true;
        const outcome = await runPipeline(state, {
          question: intent.reading, resolvedIntent: { intent, origin: runOptions.origin ?? 'research_program', ...(runOptions.fillGaps === false ? { fillGaps: false } : {}) },
          prior: undefined, priorExecuted: undefined, priorAnswerSummary: undefined, selection: undefined, memberSelection: undefined, conversation: undefined,
          explorationOptIn: false, explorationAuto: runOptions.allowAiSql && deps.autoExploration !== false, clauseCoverage: false,
          ...(runOptions.deadlineMs ? { deadlineMs: runOptions.deadlineMs } : {}),
          trace: undefined, onStep, onVocabularyUpdate: mergeVocabulary,
        });
        keepRunEvidence(outcome, state, false);
        return outcome;
      },
      dispatch: async (purpose, messages) => {
        const trace = deps.dispatchOptions?.(purpose, request);
        try {
          if (request.signal?.aborted) throw new Error('the request was cancelled before the AI call started');
          const text = await provider.generate(messages, { temperature: 0, ...(trace?.options ?? {}), ...(request.signal ? { signal: request.signal } : {}) });
          trace?.settle('ok');
          return text;
        } catch (error) {
          trace?.settle(request.signal?.aborted ? 'cancelled' : 'error', error);
          throw error;
        }
      },
    };
    const answer = async (): Promise<AgentRouteExecutorResult> => {
      const outcome = await runPipeline(requestState);
      keepRunEvidence(outcome, requestState, true);
      // An unscoped question whose context all came from one domain: Ask offers
      // to scope to it, and never narrows on that guess by itself.
      if ('receipt' in outcome && outcome.receipt?.context && !view.envelope.activeDomain && view.pack?.domainBriefing?.domainId) {
        outcome.receipt.context.suggestedDomain = view.pack.domainBriefing.domainId;
      }
      // A ref the interpreter named that the whole inventory holds but this
      // envelope does not is OUT OF SCOPE, not "does not exist": the reader is
      // told which domain owns it and what admits it — never its data.
      if (outcome.kind === 'failed' && outcome.stage === 'resolve' && outcome.receipt.failure?.reason === 'invalid' && outcome.receipt.failure.problems?.length) {
        const explained = explainOutOfScope(outcome.receipt.failure.problems, await baseIndexFor(connection), view.envelope);
        if (explained) {
          outcome.message = explained.message;
          outcome.text = `This could not be completed while reading the question: ${explained.message}`;
          outcome.receipt.failure = { ...outcome.receipt.failure, reason: 'out_of_scope', message: explained.message };
          outcome.receipt.outOfScope = explained.refs;
        }
      }
      // The same for a gap: a clause the reading could not place may name an
      // object another domain owns; the gap says so beside what it already says.
      if (outcome.kind === 'gap' && (outcome.gap === 'not_modeled' || outcome.gap === 'ambiguous' || outcome.gap === 'not_retrieved')) {
        const explained = explainOutOfScopeWords(`${request.question} ${outcome.message}`, await baseIndexFor(connection), currentVocabulary(), view.envelope);
        if (explained) {
          outcome.text = `${outcome.text} ${explained.message}`;
          outcome.receipt.outOfScope = explained.refs;
        }
      }
      return toExecutorResult(runId, outcome, startedAt);
    };
    return { scope, answer };
  };

  const execute: AgentRouteExecutor = async (context) => {
    const opened = await openRequest(context);
    return 'blocked' in opened ? opened.blocked : opened.answer();
  };
  const catalogNames = (scope: string = SHARED_EXECUTION_SCOPE): Set<string> => {
    const names = new Set<string>();
    const add = (name: unknown) => { if (typeof name === 'string' && name.trim()) names.add(name.trim().replace(/^["`[]|["`\]]$/g, '').toLowerCase()); };
    let source = vocabularyCache?.source;
    if (!source) {
      try { source = buildVocabularySource(sourceInputFor(undefined)); } catch { source = undefined; }
    }
    // Columns found through a person's own connection are known to that person only: a reader gets the names the
    // shared connection found and the ones their own scope found, never another person's.
    const probed = [...probedColumns.values()].filter((entry) => entry.scope === SHARED_EXECUTION_SCOPE || entry.scope === scope);
    const relations = [...(source?.relations ?? []), ...probed.map((entry) => entry.relation).filter((relation): relation is ProbedRelation => Boolean(relation))];
    for (const relation of relations) {
      for (const part of [relation.database, relation.schema, relation.name]) add(part);
      for (const column of [...(relation.columns ?? []), ...((relation as { embeddedColumns?: Array<{ name: string }> }).embeddedColumns ?? [])]) add(column.name);
    }
    for (const list of [source?.metrics, source?.measures, source?.dimensions, source?.entities]) {
      for (const item of (list ?? []) as Array<{ name: string; model?: string; physical?: { column?: string } }>) { add(item.name); add(item.model); add(item.physical?.column); }
    }
    for (const model of source?.models ?? []) { add(model.name); for (const part of (model.relation ?? '').split('.')) add(part); }
    for (const block of source?.blocks ?? []) { add(block.name); for (const output of block.contract?.outputs ?? []) add(output); }
    return names;
  };

  return {
    execute,
    catalogNames,
    baseVocabulary: async (request) => {
      let connection: ConnectionConfig | undefined;
      try { connection = await deps.resolveConnection(request); } catch { connection = undefined; }
      return baseIndexFor(connection);
    },
    openScope: async (context, options) => {
      const opened = await openRequest(context, options);
      return 'blocked' in opened ? opened : { scope: opened.scope };
    },
  };
}

function explorationOptIn(request: AgentRunRequest): boolean {
  const workspace = request.workspaceContext && typeof request.workspaceContext === 'object' ? request.workspaceContext as Record<string, unknown> : {};
  return workspace.explorationOptIn === true || request.requestedMode === 'sql';
}

/** Every physical call, corrective ones included, passes through the run's ledger. */
function withLedger(provider: AgentProvider, deps: AskPipelineHostDeps, request: AgentRunRequest): AgentProvider {
  if (!deps.dispatchOptions) return provider;
  let calls = 0;
  return {
    name: provider.name,
    available: () => provider.available(),
    generate: async (messages, options) => {
      calls += 1;
      const trace = deps.dispatchOptions!(calls === 1 ? 'resolve' : 'correct', request);
      try {
        // The host ledger contributes egress accounting only. It may not
        // replace the inherited cancellation signal carried by Ask.
        const text = await provider.generate(messages, { ...options, ...trace.options, ...(options?.signal ? { signal: options.signal } : {}) });
        trace.settle('ok');
        return text;
      } catch (error) {
        trace.settle('error', error);
        throw error;
      }
    },
  };
}

const sha = (value: string) => `sha256:${createHash('sha256').update(value).digest('hex')}`;

/**
 * A saved Ask scope that names a domain, subject area or skill the project no
 * longer has. Answering unscoped under a "Scoped to X" chip misleads, so the
 * run stops and says what to clear. Undefined when the scope resolves or is empty.
 */
export function askScopeProblem(manifest: DQLManifest | undefined, workspaceContext: unknown, snapshotId = ''): string | undefined {
  const scope = askScopeFromWorkspace(workspaceContext);
  // "uncategorized" is how a saved query says it has no domain; no project declares it.
  if (scope.domain && /^_?uncategorized$/i.test(scope.domain)) delete scope.domain;
  if (!manifest || (!scope.domain && !scope.modelAreaId && !scope.skillRefs?.length)) return undefined;
  // The saved query AI sends the saved query's own domain, not a scope the
  // person pinned. When that domain is gone (renamed, or the project was read
  // again) its AI answers across every domain instead of refusing.
  if (scope.domain && !scope.modelAreaId && !scope.skillRefs?.length && workspaceSurface(workspaceContext) === 'block-studio') return undefined;
  try {
    resolveDomainContextEnvelope({ manifest, activeDomain: scope.domain ?? null, purpose: scope.purpose, modelAreaId: scope.modelAreaId, skillRefs: scope.skillRefs, source: scope.domain ? 'explicit_ui' : 'inferred', snapshotId });
    return undefined;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/^Unknown domain:/.test(message)) return `Ask is scoped to the domain "${scope.domain}", which no longer exists. Clear the scope or pick another domain, then ask again.`;
    if (/model area/i.test(message)) return `Ask is scoped to a subject area that no longer exists${scope.domain ? ` in ${scope.domain}` : ''}. Clear the scope or pick another subject area, then ask again.`;
    if (/skill/i.test(message)) return 'Ask is pinned to a skill that no longer exists. Clear the scope, then ask again.';
    return undefined;
  }
}

function workspaceSurface(workspaceContext: unknown): string | undefined {
  const surface = workspaceContext && typeof workspaceContext === 'object' ? (workspaceContext as Record<string, unknown>).surface : undefined;
  return typeof surface === 'string' ? surface : undefined;
}

function scopeFailure(runId: string, message: string, startedAt: number): AgentRouteExecutorResult {
  const result = failure(runId, message, 'execution_error', startedAt);
  const receipt = result.askPipelineReceipt as PipelineReceipt;
  receipt.story = [{ version: 1, phase: 'read', title: 'The Ask scope no longer exists', detail: message, state: 'failed', at: Date.now() }];
  return {
    ...result,
    answerRefusalCode: 'modeling_gap',
    artifacts: (result.artifacts ?? []).map((artifact) => ({ ...artifact, title: 'The Ask scope no longer exists' })),
    nextActions: [{ id: 'clear-scope', label: 'Clear the Ask scope', route: 'generated_answer' }],
  };
}

function namedBlockFailure(runId: string, message: string, startedAt: number): AgentRouteExecutorResult {
  const result = failure(runId, message, 'execution_error', startedAt);
  const receipt = result.askPipelineReceipt as PipelineReceipt;
  receipt.failure = { stage: 'prepare', reason: 'named_block_not_served', message };
  receipt.tiers = [{ round: 0, tier: 'certified', outcome: 'refused', detail: message.slice(0, 580) }];
  receipt.story = [{ version: 1, phase: 'tier', title: 'The saved query the question names is not one Ask answers from', detail: message, state: 'missed', at: Date.now() }];
  return {
    ...result,
    answerRefusalCode: 'modeling_gap',
    artifacts: (result.artifacts ?? []).map((artifact) => ({ ...artifact, title: 'The named saved query was not used' })),
    nextActions: [],
  };
}

function failure(runId: string, message: string, code: 'provider_error' | 'execution_error', startedAt: number, options: { providerMissing?: boolean } = {}): AgentRouteExecutorResult {
  // Even a run that stops before reading the question tells the reader where
  // it stopped and why, in its own words, never a generic "not worked out".
  const receipt: PipelineReceipt = {
    version: 1, vocabularyFingerprint: '', dispatches: [], candidates: [], refusals: [], tiers: [],
    timings: { total: Date.now() - startedAt },
    failure: { stage: 'resolve', reason: code, message },
    story: [{ version: 1, phase: 'read', title: options.providerMissing ? 'No AI provider is connected' : code === 'provider_error' ? 'Could not reach an AI model' : 'Could not run the query', detail: message, state: 'failed', at: Date.now() }],
  };
  return {
    askPipelineReceipt: receipt,
    summary: message, answer: message, status: 'blocked', trustState: 'blocked', stopReason: 'blocked', resolvedRoute: 'generated_answer', answerRefusalCode: code,
    artifacts: [{ id: `${runId}:diagnostic`, kind: 'answer', title: options.providerMissing ? 'Ask needs an AI provider' : 'Could not answer', trustState: 'blocked', payload: options.providerMissing
      ? { kind: 'no_answer', text: message, answer: message, refusalCode: 'provider_error', providerMissing: true }
      : { kind: 'no_answer', text: message, answer: message, executionError: message } }],
    evaluations: [], nextActions: [{ id: 'retry-after-provider', label: options.providerMissing ? 'Ask again after connecting an AI provider' : 'Retry after fixing the AI model settings', route: 'generated_answer' }],
    telemetry: { version: 1, stageDurationsMs: { total: Date.now() - startedAt }, providerRoundTrips: 0, toolCalls: 0, sqlExecutions: 0, repairs: 0, egressReceipts: 0 },
  };
}

/** How a gap is headed: no matching data is not a modeling gap. */
/**
 * The clarification option the user picked, when it names something this
 * vocabulary holds. A selection the vocabulary cannot resolve is ignored here
 * (the router validates the id separately); it is never turned into SQL.
 */
export function selectedMember(request: AgentRunRequest): { ref: string; values: string[] } | undefined {
  const id = request.selectedEvidenceId?.trim();
  return id ? parseMemberOption(id) : undefined;
}

/**
 * The clarification option the user picked, when it names something this
 * vocabulary holds.
 */
export function selectedMeaning(request: AgentRunRequest, vocabulary: VocabularyIndex): { ref: string; label?: string } | undefined {
  const id = request.selectedEvidenceId?.trim();
  if (!id) return undefined;
  const entry = vocabulary.get(id) ?? vocabulary.resolve(id);
  return entry ? { ref: entry.ref, ...(entry.label ? { label: entry.label } : {}) } : undefined;
}

/**
 * The members of one column whose stored value CONTAINS a literal. Asked only
 * after a query that already filtered that column came back empty, so it opens
 * nothing new: it reads the column the answer was about, bounded to a handful
 * of values, and text columns only. "Curry" is not missing from the data — it
 * names two players.
 */
export function memberCandidatesSql(relation: string, column: string, quote: (name: string) => string, limit = 7): string {
  // `split('.')` turns "Db.With.Dot" into three names. Reuse the physical
  // parser used by probing and drafting; quoted components remain one exact
  // warehouse identifier while unquoted components use the connector dialect.
  const qualified = parsePhysicalIdentifier(relation)
    .map((part) => part.quoted ? `"${part.value.replace(/"/g, '""')}"` : quote(part.value))
    .join('.');
  // Shortest first: a member spelled exactly like the name, whatever its
  // capitals, is the shortest value containing it and is never cut by LIMIT.
  return `SELECT DISTINCT ${quote(column)} AS member FROM ${qualified} WHERE ${quote(column)} IS NOT NULL AND LOWER(CAST(${quote(column)} AS VARCHAR)) LIKE ? ORDER BY LENGTH(CAST(${quote(column)} AS VARCHAR)), 1 LIMIT ${limit}`;
}

/**
 * THE TWO THINGS A RELATIONSHIP MUST PROVE. A key that repeats in the relation
 * carrying the label multiplies the facts joined to it, and a key the label
 * relation does not hold drops rows silently — so a join nobody declared is
 * admitted only when the warehouse says the key is unique there AND every key
 * the facts carry appears there. One statement answers both.
 */


/** A key both relations spell the same way, and that reads like an identifier. */
export function sharedKeyColumn(factColumns: Iterable<string>, labelColumns: Iterable<string>): string | undefined {
  const label = new Map([...labelColumns].map((column) => [column.toLowerCase(), column]));
  const shared = [...factColumns].filter((column) => label.has(column.toLowerCase()));
  return shared.find((column) => /(^|_)(id|key)$/i.test(column)) ?? undefined;
}

/**
 * The key a warehouse proof tests between two relations: a key column both
 * carry under one name, or a key named for the table it points at
 * (OPPORTUNITY_ID on the facts, ID on SFDC.OPPORTUNITY). A candidate is only a
 * candidate; the proof of uniqueness and coverage decides.
 */
export function sharedKeyPair(factColumns: Iterable<string>, labelColumns: Iterable<string>, labelRelation?: string): { from: string; to: string } | undefined {
  const facts = [...factColumns];
  const labels = [...labelColumns];
  const same = sharedKeyColumn(facts, labels);
  if (same) return { from: same, to: same };
  const table = labelRelation ? parsePhysicalIdentifier(labelRelation).pop()?.value.toLowerCase() : undefined;
  const labelId = labels.find((column) => /^id$/i.test(column));
  if (!table || !labelId) return undefined;
  const singular = table.endsWith('ies') ? `${table.slice(0, -3)}y` : table.endsWith('s') && !table.endsWith('ss') ? table.slice(0, -1) : table;
  const from = facts.find((column) => [`${singular}_id`, `${table}_id`].includes(column.toLowerCase()));
  return from ? { from, to: labelId } : undefined;
}

/**
 * The context ledger, in one line the reader can check: how many governed
 * objects the question was read against and in which domain, how many were
 * shown, which skills and hints were selected, and what the answer used.
 */
export function contextEvaluation(receipt: { context?: ContextLedgerV1 }): Array<{ id: string; label: string; passed: boolean; severity: 'info'; message: string }> {
  const ledger = receipt.context;
  if (!ledger?.admitted) return [];
  const admitted = Object.values(ledger.admitted.byKind).reduce((sum, count) => sum + count, 0);
  const shown = Object.values(ledger.rendered?.byKind ?? {}).reduce((sum, count) => sum + count, 0);
  const where = ledger.envelope?.activeDomain ? ` in ${ledger.envelope.activeDomain}` : '';
  const shortName = (ref: string) => ref.replace(/^(skill|hint):/, '').split('::').pop() ?? ref;
  const skills = ledger.rendered?.skills.length ? `; skill${ledger.rendered.skills.length === 1 ? '' : 's'} ${ledger.rendered.skills.map(shortName).join(', ')}` : '';
  const hints = ledger.rendered?.hints.length ? `; approved correction${ledger.rendered.hints.length === 1 ? '' : 's'} ${ledger.rendered.hints.map(shortName).join(', ')}` : '';
  const unrendered = ledger.selected?.unrendered.length ? `; ${ledger.selected.unrendered.length} of the refs the reading used were found beyond the cards shown` : '';
  const used = ledger.used?.tier ? `; answered on the ${ledger.used.tier} tier${ledger.used.engine ? ` (${ledger.used.engine})` : ''}` : '';
  const joins = (ledger.used?.joins ?? []).map((join) => join.authority === 'proven_default'
    ? 'a join proven on the warehouse (structurally safe on this snapshot and connection; not a certified business relationship)'
    : join.source === 'semantic_layer' ? 'a semantic-layer join' : `a certified relationship${join.relationshipId ? ` (${shortName(join.relationshipId)})` : ''}`);
  const joined = joins.length ? `; joins: ${[...new Set(joins)].join(', ')}` : '';
  return [{ id: 'pipeline-context', label: 'Context read', passed: true, severity: 'info', message: `Read against ${admitted} governed objects${where} (${shown} shown)${skills}${hints}${unrendered}${used}${joined}.` }];
}

export function gapPresentation(gap: Extract<PipelineOutcome, { kind: 'gap' }>['gap'], message?: string): { title: string; code: 'policy_blocked' | 'ambiguous' | 'no_data' | 'modeling_gap' } {
  if (gap === 'denied') return { title: 'Blocked by policy', code: 'policy_blocked' };
  if (gap === 'ambiguous') return { title: 'One detail is missing', code: 'ambiguous' };
  // The heading names what actually came back empty. A card titled "for that
  // period" over a body about a member nobody could find contradicts itself,
  // and the reader believes the heading.
  if (gap === 'not_retrieved') {
    if (message && /^the certified saved query\b.* returned nothing for this question$/.test(message)) return { title: 'The certified saved query returned nothing', code: 'no_data' };
    if (message && /no rows matched\s+"/.test(message)) return { title: 'No matching data for that name', code: 'no_data' };
    if (message && /no rows matched the restriction/.test(message)) return { title: 'No matching data under those filters', code: 'no_data' };
    return { title: 'No matching data for that period', code: 'no_data' };
  }
  return { title: 'No answer', code: 'modeling_gap' };
}

/**
 * A certified block, compiled and bound the way Block Studio, Apps and the
 * Notebook run it: values from the shared invocation contract (declared
 * defaults, values the question states outright, explicit inputs), SQL
 * lowered by the DQL compiler to positional placeholders, and the bound
 * values in placeholder order. No template placeholder survives.
 */
export function prepareBlockForAsk(
  projectRoot: string,
  entry: VocabularyEntry | undefined,
  context: { question?: string; parameters?: Record<string, unknown> },
  driver?: string,
  semantic?: { layer: SemanticLayer; compose(source: string, parameters: Record<string, unknown>, request: SemanticCompileRequest): { sql: string } | { error: string } },
): PreparedBlock | undefined {
  if (!entry || entry.kind !== 'block') return undefined;
  if (!entry.sourcePath) {
    // No declaration on disk: the raw query is only usable without parameters.
    return entry.sql && !/\$\{/.test(entry.sql) ? { sql: entry.sql, params: [], parameters: [] } : { error: 'the block declaration is not available to bind its parameters' };
  }
  let source: string;
  try {
    source = readFileSync(join(projectRoot, entry.sourcePath), 'utf8');
  } catch (error) {
    return { error: `the block source could not be read (${entry.sourcePath}): ${error instanceof Error ? error.message : String(error)}` };
  }
  const invocation = prepareBlockInvocation({ block: entry.name, source, question: context.question, surface: 'ask_ai', ...(context.parameters ? { parameters: context.parameters, parameterSources: Object.fromEntries(Object.keys(context.parameters).map((name) => [name, 'question' as const])) } : {}) });
  if (invocation.errors.length) return { error: invocation.errors.join(' '), unresolved: invocation.unresolvedParameters };
  if (invocation.unresolvedParameters.length) return { error: `it still needs values for ${invocation.unresolvedParameters.join(', ')}`, unresolved: invocation.unresolvedParameters };
  // A semantic block (a saved From Metrics answer) has no SQL of its own: it
  // is composed from the semantic layer with its parameters, as its page runs
  // it. Without a layer the plan below refuses with the notebook's words.
  const declared = semantic ? semanticBlockRequest(source) : undefined;
  let semanticSql: string | undefined;
  if (semantic && declared) {
    const composed = semantic.compose(source, invocation.values, declared);
    if ('error' in composed) return { error: composed.error };
    semanticSql = composed.sql;
  }
  let plan: ReturnType<typeof buildExecutionPlan>;
  try {
    plan = buildExecutionPlan({ id: `ask-${entry.name}`, type: 'dql', source, title: entry.name }, { ...(driver ? { driver } : {}), parameters: invocation.values, ...(semantic && semanticSql !== undefined ? { semanticLayer: semantic.layer, semanticSql } : {}) });
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  if (!plan?.sql) return { error: 'the block produced no executable SQL' };
  const specs = [...plan.sqlParams].sort((left, right) => left.position - right.position);
  // The invocation's resolved values win (a question's "top 3" over the declared default); the plan's variables are the declared defaults.
  const params = specs.map((spec) => (invocation.values[spec.name] !== undefined ? invocation.values[spec.name] : plan.variables[spec.name] !== undefined ? plan.variables[spec.name] : spec.literalValue));
  const missing = specs.filter((spec, index) => params[index] === undefined).map((spec) => spec.name);
  if (missing.length) return { error: `no value bound for ${missing.join(', ')}`, unresolved: missing };
  if (/\$\{\s*[A-Za-z_][A-Za-z0-9_]*\s*\}/.test(plan.sql)) return { error: 'a template placeholder survived compilation' };
  const sources = new Map(invocation.resolvedParameters.map((parameter) => [parameter.name, parameter.source]));
  // A semantic block's inputs are composed into its SQL as values, not bound to
  // placeholders: they are still the values it ran with (its period, its row
  // count), so the certified guard and the answer read them here.
  const composedInputs = semanticSql !== undefined
    ? invocation.resolvedParameters.filter((parameter) => !specs.some((spec) => spec.name === parameter.name)).map((parameter) => ({ name: parameter.name, position: 0, value: parameter.value, source: parameter.source }))
    : [];
  return {
    sql: plan.sql,
    params,
    parameters: [...specs.map((spec, index) => ({ name: spec.name, position: spec.position, value: params[index], source: sources.get(spec.name) ?? 'default' })), ...composedInputs],
    ...(entry.contract?.outputs?.length ? { outputs: entry.contract.outputs } : {}),
    source,
    sourcePath: entry.sourcePath,
  };
}

/** The metrics and fields a semantic block declares, for choosing the tables it compiles on; undefined for any other block. */
function semanticBlockRequest(source: string): SemanticCompileRequest | undefined {
  let block: BlockDeclNode | undefined;
  try {
    block = new Parser(source, '<ask-block>').parse().statements.find((statement): statement is BlockDeclNode => statement.kind === NodeKind.BlockDecl);
  } catch {
    return undefined;
  }
  if (!block || block.blockType !== 'semantic') return undefined;
  const metrics = block.metricsRef?.length ? block.metricsRef : block.metricRef ? [block.metricRef] : [];
  const filters = (block.filterBindings ?? []).map((binding) => ({ dimension: binding.binding }));
  return {
    metrics,
    dimensions: block.dimensionsRef ?? [],
    ...(filters.length ? { filters } : {}),
    ...(block.timeDimension ? { timeDimension: { name: block.timeDimension, granularity: block.granularity ?? 'day' } } : {}),
  };
}

/**
 * What a connection has proven it cannot see. The catalog is a snapshot of the
 * project's models; the connection is the warehouse as it is right now. When
 * the two disagree the disagreement is durable for the session: asking the
 * same missing table again costs another failed round trip and tells the
 * reader nothing new, so the second question is refused before SQL.
 */
interface MissingRelationEvidence {
  expiresAt: number;
  /** Original warehouse spelling for an actionable, non-quoted diagnostic. */
  relation: string;
}

const MISSING_RELATION_TTL_MS = 60_000;
const missingByConnection = new Map<string, Map<string, MissingRelationEvidence>>();

/** A stable key for a connection: the account and database, never a credential. */
export function connectionKey(connection: ConnectionConfig): string {
  // Keep cache reuse scoped to the execution identity, never a credential.
  // Snowflake role/warehouse/database changes can alter INFORMATION_SCHEMA
  // visibility without changing account or host, so omitting them turns a
  // short-lived observation into the wrong target's metadata.
  const candidate = connection as ConnectionConfig & Record<string, unknown>;
  const fields: Array<[string, unknown]> = [
    ['driver', connection.driver], ['account', connection.account], ['host', connection.host], ['port', connection.port],
    ['database', connection.database ?? connection.catalog], ['schema', connection.schema], ['warehouse', connection.warehouse], ['role', connection.role],
    ['user', connection.username ?? candidate.user], ['filepath', connection.filepath], ['dataFolder', connection.dataFolder], ['project', connection.projectId],
    ['runtimeGeneration', candidate.runtimeGeneration ?? candidate.runtime_generation ?? candidate.generationId],
    ['currentDatabase', candidate.currentDatabase], ['currentSchema', candidate.currentSchema],
  ];
  return fields
    .filter(([, value]) => value !== undefined && value !== '')
    .map(([name, value]) => `${name}=${String(value)}`)
    .join('|');
}

/** What the tables chosen for a draft may take: about four and a half thousand tokens. */
const DRAFT_TABLES_CHARS = 18_000;
/** The model rules a draft reads, at most: a domain's rules are few and each is a sentence or two. */
/** Measured rules (RFC 0012) are short facts with numbers; a drafted model holds about ten. */
const MODEL_RULES_IN_DRAFT = 12;
const MODEL_RULE_CHARS = 800;

/**
 * What a modeled entity says about the table it binds, for the SQL drafter:
 * its grain and its business context (where its rows stop, which rows count).
 * The reading saw the same words; the drafter writes the filters.
 */
export function modeledMeaning(entry: Pick<VocabularyEntry, 'grain' | 'businessContext' | 'deprecated' | 'useInstead'>): string {
  const parts = [
    entry.deprecated ? 'deprecated in the model: do not answer from it' : '',
    !entry.deprecated && entry.useInstead ? `the drafted model prefers ${entry.useInstead.relation}${entry.useInstead.reason ? ` (${clipText(entry.useInstead.reason, 200)})` : ''}` : '',
    entry.grain ? `one row per ${grainText(entry.grain)}` : '',
    entry.businessContext ? clipText(entry.businessContext, 600) : '',
  ].filter(Boolean);
  return parts.length ? ` modeled: ${parts.join('. ').replace(/\.\./g, '.')}` : '';
}
/** A business model of up to this many tables is shown to the drafter whole (RFC 0012, F1). */
const WHOLE_MODEL_TABLES = 30;
/** The schema a warehouse-first draft may read whole: about ten thousand tokens. */
const WHOLE_SCHEMA_CHARS = 40_000;
/** The same with the column value profile beside each column: about fifteen thousand tokens. */
const WHOLE_SCHEMA_WITH_VALUES_CHARS = 60_000;

/** The reason the result review sent a statement back (pipeline.ts words it). */
const REVIEW_REVISION = /^the statement ran and returned \d+ rows?, but the result does not answer the question as asked/;

/**
 * Whether the previous statement RAN and comes back for another look (the
 * result review's revision on every project; an empty result too on a
 * warehouse-first project) rather than being rejected by the warehouse. A dbt
 * project's empty-result redraft keeps its recorded wording.
 */
function ranWithoutError(error: string, warehouseFirst: boolean): boolean {
  return REVIEW_REVISION.test(error) || (warehouseFirst && /^the statement ran\b/.test(error));
}

/**
 * WHAT A RESULT LOOKS LIKE, without what it says. Row count, each column's
 * distinct and NULL counts, repeated rows: enough to see a date that did not
 * parse (a column entirely NULL), four rows where one number was asked, or a
 * name the question asked for and the result lacks. No value from the result
 * is included: an ordinary Ask run releases no result rows to the provider
 * (provider-egress.ts), whatever the project configures.
 */
export function resultShapeForReview(result: { columns?: Array<string | { name: string }>; rows: Array<Record<string, unknown>>; rowCount: number }): string {
  const rows = result.rows.slice(0, 500);
  const names = (result.columns ?? []).map((column) => typeof column === 'string' ? column : column.name);
  const columns = names.length ? names : Object.keys(rows[0] ?? {});
  const lines = [`rows: ${result.rowCount}${result.rowCount > rows.length ? ` (shape read from the first ${rows.length})` : ''}`];
  for (const column of columns) {
    const values = rows.map((row) => row[column]);
    const nulls = values.filter((value) => value === null || value === undefined).length;
    const distinct = new Set(values.filter((value) => value !== null && value !== undefined).map((value) => typeof value === 'bigint' ? value.toString() : JSON.stringify(value) ?? String(value))).size;
    lines.push(`- ${column}: ${nulls === values.length && values.length > 0 ? 'every value NULL' : `${distinct} distinct${nulls ? `, ${nulls} NULL` : ''}`}`);
  }
  const seen = new Set<string>();
  let repeated = 0;
  for (const row of rows) {
    const key = columns.map((column) => { const value = row[column]; return typeof value === 'bigint' ? value.toString() : JSON.stringify(value ?? null); }).join('\u0001');
    if (seen.has(key)) repeated += 1; else seen.add(key);
  }
  if (repeated) lines.push(`repeated rows: ${repeated}`);
  return lines.join('\n');
}

const RESULT_REVIEW_SYSTEM = 'You check one query result against the question it should answer. You see the question, the SQL and the shape of what it returned. Reply with JSON only: {"answers": true} when the result can answer the question as asked, or {"answers": false, "problem": "<one sentence: the concrete defect and what to change>"}. Report a defect only when the shape shows it: a column that is entirely NULL (a date that did not parse, a join that matched nothing), a row count that contradicts a number the question itself states (it asks for one number, a top 5 or the single best, and the result has another count), a column the question asks for that is missing (a name, a count), repeated rows, or a total at another level than asked (per invoice where the question asks per country). You cannot see the data, so never assume how many rows it holds: a breakdown "by X" lists the X that have data, and fewer rows than you would expect is not a defect. Never question a definition, filter or formula the question leaves open; when in doubt, it answers.';

/**
 * What a draft for an engine must know that the model gets wrong by default.
 * Facts about the engine, not about any question. Shown on warehouse-first
 * projects, where they were measured; a dbt project's prompts are recorded
 * provider evidence (the golden replays) and change only with a re-record.
 * Engines without an entry get no line.
 */
const DIALECT_NOTES: Record<string, string> = {
  sqlite: [
    'there is no MEDIAN, PERCENTILE_CONT or STDDEV function: compute a median by ordering the values and averaging the middle one or two (ROW_NUMBER() and COUNT(*) OVER ()), and a standard deviation from AVG(x*x) - AVG(x)*AVG(x)',
    'integer divided by integer truncates: multiply by 1.0 first for a ratio or average of counts',
    'dates and timestamps are stored as TEXT: use date(), strftime(\'%Y\', col), strftime(\'%Y-%m\', col) and julianday(); check the stored format before comparing',
    'concatenate with ||; there is no LEFT() or RIGHT(): use substr()',
    'window functions (ROW_NUMBER, RANK, LAG, SUM() OVER) and WITH RECURSIVE are supported',
  ].join('; '),
};

/** Relation names as SQL writes them, lowercased and unquoted. */
function relationsInSql(sql: string): string[] {
  const found = new Set<string>();
  for (const match of sqlForRelationScan(sql).matchAll(/(?:FROM|JOIN)\s+((?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[A-Za-z_][\w$]*)(?:\s*\.\s*(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[A-Za-z_][\w$]*)){0,2})/gi)) {
    const name = (match[1] ?? '').trim();
    if (name) found.add(name);
  }
  return [...found];
}

/** Exact Snowflake-aware identity for a relation already written in SQL. */

/** A legacy two-part alias is safe only for an unqualified SQL reference. */
function relationTailKey(name: string): string | undefined {
  return parsePhysicalIdentifier(name).length < 2 ? undefined : `tail:${tableKey(name, 'tail')}`;
}

/** The relation this query reads that the connection is already known to lack. */
export function knownMissingRelation(key: string, sql: string): string | undefined {
  const missing = missingByConnection.get(key);
  if (!missing || missing.size === 0) return undefined;
  const now = Date.now();
  for (const [relation, evidence] of missing) if (evidence.expiresAt <= now) missing.delete(relation);
  for (const relation of relationsInSql(sql)) {
    const evidence = missing.get(tableKey(relation));
    if (evidence) return evidence.relation;
    // The current connection's database is part of its cache key, so a legacy
    // schema.table statement can reuse a definite failure learned from the
    // fully qualified version. A different fully-qualified database never
    // consults this alias.
    if (parsePhysicalIdentifier(relation).length === 2) {
      const tailEvidence = relationTailKey(relation) ? missing.get(relationTailKey(relation)!) : undefined;
      if (tailEvidence) return tailEvidence.relation;
    }
  }
  return undefined;
}

/** Record what a failed query proved about the connection, and what a successful one disproved. */
export function recordRelationEvidence(key: string, sql: string, failure?: { class: string; relations: string[] }, rawMessage?: string): void {
  if (!failure) {
    const missing = missingByConnection.get(key);
    if (!missing) return;
    for (const relation of relationsInSql(sql)) {
      missing.delete(tableKey(relation));
      const tail = relationTailKey(relation);
      if (tail) {
        // A success on a legacy schema.table reference disproves the bounded
        // negative observation recorded from its fully-qualified spelling on
        // this same target. Remove both forms together.
        for (const [cacheKey, evidence] of missing) {
          if (cacheKey === tail || relationTailKey(evidence.relation) === tail) missing.delete(cacheKey);
        }
      }
    }
    return;
  }
  if (failure.class !== 'relation_missing') return;
  // Snowflake intentionally combines a missing object and an access denial in
  // one message. Caching that message as absence would survive a role change
  // and turn a permission/configuration problem into a false catalog claim.
  if (/does not exist\s+or\s+not authorized|not exist\s+or\s+not authorized/i.test(rawMessage ?? '')) return;
  const named = failure.relations.length ? failure.relations : relationsInSql(sql);
  if (named.length !== 1) return;
  const missing = missingByConnection.get(key) ?? new Map<string, MissingRelationEvidence>();
  const namedRelation = named[0]!;
  const sourceRelation = relationsInSql(sql).find((relation) => relationTailKey(relation) === relationTailKey(namedRelation)) ?? namedRelation;
  const evidence = { expiresAt: Date.now() + MISSING_RELATION_TTL_MS, relation: namedRelation };
  // Use the exact relation that was actually submitted, since Snowflake error
  // text drops quote state. The original error spelling remains the user-facing
  // diagnostic.
  missing.set(tableKey(sourceRelation), evidence);
  const tail = relationTailKey(namedRelation);
  if (tail) missing.set(tail, evidence);
  setBounded(missingByConnection, key, missing, SCOPED_CACHE_ENTRIES);
}

/** Test seam: forget everything learned about connections. */
export function resetRelationEvidence(): void {
  missingByConnection.clear();
}

export function toExecutorResult(runId: string, outcome: PipelineOutcome, startedAt: number): AgentRouteExecutorResult {
  const receipt = outcome.receipt;
  const telemetry: AgentRouteExecutorResult['telemetry'] = {
    version: 1,
    stageDurationsMs: {
      ...(receipt.timings.context !== undefined ? { context: receipt.timings.context } : {}),
      ...(receipt.timings.resolve !== undefined ? { meaning: receipt.timings.resolve } : {}),
      ...(receipt.timings.execute !== undefined ? { execution: receipt.timings.execute } : {}),
      total: Date.now() - startedAt,
    },
    providerRoundTrips: receipt.dispatches.length,
    toolCalls: receipt.candidates.length + receipt.refusals.length,
    sqlExecutions: receipt.warehouse?.executions ?? (receipt.executed ? 1 : 0),
    ...(receipt.warehouse ? { sqlAttempts: receipt.warehouse.attempts, sqlFailures: receipt.warehouse.failures } : {}),
    repairs: receipt.dispatches.filter((dispatch) => dispatch.purpose.includes('repair')).length,
    egressReceipts: receipt.dispatches.length,
  };
  const common = { askIntentV1: outcome.intent, askPipeline: receipt };
  const withReceipt = <T extends AgentRouteExecutorResult>(result: T): T => ({ ...result, askPipelineReceipt: receipt });
  if (outcome.kind === 'conversation' || outcome.kind === 'definition') {
    return withReceipt({ summary: outcome.kind === 'definition' ? 'Explained a governed definition.' : 'Replied conversationally.', answer: outcome.reply, answerKind: 'conversational', status: 'completed', trustState: 'not_applicable', stopReason: 'conversational_reply', resolvedRoute: 'conversation', artifacts: [], evaluations: [], nextActions: [], telemetry });
  }
  if (outcome.kind === 'clarify') {
    const clarificationOptions: NonNullable<AgentRouteExecutorResult['clarificationOptions']> = outcome.options.map((option) => ({ id: option.ref, label: option.label, ...(option.description ? { description: option.description } : {}), kind: option.ref.startsWith('member:') ? 'member' : 'vocabulary' }));
    return withReceipt({ summary: outcome.question, answer: outcome.question, status: 'needs_clarification', trustState: 'not_applicable', stopReason: 'needs_clarification', resolvedRoute: 'clarify', answerRefusalCode: 'ambiguous', clarificationOptions, artifacts: [{ id: `${runId}:clarify`, kind: 'answer', title: 'One question before running this', trustState: 'not_applicable', payload: { kind: 'no_answer', text: outcome.question, answer: outcome.question, ...common } }], evaluations: [], nextActions: [{ id: 'clarify', label: 'Clarify question', route: 'generated_answer' }], telemetry });
  }
  if (outcome.kind === 'gap') {
    // A why-question Ask declined is the question Research investigates.
    const asksWhy = (outcome.intent?.unresolved ?? []).some((clause) => clause.kind === 'unsupported' && /\b(why|drivers?|reasons?|because)\b/i.test(clause.clause));
    const nextActions: AgentRunNextAction[] = [
      ...(asksWhy ? [{ id: 'investigate-drivers', label: 'Investigate the drivers', route: 'research' as const }] : []),
      ...(outcome.receipt.context?.suggestedDomain ? [{ id: 'scope-to-domain', label: `Scope Ask to ${outcome.receipt.context.suggestedDomain}`, route: 'generated_answer' as const }] : []),
      ...(receipt.outOfScope?.length ? [{ id: 'widen-scope', label: 'Ask with a purpose that imports it, or declare the import in Domain Studio', route: 'modeling_draft' as const }] : []),
      { id: 'review-metadata-gap', label: 'Review what the project models', route: 'blocked' },
      ...(outcome.offerExploration ? [{ id: 'explore-review-required', label: 'Explore the physical tables (review-required)', route: 'generated_answer' as const }] : []),
    ];
    const presentation = gapPresentation(outcome.gap, outcome.message);
    // A statement that ran before the gap was declared (an empty aggregate) is on the refused answer as on an
    // answered one, so the host's audit fingerprints it (observability.ts, answerAuditEvent).
    const ran = outcome.executedSql ? { executedSql: outcome.executedSql } : {};
    return withReceipt({ summary: outcome.text, answer: outcome.text, status: 'blocked', trustState: 'blocked', stopReason: 'blocked', resolvedRoute: 'generated_answer', answerRefusalCode: presentation.code, artifacts: [{ id: `${runId}:gap`, kind: 'answer', title: presentation.title, trustState: 'blocked', payload: { kind: 'no_answer', text: outcome.text, answer: outcome.text, gap: { kind: outcome.gap, message: outcome.message, nearest: outcome.nearest }, ...ran, ...common } }], evaluations: [], nextActions, telemetry });
  }
  if (outcome.kind === 'failed') {
    const outOfScope = receipt.failure?.reason === 'out_of_scope';
    const invalid = receipt.failure?.reason === 'invalid';
    const ran = outcome.executedSql ? { executedSql: outcome.executedSql } : {};
    return withReceipt({ summary: outcome.text, answer: outcome.text, status: 'blocked', trustState: 'blocked', stopReason: 'blocked', resolvedRoute: 'generated_answer', answerRefusalCode: outOfScope || invalid ? 'modeling_gap' : outcome.stage === 'resolve' ? 'provider_error' : 'execution_error', artifacts: [{ id: `${runId}:failed`, kind: 'answer', title: outcome.stage === 'execute' ? 'The query failed on the warehouse' : outOfScope ? 'Outside this question\'s scope' : 'Could not prepare the query', trustState: 'blocked', payload: { kind: 'no_answer', text: outcome.text, answer: outcome.text, executionError: outcome.message, failedStage: outcome.stage, ...ran, ...common } }], evaluations: [], nextActions: outOfScope
      ? [{ id: 'widen-scope', label: 'Ask with a purpose that imports it, or declare the import in Domain Studio', route: 'modeling_draft' }]
      : [{ id: 'review-analytical-failure', label: 'Review the interpretation and the engine message', route: 'blocked' }], telemetry });
  }
  if (outcome.kind !== 'answered') throw new Error(`unreachable pipeline outcome ${String((outcome as { kind: string }).kind)}`);
  const { candidate, result } = outcome;
  const certified = candidate.trust === 'certified';
  // A semantic compile that joins through a draft or unmodeled relationship:
  // the figures still come from governed definitions (no AI wrote the SQL),
  // but the answer is labelled for review, not From Metrics, and says which join.
  const joinDoubt = candidate.tier === 'semantic' && candidate.trust === 'review_required';
  const reviewRequired = candidate.trust === 'review_required' && !joinDoubt;
  // A certified block served as published for a question it cannot answer
  // with identity is evidence: governed trust, the block as its source.
  const blockAsEvidence = candidate.tier === 'certified' && !certified;
  const route = certified ? { tier: 'certified_block', label: 'Certified saved query' } : blockAsEvidence ? { tier: 'certified_block', label: 'Certified saved query, served as evidence' } : reviewRequired ? { tier: 'generated_sql', label: 'AI-drafted SQL (review required)' } : { tier: 'semantic_metric', label: 'Semantic metric' };
  // GOVERNED MEANS THE WHOLE QUESTION. A semantic answer is labelled governed
  // only when its reading uses everything the question names and meets every
  // obligation it recorded. A word the reading left unused ("premium" in "the
  // total amount of premium") or an output it could not carry means the
  // governed definitions answered a question near the one asked: the numbers
  // are shown, labelled for review, with the reason.
  const doubt = governedCoverageDoubt(receipt);
  const coverageDoubt = !certified && !reviewRequired && (doubt.reasons.length > 0 || joinDoubt);
  const effectiveTrust = effectiveAnsweredTrust({ certified, reviewRequired, coverageDoubt });
  const trustState = effectiveTrust.trustState;
  const payload = {
    kind: certified ? 'certified' : 'uncertified',
    route,
    sourceTier: certified || blockAsEvidence ? 'certified_artifact' : candidate.tier === 'semantic' ? 'semantic_layer' : 'dbt_manifest',
    trustState,
    certification: effectiveTrust.certification,
    reviewStatus: effectiveTrust.reviewStatus,
    text: outcome.text,
    answer: outcome.text,
    // What the conversation keeps for the next question: the technical record (keys, tables, filters), not the
    // reader's words (conversationTurnInputFromRun).
    ...(outcome.record && outcome.record !== outcome.text ? { answerRecord: outcome.record } : {}),
    sql: candidate.sql,
    ...(candidate.params?.length ? { sqlParams: candidate.params } : {}),
    result: {
      columns: result.columns, rows: result.rows, rowCount: result.rowCount, executionTime: result.executionTimeMs, sql: candidate.sql,
      // Canonical result identity is a bare sha256 hex: every reader of
      // execution proof (Research branches, result follow-ups) validates that shape.
      resultFingerprint: createHash('sha256').update(JSON.stringify({ columns: result.columns, rows: result.rows })).digest('hex'), trustState, answerTier: route.tier, ...(result.truncated ? { truncated: true } : {}),
      // The units contract; absent on legacy results, which render exactly as before.
      ...(result.columnsMeta?.length ? { columnsMeta: result.columnsMeta } : {}),
      // What the statement used (Athena only): the run details' "Athena (DuckDB engine) · 60 DPU · 13.1 s".
      ...(result.warehouseStats ? { warehouseStats: result.warehouseStats } : {}),
    },
    ...(candidate.sourceRef ? { certifiedBlockRef: candidate.sourceRef } : {}),
    ...(candidate.sourceRef && candidate.sourceOwner ? { certifiedBlockOwner: candidate.sourceOwner } : {}),
    ...(candidate.artifact !== undefined ? { dqlArtifact: candidate.artifact } : {}),
    proof: [...candidate.proof, ...(receipt.executed?.proofs ?? [])],
    ...common,
  };
  // A join the AI wrote with no relationship behind it can be saved as one.
  const undeclaredJoin = (receipt.context?.used?.joins ?? []).find((join) => join.authority === 'none' && join.relations?.length === 2 && (join.keys?.length ?? 0) > 0);
  // An answer whose SQL the AI wrote from the schema is never headed as governed.
  // The card's title comes from the same trust decision as the run, the badge
  // and the payload, and names the source the figures came from.
  const artifact: AgentRunArtifact ={ id: `${runId}:answer`, kind: 'answer', title: answeredArtifactTitle(trustState, certified ? 'certified_block' : reviewRequired ? 'ai_sql' : blockAsEvidence ? 'block_as_evidence' : 'governed_definitions'), trustState, payload };
  return withReceipt({
    summary: outcome.text, answer: outcome.text, status: 'completed', trustState,
    stopReason: effectiveTrust.stopReason,
    resolvedRoute: certified ? 'certified_answer' : candidate.tier === 'semantic' ? 'semantic_answer' : 'generated_answer',
    answerTier: route.tier, result: payload.result, artifacts: [artifact],
    evaluations: [
      ...contextEvaluation(receipt),
      { id: 'pipeline-interpretation', label: 'Interpretation', passed: true, severity: 'info', message: `Read as: ${outcome.intent.reading || 'the intent below'}` },
      { id: 'pipeline-preparation', label: certified ? 'Certified entailment' : candidate.tier === 'semantic' ? 'Semantic compilation' : reviewRequired ? 'AI-drafted SQL checks' : 'Certified saved query', passed: true, severity: 'info', message: candidate.proof.join(' ') },
      ...(receipt.executed?.proofs ?? []).map((proof, index) => ({ id: `pipeline-execution-${index + 1}`, label: 'Execution proof', passed: true, severity: 'info' as const, message: proof })),
      // Words the reading does not use are never a passed check; the
      // evaluation carries no repair action, so it informs and does not loop.
      // A restriction the reading did not apply is a warning; a word it may
      // cover under another name is a question, never a claim of omission.
      ...coverageEvaluations(receipt),
      ...(coverageDoubt && doubt.reasons.length > 0 ? [{ id: 'pipeline-governed-coverage', label: 'From Metrics label', passed: false, severity: 'warning' as const, message: `Computed from governed definitions, but labelled for review: the reading does not account for ${doubt.reasons.join('; ')}.` }] : []),
      ...(joinDoubt ? [{ id: 'pipeline-governed-joins', label: 'From Metrics label', passed: false, severity: 'warning' as const, message: `Computed from governed definitions, but labelled for review: ${candidate.trustCaveat ?? 'a join it takes is not a certified relationship'}` }] : []),
      ...(receipt.grounding ?? []).filter((note) => note.startsWith('identity:') && /share the name/.test(note)).map((note, index) => ({ id: `pipeline-identity-${index + 1}`, label: 'Identity', passed: true, severity: 'warning' as const, message: note.slice('identity:'.length).trim() })),
      // A certified block served as published with a label-only grouping
      // says so: the answer cannot keep two same-named entities apart.
      ...(candidate.tier === 'certified' ? candidate.proof.filter((line) => /no identity key/.test(line)).map((line, index) => ({ id: `pipeline-certified-caveat-${index + 1}`, label: 'Certified saved query identity', passed: false, severity: 'warning' as const, message: `${line.replace(/^the block/, 'The block')}. Recertify it with the entity key to keep same-named members apart.` })) : []),
      // A certified answer always names who owns its block; a block with no
      // recorded owner is listed here and the answer says "Owner: not set".
      ...(certified && candidate.sourceRef && !candidate.sourceOwner ? [{ id: 'pipeline-certified-owner', label: 'Certified saved query owner', passed: false, severity: 'warning' as const, message: `${candidate.sourceRef} has no owner recorded. Set owner in the block declaration.` }] : []),
      // An answer that could not carry a requested output says so, and the
      // check does not pass: a ranking whose only identity is a numeric key
      // has not answered "which teams".
      ...(receipt.unmet ?? []).map((unmet, index) => ({ id: `pipeline-unmet-${index + 1}`, label: unmet.obligation === 'display_label' ? 'Requested identity' : 'Requested coverage', passed: false, severity: 'warning' as const, message: `${unmet.message.charAt(0).toUpperCase()}${unmet.message.slice(1)}.` })),
      // A certified block refused for identity is shown as source evidence
      // beside the keyed governed answer that replaced it.
      ...receipt.refusals.filter((refusal) => refusal.tier === 'certified' && /no identity key/.test(refusal.message)).map((refusal, index) => ({ id: `pipeline-certified-identity-${index + 1}`, label: 'Certified source, not applicable', passed: false, severity: 'warning' as const, message: `${refusal.message.replace(/^block:/, 'Block ')}. The answer is composed by entity key; recertify the block with the key column to serve it as certified.` })),
    ],
    nextActions: [
      ...((receipt.unmet ?? []).some((unmet) => unmet.obligation === 'display_label') ? [
        { id: 'declare-relationship', label: 'Declare the relationship that carries the label', route: 'modeling_draft' as const },
        // The label lives on another entity of the same thing: a concept draft can name that (A-005), for review, never certified by asking.
        { id: 'draft-concept', label: 'Draft a business concept for this identity', route: 'modeling_draft' as const },
      ] : []),
      ...(receipt.refusals.some((refusal) => refusal.tier === 'certified' && /no identity key/.test(refusal.message)) || (candidate.tier === 'certified' && candidate.proof.some((line) => /no identity key/.test(line))) ? [{ id: 'recertify-with-key', label: 'Recertify this saved query with the entity key', route: 'dql_block_draft' as const, artifactKind: 'dql_block_draft' as const }] : []),
      ...(receipt.context?.suggestedDomain ? [{ id: 'scope-to-domain', label: `Scope Ask to ${receipt.context.suggestedDomain}`, route: 'generated_answer' as const }] : []),
      ...(undeclaredJoin ? [{ id: 'create-relationship', label: `Save the ${undeclaredJoin.relations!.map(tableName).join(' → ')} join as a relationship`, route: 'modeling_draft' as const }] : []),
      { id: 'create-block', label: 'Save as saved query', route: 'dql_block_draft', artifactKind: 'dql_block_draft' }, { id: 'research-gap', label: 'Research deeper', route: 'research' },
    ],
    telemetry,
  });
}
