import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Blocks, Bot, ChevronDown, Code2, FileInput, Plus, Search } from 'lucide-react';
import { api } from '../../api/client';
import { useNotebook } from '../../store/NotebookStore';
import type { Theme } from '../../themes/notebook-theme';
import { isHeldBlock, isRetiredBlock, type BlockEntry } from '../blocks/block-types';
import { askedQuestionKey, mostAskedQuestions, type ListedRun } from './most-asked';
import { useSnowflakeApp } from '../../snowflake-app/snowflake-app-mode';
import {
  VERIFIED_QUERY_SOURCE_KIND,
  VERIFIED_QUERY_STATUS_WORDS,
  fetchVerifiedQueries,
  fromSnowflakeRows,
  verifiedQueryStatusCounts,
  verifiedQueryViewName,
  type VerifiedQueryCheck,
  type VerifiedQueryStatus,
} from '../../snowflake-app/verified-queries';
import { SentFromZlensList } from '../../snowflake-app/SyncStatus';
import { UseInYourAgents, UseInYourAgentsEntry } from '../../snowflake-app/UseInYourAgents';
import type { VerifiedQuerySync } from '../../snowflake-app/sync-status';
import { checkKeepRightNow, fetchKeepRight, keepRightHeld, type KeepRightAnswer, type KeepRightState } from '../../snowflake-app/keep-right';
import { KeepRightBar, KeepRightCard } from '../../snowflake-app/KeepRight';

/**
 * SAVED QUERIES, opened on the list (the trust flow approved 2026-11-27). Two states only: a draft waits for a
 * person's review; a certified saved query answers Ask and dashboards with no AI. The list replaces the "Create
 * saved queries" cards: Drafts and Certified tabs, the Drafts tab filtered by Queries or Metrics and sorted most
 * asked first (counted from Ask's chat runs), Import, and New with Ask AI and Build manually under it. Each row says
 * where it came from: an Ask answer saved with Save, an imported SQL, Tableau or Power BI file, or one written here.
 * A deprecated saved query is under a third tab, Deprecated, shown only when there is one (run 27, gap 2: it was in
 * no tab, so the list said "Drafts (0) · Certified (2)" while the sidebar said 3 saved queries).
 */

export type SavedQueriesTab = 'drafts' | 'certified' | 'deprecated';
export type SavedQueriesKind = 'all' | 'queries' | 'metrics';

export interface MetricDraftEntry {
  name: string;
  label: string;
  path: string;
  domain?: string;
  inWords?: string;
  importId?: string;
}

export interface SavedQueryRow {
  key: string;
  kind: 'query' | 'metric';
  name: string;
  /** Where it came from, in a line: "From Ask · asked 4 times · saved by TEST_ADMIN". */
  source: string;
  askedTimes: number;
  /** "Draft", "Changed since certified", "Certified", "Deprecated", or (the app for Snowflake) "Held". */
  state: string;
  path: string;
  importId?: string;
  lastModified?: string;
  /** The app for Snowflake: "Certified v3, approved by DATA_LEAD", on a certified (or held) saved query. */
  certifiedLine?: string;
  /** A deprecated saved query: the one that replaced it, when it names one. */
  replacedBy?: string;
}

const DRAFT_STATES = new Set(['draft', 'review', 'proposed', 'pending_recertification']);

/** The app for Snowflake: a certified answer the keep-right check holds (see isHeldBlock). */
const heldNow = (block: BlockEntry) => isHeldBlock(block);

/** The tab a saved query is listed under, or none (a status no tab shows). */
export function savedQueryTabOf(block: BlockEntry): SavedQueriesTab | null {
  if (isRetiredBlock(block)) return 'deprecated';
  if (block.status === 'certified' || heldNow(block)) return 'certified';
  return DRAFT_STATES.has(block.status) ? 'drafts' : null;
}

const IMPORT_KIND_WORDS: Record<string, string> = {
  'tableau-workbook': 'Tableau',
  'powerbi-project': 'Power BI',
};

function askedWords(times: number): string | null {
  if (times <= 0) return null;
  return times === 1 ? 'asked once' : `asked ${times} times`;
}

/** The file an import read it from, as a person names it: `reports/Warriors.twbx#Season` → `Warriors.twbx`. */
function importedFileName(path: string | undefined): string | null {
  if (!path) return null;
  const file = path.split('#')[0]!.split('/').filter(Boolean).pop();
  return file || null;
}

/** One line on where a saved query came from. */
export function savedQuerySourceLine(block: Pick<BlockEntry, 'owner' | 'sourceQuestion' | 'importedFrom' | 'automaticDraft'>, askedTimes: number): string {
  const parts: string[] = [];
  if (block.importedFrom?.kind === VERIFIED_QUERY_SOURCE_KIND) {
    // A Snowflake verified query, drafted by the ZLens app for Snowflake: the semantic view it came from.
    parts.push('From Snowflake');
    const view = verifiedQueryViewName(block.importedFrom.path);
    if (view) parts.push(view);
  } else if (block.importedFrom) {
    parts.push(`From ${IMPORT_KIND_WORDS[block.importedFrom.kind] ?? 'SQL'}`);
    const file = importedFileName(block.importedFrom.path);
    if (file) parts.push(file);
  } else if (block.sourceQuestion || block.automaticDraft) {
    parts.push('From Ask');
    const asked = askedWords(askedTimes);
    if (asked) parts.push(asked);
    if (block.owner && !block.automaticDraft) parts.push(`saved by ${block.owner}`);
  } else {
    parts.push('Written here');
    if (block.owner) parts.push(block.owner);
  }
  return parts.join(' · ');
}

/** Which certified version a saved query is, and who approved it: "Certified v3, approved by DATA_LEAD". */
export function certifiedVersionLine(certification: BlockEntry['certification']): string | undefined {
  const version = certification?.version && certification.version > 0 ? Math.floor(certification.version) : undefined;
  const approver = certification?.approver?.trim();
  if (version && approver) return `Certified v${version}, approved by ${approver}`;
  if (version) return `Certified v${version}`;
  return approver ? `Approved by ${approver}` : undefined;
}

/**
 * The rows a tab shows: drafts (saved queries waiting for review, and metric drafts), certified saved queries, or
 * deprecated ones (retired: deprecated or replaced), most asked first, then the most recently changed.
 */
export function savedQueryRows(input: {
  blocks: ReadonlyArray<BlockEntry>;
  metricDrafts: ReadonlyArray<MetricDraftEntry>;
  runs: ReadonlyArray<ListedRun>;
  tab: SavedQueriesTab;
  kind: SavedQueriesKind;
  search?: string;
}): SavedQueryRow[] {
  const asked = new Map(mostAskedQuestions(input.runs).map((entry) => [entry.key, entry.askedTimes]));
  const askedOf = (block: BlockEntry) => Math.max(
    block.sourceQuestion ? asked.get(askedQuestionKey(block.sourceQuestion)) ?? 0 : 0,
    block.askedTimes ?? 0,
  );
  const queries: SavedQueryRow[] = (input.kind === 'metrics' && input.tab === 'drafts' ? [] : input.blocks)
    .filter((block) => savedQueryTabOf(block) === input.tab)
    .map((block) => {
      const times = askedOf(block);
      const retired = input.tab === 'deprecated';
      const certifiedLine = !retired && (block.status === 'certified' || heldNow(block)) ? certifiedVersionLine(block.certification) : undefined;
      const replacedBy = retired ? block.replacement?.name ?? block.replacedBy : undefined;
      return {
        key: `query:${block.path}`,
        kind: 'query' as const,
        name: block.name,
        source: savedQuerySourceLine(block, times),
        askedTimes: times,
        state: retired ? 'Deprecated' : heldNow(block) ? 'Held' : block.status === 'certified' ? 'Certified' : block.status === 'pending_recertification' ? 'Changed since certified' : 'Draft',
        path: block.path,
        lastModified: block.lastModified,
        ...(certifiedLine ? { certifiedLine } : {}),
        ...(replacedBy ? { replacedBy } : {}),
      };
    });
  const metrics: SavedQueryRow[] = input.tab === 'drafts' && input.kind !== 'queries'
    ? input.metricDrafts.map((draft) => ({
      key: `metric:${draft.path}`,
      kind: 'metric' as const,
      name: draft.label || draft.name,
      source: draft.importId ? 'From an import' : 'Metric draft',
      askedTimes: 0,
      state: 'Draft',
      path: draft.path,
      ...(draft.importId ? { importId: draft.importId } : {}),
    }))
    : [];
  const words = input.search?.trim().toLowerCase();
  return [...queries, ...metrics]
    .filter((row) => !words || `${row.name} ${row.source}`.toLowerCase().includes(words))
    .sort((left, right) => right.askedTimes - left.askedTimes
      || String(right.lastModified ?? '').localeCompare(String(left.lastModified ?? ''))
      || left.name.localeCompare(right.name));
}

/** Under the Deprecated tab. */
export const DEPRECATED_TAB_NOTE = 'Deprecated saved queries are not certified answers any more.';

/** The end of a deprecated row's line: " · deprecated", and what replaced it when it names one. */
export function deprecatedRowWords(replacedBy: string | undefined): string {
  return replacedBy ? ` · deprecated, replaced by ${replacedBy}` : ' · deprecated';
}

/** The Deprecated tab shows only when something is deprecated, or while it is the open tab. */
export function showDeprecatedTab(deprecated: number, tab: SavedQueriesTab): boolean {
  return deprecated > 0 || tab === 'deprecated';
}

/**
 * The tab the list opens on: Certified when drafts are fewer than certified queries, else Drafts. V18 p8: it opened
 * on Drafts (1) while 3 queries were certified, so the certified ones looked gone.
 */
export function openingSavedQueriesTab(counts: { drafts: number; certified: number }): SavedQueriesTab {
  return counts.certified > counts.drafts ? 'certified' : 'drafts';
}

export function SavedQueriesHome({
  onImport,
  onAskAi,
  onBuildManually,
  onBlankSql,
  onReviewMetricDraft,
  onEditSavedQuery,
  onCertifySavedQuery,
  onGiveExampleQuestion,
  readOnlyReason,
  openNewMenu,
  onNewMenuShown,
  t,
}: {
  onImport?: () => void;
  onAskAi: () => void;
  onBuildManually?: () => void;
  onBlankSql?: () => void;
  /** Opens the import a metric draft came from: it is reviewed and approved there. */
  onReviewMetricDraft: (importId: string) => void;
  /** The app for Snowflake, on a held answer: Edit opens it in the builder. Absent when saved queries are read-only. */
  onEditSavedQuery?: (path: string) => void;
  /** The app for Snowflake, on a held answer: Certify again opens it and starts the usual certification. */
  onCertifySavedQuery?: (path: string) => void;
  /** The app for Snowflake, from Use in your agents: opens a saved query at its Example question field. */
  onGiveExampleQuestion?: (path: string) => void;
  readOnlyReason?: string;
  /** Show New saved query's choices at once (the toolbar's New saved query, pressed on a saved query's page). */
  openNewMenu?: boolean;
  onNewMenuShown?: () => void;
  t: Theme;
}) {
  const { dispatch } = useNotebook();
  const [blocks, setBlocks] = useState<BlockEntry[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [metricDrafts, setMetricDrafts] = useState<MetricDraftEntry[]>([]);
  const [runs, setRuns] = useState<ListedRun[]>([]);
  const [tab, setTab] = useState<SavedQueriesTab>('drafts');
  const [kind, setKind] = useState<SavedQueriesKind>('all');
  const [search, setSearch] = useState('');
  const [newOpen, setNewOpen] = useState(false);
  const [version, setVersion] = useState(0);
  const newMenuRef = useRef<HTMLDivElement>(null);
  // The ZLens app for Snowflake only: drafts from the views' verified queries, filtered by their check-up.
  const snowflakeApp = useSnowflakeApp();
  const [verified, setVerified] = useState<VerifiedQueryCheck[]>([]);
  const [fromSnowflake, setFromSnowflake] = useState(false);
  const [verifiedStatus, setVerifiedStatus] = useState<VerifiedQueryStatus | null>(null);
  // The answers ZLens sent to the views (their ZLENS_ entries): listed under From Snowflake with their sync status.
  const [zlensSync, setZlensSync] = useState<VerifiedQuerySync[]>([]);
  // The app only: "Use in your agents", opened from the Certified tab.
  const [agentsOpen, setAgentsOpen] = useState(false);
  // The app only: the keep-right check's outcomes and its last run, on the Certified tab.
  const [keepRight, setKeepRight] = useState<KeepRightState | null>(null);
  const [keepRightRead, setKeepRightRead] = useState(0);
  const [checkingNow, setCheckingNow] = useState(false);
  const [libraryRead, setLibraryRead] = useState(0);

  useEffect(() => {
    // Saving or certifying anywhere changes the list.
    const changed = () => setVersion((current) => current + 1);
    window.addEventListener('dql:block-library-invalidated', changed);
    return () => window.removeEventListener('dql:block-library-invalidated', changed);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      api.getBlockLibrary(),
      api.listMetricDrafts().catch(() => []),
      api.listAgentRuns({ limit: 200 }).catch(() => null),
    ]).then(([library, drafts, history]) => {
      if (cancelled) return;
      setBlocks(library.blocks as BlockEntry[]);
      setLoadError(library.error ?? null);
      setMetricDrafts(drafts);
      setRuns((history?.runs ?? []) as unknown as ListedRun[]);
    });
    return () => { cancelled = true; };
  }, [version, libraryRead]);

  useEffect(() => {
    if (!snowflakeApp) {
      setKeepRight(null);
      return undefined;
    }
    let cancelled = false;
    void fetchKeepRight().then((found) => { if (!cancelled) setKeepRight(found); });
    return () => { cancelled = true; };
  }, [snowflakeApp, version, keepRightRead]);

  // While a check runs, read again every few seconds; when it is done, the list too (a hold may have come or gone).
  const keepRightRunning = Boolean(keepRight?.running);
  const wasRunning = useRef(false);
  useEffect(() => {
    if (wasRunning.current && !keepRightRunning) setLibraryRead((current) => current + 1);
    wasRunning.current = keepRightRunning;
    if (!snowflakeApp || !keepRightRunning) return undefined;
    const timer = setTimeout(() => setKeepRightRead((current) => current + 1), 4_000);
    return () => clearTimeout(timer);
  }, [snowflakeApp, keepRightRunning, keepRight]);

  // The holds the page read and the ones the list shows differ: the list is older, so read it again once.
  const heldNames = useMemo(() => (keepRight ? keepRightHeld(keepRight.answers).map((answer) => answer.name).sort().join('\n') : null), [keepRight]);
  const listedHeld = useMemo(() => (blocks ? blocks.filter(heldNow).map((block) => block.name).sort().join('\n') : null), [blocks]);
  const relisted = useRef<string | null>(null);
  useEffect(() => {
    if (heldNames === null || listedHeld === null || heldNames === listedHeld || relisted.current === heldNames) return;
    relisted.current = heldNames;
    setLibraryRead((current) => current + 1);
  }, [heldNames, listedHeld]);

  const keepRightByName = useMemo(() => new Map((keepRight?.answers ?? []).map((answer) => [answer.name, answer] as const)), [keepRight]);
  const checkNow = () => {
    setCheckingNow(true);
    void checkKeepRightNow()
      .catch(() => undefined)
      .finally(() => {
        setCheckingNow(false);
        setKeepRightRead((current) => current + 1);
      });
  };
  const withdraw = async (path: string) => {
    const result = await api.updateBlockStatus(path, 'draft');
    if (!result.ok) throw new Error(result.error ?? 'the status did not change');
    window.dispatchEvent(new CustomEvent('dql:block-library-invalidated'));
  };

  useEffect(() => {
    if (!snowflakeApp) {
      setVerified([]);
      setZlensSync([]);
      return undefined;
    }
    let cancelled = false;
    void fetchVerifiedQueries().then(({ queries, sync }) => {
      if (cancelled) return;
      setVerified(queries);
      setZlensSync(sync);
    });
    return () => { cancelled = true; };
  }, [snowflakeApp, version]);

  useEffect(() => {
    if (!openNewMenu) return;
    setNewOpen(true);
    onNewMenuShown?.();
  }, [openNewMenu, onNewMenuShown]);

  useEffect(() => {
    if (!newOpen) return undefined;
    const close = (event: MouseEvent) => {
      if (!newMenuRef.current?.contains(event.target as Node)) setNewOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setNewOpen(false);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', escape);
    };
  }, [newOpen]);

  const listedRows = useMemo(
    () => (blocks ? savedQueryRows({ blocks, metricDrafts, runs, tab, kind, search }) : []),
    [blocks, metricDrafts, runs, tab, kind, search],
  );
  // From Snowflake (the app only): the drafts of their verified queries, each with its check-up in its line.
  const snowflakeDrafts = useMemo(
    () => (snowflakeApp && blocks ? fromSnowflakeRows(savedQueryRows({ blocks, metricDrafts: [], runs, tab: 'drafts', kind: 'queries' }), blocks, verified, null) : []),
    [snowflakeApp, blocks, runs, verified],
  );
  const showFromSnowflake = snowflakeApp && fromSnowflake && tab === 'drafts';
  const rows = useMemo(() => {
    if (!showFromSnowflake || !blocks) return listedRows;
    const statusesOf = new Map(verified.map((entry) => [entry.objectId, entry.statuses]));
    const objectIdOf = new Map(blocks.map((block) => [block.path, block.importedFrom?.path ?? '']));
    return fromSnowflakeRows(savedQueryRows({ blocks, metricDrafts: [], runs, tab: 'drafts', kind: 'queries', search }), blocks, verified, verifiedStatus)
      .map((row) => {
        const statuses = statusesOf.get(objectIdOf.get(row.path) ?? '') ?? [];
        return statuses.length ? { ...row, source: `${row.source} · ${statuses.map((status) => VERIFIED_QUERY_STATUS_WORDS[status]).join(', ')}` } : row;
      });
  }, [showFromSnowflake, listedRows, blocks, runs, search, verified, verifiedStatus]);
  const snowflakeStatusChips = useMemo(() => {
    const drafted = new Set(snowflakeDrafts.map((row) => blocks?.find((block) => block.path === row.path)?.importedFrom?.path ?? ''));
    return verifiedQueryStatusCounts(verified.filter((entry) => drafted.has(entry.objectId)));
  }, [snowflakeDrafts, blocks, verified]);
  const counts = useMemo(() => ({
    drafts: blocks ? savedQueryRows({ blocks, metricDrafts, runs, tab: 'drafts', kind: 'all' }).length : 0,
    certified: blocks ? savedQueryRows({ blocks, metricDrafts, runs, tab: 'certified', kind: 'all' }).length : 0,
    deprecated: blocks ? savedQueryRows({ blocks, metricDrafts, runs, tab: 'deprecated', kind: 'all' }).length : 0,
  }), [blocks, metricDrafts, runs]);
  // Open on the tab that has something in it, once, unless the person already picked one.
  const tabSettled = useRef(false);
  useEffect(() => {
    if (!blocks || tabSettled.current) return;
    tabSettled.current = true;
    setTab(openingSavedQueriesTab(counts));
  }, [blocks, counts]);
  const pickTab = (next: SavedQueriesTab) => {
    tabSettled.current = true;
    setTab(next);
  };

  const openRow = useCallback((row: SavedQueryRow) => {
    if (row.kind === 'metric') {
      if (row.importId) onReviewMetricDraft(row.importId);
      return;
    }
    const file = { name: row.path.split('/').pop() ?? row.path, path: row.path, type: 'block' as const, folder: 'blocks' };
    void api.openBlockStudio(row.path).then((payload) => dispatch({ type: 'OPEN_BLOCK_STUDIO', file, payload })).catch(() => undefined);
  }, [dispatch, onReviewMetricDraft]);

  const buttonStyle = (primary: boolean): React.CSSProperties => ({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    border: `1px solid ${primary ? t.accent : t.btnBorder}`,
    background: primary ? t.accent : t.btnBg,
    color: primary ? '#ffffff' : t.textPrimary,
    borderRadius: 6,
    padding: '6px 11px',
    fontSize: 12,
    fontWeight: 700,
    fontFamily: t.font,
    cursor: 'pointer',
    whiteSpace: 'nowrap',
  });
  const tabStyle = (active: boolean): React.CSSProperties => ({
    background: 'transparent',
    border: 'none',
    borderBottom: `2px solid ${active ? t.accent : 'transparent'}`,
    color: active ? t.textPrimary : t.textMuted,
    fontWeight: active ? 700 : 500,
    fontSize: 13,
    fontFamily: t.font,
    padding: '8px 2px',
    marginRight: 16,
    cursor: 'pointer',
  });
  const chipStyle = (selected: boolean): React.CSSProperties => ({
    border: `1px solid ${selected ? t.accent : t.headerBorder}`,
    background: selected ? `${t.accent}14` : 'transparent',
    color: selected ? t.accent : t.textSecondary,
    borderRadius: 999,
    padding: '3px 10px',
    fontSize: 11.5,
    fontWeight: 600,
    fontFamily: t.font,
    cursor: 'pointer',
  });
  const newOptions = [
    { label: 'Ask AI', detail: 'Describe it; ZLens drafts it from your project.', Icon: Bot, action: onAskAi },
    onBuildManually && { label: 'Build manually', detail: 'Pick metrics, dimensions, time grain and filters.', Icon: Blocks, action: onBuildManually },
    onBlankSql && { label: 'Blank SQL query', detail: 'Start from an empty query.', Icon: Code2, action: onBlankSql },
  ].filter((option): option is NonNullable<typeof option> => Boolean(option));

  if (snowflakeApp && agentsOpen) return <UseInYourAgents onBack={() => setAgentsOpen(false)} {...(onGiveExampleQuestion ? { onGiveQuestion: onGiveExampleQuestion } : {})} t={t} />;

  return (
    <div data-testid="saved-queries-home" style={{ height: '100%', overflow: 'auto', padding: 22, display: 'grid', gap: 12, alignContent: 'start', background: t.appBg, fontFamily: t.font }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap' }}>
        <div>
          <div style={{ fontSize: 20, fontWeight: 800, color: t.textPrimary }}>Saved queries</div>
          <div style={{ fontSize: 12, color: t.textMuted, lineHeight: 1.45, marginTop: 5, maxWidth: 560 }}>
            Certified saved queries answer Ask and dashboards with no AI. Drafts wait for you to review and certify them.
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          {onImport ? (
            <button type="button" onClick={onImport} style={buttonStyle(false)}>
              <FileInput size={13} aria-hidden="true" /> Import
            </button>
          ) : null}
          <div ref={newMenuRef} style={{ position: 'relative' }}>
            <button type="button" aria-haspopup="menu" aria-expanded={newOpen} onClick={() => setNewOpen((open) => !open)} style={buttonStyle(true)}>
              <Plus size={13} aria-hidden="true" /> New saved query <ChevronDown size={12} aria-hidden="true" />
            </button>
            {newOpen ? (
              <div role="menu" style={{ position: 'absolute', right: 0, top: 'calc(100% + 6px)', zIndex: 20, width: 280, background: t.cellBg, border: `1px solid ${t.headerBorder}`, borderRadius: 8, boxShadow: '0 10px 30px rgba(0,0,0,0.18)', padding: 6, display: 'grid', gap: 2 }}>
                {newOptions.map(({ label, detail, Icon, action }) => (
                  <button
                    key={label}
                    type="button"
                    role="menuitem"
                    onClick={() => { setNewOpen(false); action(); }}
                    style={{ display: 'grid', gridTemplateColumns: '22px minmax(0, 1fr)', gap: 8, alignItems: 'start', textAlign: 'left', background: 'transparent', border: 'none', borderRadius: 6, padding: '8px 8px', cursor: 'pointer', color: t.textPrimary, fontFamily: t.font }}
                  >
                    <Icon size={15} color={t.accent} aria-hidden="true" />
                    <span style={{ display: 'grid', gap: 2 }}>
                      <span style={{ fontSize: 12.5, fontWeight: 700 }}>{label}</span>
                      <span style={{ fontSize: 11, color: t.textMuted, lineHeight: 1.35 }}>{detail}</span>
                    </span>
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        </div>
      </div>
      {readOnlyReason && !onBuildManually ? <div style={{ fontSize: 12, color: t.textMuted }}>{readOnlyReason}</div> : null}

      <div role="tablist" aria-label="Saved queries" style={{ display: 'flex', alignItems: 'center', borderBottom: `1px solid ${t.headerBorder}` }}>
        <button type="button" role="tab" aria-selected={tab === 'drafts'} onClick={() => pickTab('drafts')} style={tabStyle(tab === 'drafts')}>
          Drafts{blocks ? ` (${counts.drafts})` : ''}
        </button>
        <button type="button" role="tab" aria-selected={tab === 'certified'} onClick={() => pickTab('certified')} style={tabStyle(tab === 'certified')}>
          Certified{blocks ? ` (${counts.certified})` : ''}
        </button>
        {showDeprecatedTab(counts.deprecated, tab) ? (
          <button type="button" role="tab" aria-selected={tab === 'deprecated'} onClick={() => pickTab('deprecated')} style={tabStyle(tab === 'deprecated')}>
            Deprecated ({counts.deprecated})
          </button>
        ) : null}
        <div style={{ flex: 1 }} />
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, border: `1px solid ${t.inputBorder}`, background: t.inputBg, borderRadius: 6, padding: '4px 8px', marginBottom: 6 }}>
          <Search size={12} color={t.textMuted} aria-hidden="true" />
          <input
            aria-label="Search saved queries"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search"
            style={{ border: 'none', outline: 'none', background: 'transparent', color: t.textPrimary, fontSize: 12, fontFamily: t.font, width: 160 }}
          />
        </label>
      </div>

      {snowflakeApp && tab === 'certified' ? <UseInYourAgentsEntry onOpen={() => setAgentsOpen(true)} t={t} /> : null}
      {snowflakeApp && tab === 'certified' && keepRight ? <KeepRightBar state={keepRight} checking={checkingNow} onCheckNow={checkNow} t={t} /> : null}

      {tab === 'drafts' ? (
        <div role="group" aria-label="Show" style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
          {(['all', 'queries', 'metrics'] as const).map((value) => (
            <button key={value} type="button" aria-pressed={kind === value && !showFromSnowflake} onClick={() => { setKind(value); setFromSnowflake(false); }} style={chipStyle(kind === value && !showFromSnowflake)}>
              {value === 'all' ? 'All' : value === 'queries' ? 'Queries' : 'Metrics'}
            </button>
          ))}
          {snowflakeApp && (snowflakeDrafts.length > 0 || zlensSync.length > 0 || showFromSnowflake) ? (
            <button type="button" aria-pressed={showFromSnowflake} onClick={() => { setFromSnowflake(true); setVerifiedStatus(null); }} style={chipStyle(showFromSnowflake)}>
              From Snowflake ({snowflakeDrafts.length})
            </button>
          ) : null}
          <span style={{ fontSize: 11.5, color: t.textMuted, marginLeft: 4 }}>Most asked first</span>
        </div>
      ) : null}
      {showFromSnowflake && snowflakeStatusChips.length ? (
        <div role="group" aria-label="Check-up" style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
          <span style={{ fontSize: 11.5, color: t.textMuted, marginRight: 2 }}>Check-up:</span>
          <button type="button" aria-pressed={verifiedStatus === null} onClick={() => setVerifiedStatus(null)} style={chipStyle(verifiedStatus === null)}>Any</button>
          {snowflakeStatusChips.map(({ status, count }) => (
            <button key={status} type="button" aria-pressed={verifiedStatus === status} onClick={() => setVerifiedStatus(verifiedStatus === status ? null : status)} style={chipStyle(verifiedStatus === status)}>
              {VERIFIED_QUERY_STATUS_WORDS[status]} ({count})
            </button>
          ))}
        </div>
      ) : null}

      {loadError ? (
        <div role="alert" style={{ fontSize: 12, color: t.error }}>{loadError}</div>
      ) : !blocks ? (
        <div style={{ fontSize: 12, color: t.textMuted }}>Loading saved queries…</div>
      ) : rows.length === 0 ? (
        <div style={{ border: `1px dashed ${t.headerBorder}`, borderRadius: 8, padding: 16, fontSize: 12.5, color: t.textMuted, lineHeight: 1.5 }}>
          {search.trim()
            ? 'Nothing matches that search.'
            : showFromSnowflake
              ? snowflakeDrafts.length ? 'No draft from Snowflake has that check-up result.' : 'No drafts from Snowflake.'
              : tab === 'certified'
              ? 'Nothing is certified yet. Open a draft, review what it returns and how it is worked out, then certify it.'
              : tab === 'deprecated'
                ? 'No deprecated saved queries.'
                : 'No drafts. Save an answer from Ask, import the SQL behind your reports, or start a new saved query.'}
        </div>
      ) : (
        <div role="list" style={{ border: `1px solid ${t.headerBorder}`, borderRadius: 8, background: t.cellBg, overflow: 'hidden' }}>
          {rows.map((row, index) => {
            // The app only: what the keep-right check found on a certified answer (held, or a note), under its row.
            const found: KeepRightAnswer | undefined = snowflakeApp && tab === 'certified' && row.kind === 'query' ? keepRightByName.get(row.name) : undefined;
            const shown = found && (found.outcome === 'held' || found.outcome === 'note') ? found : undefined;
            return (
              <React.Fragment key={row.key}>
                <SavedQueryListRow row={row} first={index === 0} actionLabel={tab === 'drafts' ? 'Review' : 'Open'} onOpen={openRow} buttonStyle={buttonStyle(false)} t={t} />
                {shown ? (
                  <KeepRightCard
                    answer={shown.outcome === 'held' && !shown.path ? { ...shown, path: row.path } : shown}
                    {...(onEditSavedQuery ? { onEdit: () => onEditSavedQuery(row.path) } : {})}
                    {...(onCertifySavedQuery ? { onCertifyAgain: () => onCertifySavedQuery(row.path) } : {})}
                    {...(onEditSavedQuery ? { onWithdraw: () => withdraw(row.path) } : {})}
                    t={t}
                  />
                ) : null}
              </React.Fragment>
            );
          })}
        </div>
      )}

      {showFromSnowflake ? (
        <SentFromZlensList
          rows={zlensSync}
          onOpen={(path) => openRow({ key: `query:${path}`, kind: 'query', name: path, source: '', askedTimes: 0, state: 'Certified', path })}
          t={t}
        />
      ) : null}

      {tab === 'drafts' ? (
        <div style={{ fontSize: 11.5, color: t.textMuted }}>Drafts aren&apos;t used to answer questions until you certify them.</div>
      ) : null}
      {tab === 'deprecated' ? (
        <div style={{ fontSize: 11.5, color: t.textMuted }}>{DEPRECATED_TAB_NOTE}</div>
      ) : null}
    </div>
  );
}

/**
 * One row of the list. Its title opens the saved query, as its Review or Open button does: only the button did,
 * so a click on the name did nothing (run 2, item 11).
 */
export function SavedQueryListRow({ row, first, actionLabel, onOpen, buttonStyle, t }: {
  row: SavedQueryRow;
  first: boolean;
  actionLabel: string;
  onOpen: (row: SavedQueryRow) => void;
  buttonStyle: React.CSSProperties;
  t: Theme;
}) {
  const closed = row.kind === 'metric' && !row.importId;
  return (
    <div
      role="listitem"
      data-testid="saved-query-row"
      style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto auto', gap: 12, alignItems: 'center', padding: '10px 14px', borderTop: first ? 'none' : `1px solid ${t.headerBorder}` }}
    >
      <div style={{ display: 'grid', gap: 3, minWidth: 0 }}>
        <button
          type="button"
          onClick={() => onOpen(row)}
          disabled={closed}
          title={row.name}
          data-testid="saved-query-row-title"
          className="dql-hover"
          style={{ justifySelf: 'start', maxWidth: '100%', background: 'transparent', border: 'none', padding: 0, margin: 0, textAlign: 'left', fontSize: 13, fontWeight: 700, fontFamily: t.font, color: t.textPrimary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', cursor: closed ? 'default' : 'pointer' }}
        >
          {row.name}
        </button>
        <span style={{ fontSize: 11.5, color: t.textMuted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {row.source}{row.certifiedLine ? ` · ${row.certifiedLine}` : ''}{row.state === 'Changed since certified' ? ' · changed since certified' : row.state === 'Held' ? ' · held, not certified now' : row.state === 'Deprecated' ? deprecatedRowWords(row.replacedBy) : ''}
        </span>
      </div>
      <span style={{ fontSize: 10.5, fontWeight: 700, letterSpacing: '0.04em', textTransform: 'uppercase', color: t.textSecondary, border: `1px solid ${t.headerBorder}`, borderRadius: 999, padding: '2px 8px' }}>
        {row.kind === 'metric' ? 'Metric' : 'Query'}
      </span>
      <button type="button" onClick={() => onOpen(row)} disabled={closed} style={buttonStyle}>
        {actionLabel}
      </button>
    </div>
  );
}
