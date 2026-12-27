import { lazy, memo, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import {
  Activity, AlertTriangle, Archive, ArrowLeft, ArrowRight, BarChart3, Blocks, Bot, Check, ChevronDown, Code2, Copy, Database, FileText, Filter,
  Gauge, Heading, Info, LayoutDashboard, LayoutGrid, LineChart, Monitor, MoreHorizontal, PanelRight,
  Play, Plus, Redo2, ScatterChart, Search, Settings2, ShieldCheck, Smartphone, Sparkles, Table2,
  Trash2, TrendingUp, Type, Undo2, Upload, X,
} from 'lucide-react';
import {
  api, DqlApiError,
  type AppBlockRecommendation,
  type AppAutopilotChangeProposal,
  type AppStudioAiProposal,
  type AppStudioBuildDraft,
  type AppStudioDraftOperation,
  type StoryDraftResponseV1,
  type CanvasDraftResponseV1,
  type ContextAuthoringProposalV1,
  type DatasetAuthoringChange,
  type DatasetTileSaveAsBlockResponse,
  type SemanticTileConversionPreviewResponse,
  type DashboardDatasetHierarchyDrill,
  type DashboardRunResponse,
} from '../../api/client';
import type {
  DatasetDescriptor,
  DatasetField,
} from '@zlens/core/datasets/descriptor';
import {
  datasetTileVisualizationCompatibility,
  tileQueryOutputAliases,
  tileQueryValidationRuns,
  validateTileQuery,
  type TileQuery,
} from '@zlens/core/apps/tile-query';
import type { AppSummary } from '../../store/types';
import type { CellChartConfig, QueryResult } from '../../store/types';
import type { ThemeMode } from '../../themes/notebook-theme';
import { themes } from '../../themes/notebook-theme';
import { renderInlineMarkdown } from '../cells/MarkdownCellEditor';
import { studioTextTileLines } from './builder/text-tile-lines';
import { AiSidePanel } from '../agent/AiSidePanel';
import { AppHistoryDialog, AppHistoryMenuItem } from '../history/AppHistory';
import { appHistoryPath, openHistory } from '../history/history-navigation';
import { DatasetSourceAuthoringDialog, DatasetSourceRebindReviewDialog } from './builder/DatasetProposalDialog';
import { DataPanel, type DataPanelTarget } from './builder/DataPanel';
import { DraftTileCard, DraftTileInspector, draftVisualization, withDraftSortDefault, type DraftTileState } from './builder/DraftTile';
import { encodedChartConfig, encodedTileResult } from './dashboard-chart-config';
import { DRAFT_FROM_ASK, fileDisplayName, localAnalysisNames, plainSourceText, sourceDisplayName } from './source-names';
import { BarCapNote } from './builder/BarCapNote';
import { barCategoryCap, withBarCategoryLimit } from './builder/sort-top-n';
import { ProposedTileCard } from './builder/ProposedTile';
import { ChartStylePanel, compactVizStyle } from './builder/ChartStylePanel';
import { DriverView } from './DriverView';
import { StoryView } from './StoryView';
import { StoryEditor } from './builder/StoryEditor';
import { CanvasEditor } from './builder/CanvasEditor';
import { PageFormatPicker, pageFormatLabel } from './builder/PageFormatPicker';
import { ReaderPreviewParts } from './ReaderPreviewParts';
import { certifiedByLabel, plainCertificationChecks, type ReaderTrust } from './reader-trust';
import { pageShowsSummary, readerPageParts, SUMMARY_OPTION } from './reader-page-structure';
import { NO_UNPUBLISHED_CHANGES, TILE_ADDED_FOLLOW_UP_FAILED, UNPUBLISHED_CHANGES, deleteDraftWords, draftStatusWords, previewSettledWords, rowCountWords, sourceSwitchWords, studioErrorWords } from './app-studio-words';
import { isSnowflakeApp, useSnowflakeApp } from '../../snowflake-app/snowflake-app-mode';
import { generateGapLabel } from '../../snowflake-app/snowflake-app-words';
import { CanvasPageFrame, type CanvasFrameEditing } from './CanvasPageFrame';
import { checkCanvasHtml, insertCanvasNodes, parseCanvasHtml, serializeCanvasNodes, type CanvasNode } from '@zlens/core/apps/canvas-page';
import { buildStoryBindingCatalog, type StoryBindingTileInput } from '@zlens/core/apps/story-bindings';
import { DriverTileSettings } from './builder/DriverTileSettings';
import { ForecastTileSettings, UnusualMarkerSetting } from './builder/ForecastTileSettings';
import { ForecastView, UnusualMarkerNote } from './ForecastView';
import { canMarkUnusual, forecastDefinitionFor, forecastTileId } from './forecast-authoring';
import { withUnusualMarker } from './unusual-marker';
import { useAdvancedAnalytics } from '../agent/advanced-analytics-mode';
import { driverProbeFor, filtersForNewDriverTile } from './driver-probe';
import {
  CANVAS_COLUMNS,
  CANVAS_GAP_PX,
  canvasRowHeight,
  canvasShortcut,
  canvasShortcutApplies,
  cellsFromPixels,
  copyTileId,
  incrementalPreviewPlan,
  keepsSettledPreview,
  loadStudioHistory,
  saveStudioHistory,
  selectionAfterAdd,
  tileBodyHeight,
  type CanvasShortcut,
  type StudioAddOrigin,
} from './builder/canvas-interactions';
import { tableRowsPerPage } from '@zlens/core/apps/viz-style';
import { KPI_TILE_ROWS, firstFreeGridCell, flowGridLayout, moveGridItem, nudgeGridItem, placeGridCopy, resizeGridItem, settleGridLayout } from '@zlens/core/apps/grid-layout';
import { projectProposal, type ProposedPage } from './builder/proposal-preview';
import { EMPTY_TILE_QUERY, autoTileView, defaultTileTitle, descriptorTimeField, descriptorTimeGrain, isTimeField, tileVisualization, toggleFieldInQuery, vizTypeForEncoding } from './builder/field-query';
import { addFieldByClick, encodingFromQuery, encodingHas, queryFromEncoding, removeField } from '@zlens/core/apps/viz-encoding';
import type { ShelfChange } from './builder/ShelfEditor';
import type { DashboardVizEncoding } from '@zlens/core/apps/viz-encoding';
import { applyShowMe, showMeFactsFromDescriptor, showMeFirstChoice, showMeInputFromQuery } from '@zlens/core/apps/show-me';
import { pivotLayout, withPivotRollups, withoutRollups, type PivotTotals } from '@zlens/core/apps/pivot';
import { PivotTable } from './PivotTable';
import { KpiCard, usesKpiCard } from '../output/KpiCard';
import { AddDataBrowser } from './builder/AddDataBrowser';
import { DataStep } from './builder/DataStep';
import { QuickStartStep, QuickTilesPanel } from './builder/QuickChoices';
import {
  CONNECT_AI_TO_DESCRIBE_IN_WORDS,
  QUICK_START_TAB,
  quickChoiceData,
  quickChoiceTiles,
  quickStartAppName,
  quickTileLayout,
  type QuickChoice,
} from './builder/quick-choices';
import { SavedQueryFieldsDialog } from './builder/SavedQueryFieldsDialog';
import { CertifyReviewDialog } from './builder/CertifyReviewDialog';
import { CertifyJoinDialog } from './builder/CertifyJoinDialog';
import { certifyWords, type CertifyWords } from './builder/certify-words';
import { useHostUi } from '../../host/host-ui';
import { appStudioAiDataResume, isEmptyAiDraft } from './app-studio-handoff';
import { addTileStep } from './add-tile-step';
import {
  ADD_DATA_PLACES_TILES_NOTE,
  FIELD_TILES_OFF_MESSAGE,
  addDataWithTile,
  appDataItems,
  placeDataTableTile,
  reviewAgainAfterAddData,
  initialStudioStage,
  planAddDataSource,
  planRemoveDataSource,
  savedQueryNeedsFields,
  DOMAIN_EXPLANATION,
  sourceCatalogKindLabel,
  sourceKindLabel,
  trustLabel,
  unusedAppDataSources,
  unusedSourcesPublishNote,
  type StudioStage,
} from './builder/app-data';
import type { AuthoredDomainOption } from '../domains/authored-domain-options';

/** A pivot shows every group; a row limit would cut its totals off. */
function withoutRowLimit(query: TileQuery): TileQuery {
  const { limit: _limit, ...rest } = query;
  return rest;
}
import { useMarkInteractions } from './useMarkInteractions';
import { numberReceiptInfo } from './NumberReceipt';
import type { MarkPointer } from '../output/echarts/EChartsChart';
import { ShowMePanel, currentShowMeChart, tileShowMe } from './builder/ShowMe';
import { DateRangePresetSelect, filterTimezone } from './date-range-presets';
import { FiltersPanel, mergeStudioDateRanges, linkedComponentCount, studioFilterMappingOptions, type StudioFilterConfiguration } from './builder/GlobalFilterBar';
import { studioDateControlHint, studioFilterRunPlan, studioFilterValue } from './app-studio-filter-values';
import { DatasetInteractionInspector, DatasetTileQueryInspector } from './builder/InteractionLayer';
import { StudioErrorBanner, humanize, messageOf } from './builder/studio-ui';
import { usePersistedAgentThreadId } from '../agent/usePersistedAgentThreadId';
import { ContextProposalReviewDrawer } from '../modeling/ContextProposalReviewDrawer';
import { ChartOutput } from '../output/ChartOutput';
import { filterValueCapHint, useFilterValueSearch, type FilterValueList, type FilterValueSource } from './filter-value-search';
import { studioTileFilterNotices } from './app-studio-filter-notices';
import { TableOutput } from '../output/TableOutput';
import { APP_STUDIO_V2_STYLES } from './app-studio-v2-styles';
import {
  appStudioProposalRetry,
  appStudioRevisionRetry,
  nextAppStudioAiActivityIndex,
  type AppStudioAiActivityRetry,
  type AppStudioSourceActionStatus,
} from './app-studio-ai-activity';
import {
  appStudioProposalRequestSourceIds,
  appStudioProposalSourceAddMode,
  appStudioProposalRequiredSourceIds,
  appStudioPlannerProvenanceLabel,
  appStudioProposalAppName,
  appStudioAiComposeRequest,
  appStudioAiDataModel,
  appStudioNewDataSources,
  appStudioPickedDraftSources,
  appStudioUncoveredRequirements,
  appStudioUnresolvedClarifications,
  summarizeAppStudioAiPlan,
  operationsForSelectedAppStudioSources,
  type AppStudioAiPlanSummary,
} from './app-studio-ai-plan';
import {
  appStudioAskWords,
  appStudioPlannerVoice,
  appStudioPlannerWords,
  appStudioLaunchTab,
  CONNECT_AI_ACTION,
  type AppStudioLaunchMode,
  type AppStudioPlannerVoice,
} from './app-studio-ai-voice';
import {
  datasetFilterBindingsForSelection,
  studioTileFilterBindings,
  discoverAppFilterCandidates,
  filterTileMappingsForField,
  tileFilterOfferOperations,
  tileFilterOffers,
  type StudioRuntimeFilterFields,
  type StudioTileFilterOffer,
} from './app-studio-filter-candidates';
import {
  hydrateAppScopedDashboardFilterValues,
  isAppScopedDashboardFilter,
  pagesForDashboardFilterValue,
} from './app-dashboard-filter-scope';
import { formatDatasetGrainEvidenceKeyCheck } from './dataset-grain-evidence';
import { datasetOptionSource } from './app-dashboard-filters';
import {
  appendDatasetHierarchyDrill,
  datasetMarkActions,
  datasetMarkSelectionForRow,
  carriedNavigationVariables,
  popDatasetHierarchyDrill,
  proposeDatasetCrossFilterLinks,
  type DatasetCrossFilterLinkProposal,
  type RuntimeDatasetHierarchyDrillCandidate,
} from './app-dataset-interactions';
import { retiredTileNotice } from './tile-retirement';
import {
  datasetTileNotices,
  isCurrentDatasetTileEvidence,
  presentDatasetTileEvidence,
  type DatasetEvidenceRow,
  type DatasetTileEvidencePresentation,
} from './dataset-tile-evidence';
import {
  blockingPublicationReviewTasks,
  isDatasetBackedAppSource,
  legacySemanticTilesNeedingApproval,
  localPublicationSteps,
  pagesNeedingSettledPreview,
  publicationNeedsFreshRun,
  planLegacySemanticApproval,
  draftTrust,
  draftWithSourceReceipts,
  localAnalysisTiles,
  NO_DATA_TILES_WARNING,
  plainReviewTaskMessage,
  publicationBlockingSources,
  publicationHasNoDataTiles,
  publicationReadiness,
  REQUIRE_CERTIFIED_SENTENCE,
  tilePatchWithoutRelatedFields,
  type NotCertifiedPublicationTile,
  uncertifiedPublicationSources,
  unresolvedPublicationRequirements,
} from './app-studio-publish-readiness';
import { PUBLISH_SAVE_FAILED_LEAD, createDraftSaveGate, runAfterPendingSaves } from './app-studio-save-gate';
import { type AppTileNeedingJoinReview } from '@zlens/core/apps/app-tile-join-trust';
import { appTileTrustFor, readersWillSeeText, tilesNotCertifiedText } from '@zlens/core/apps/app-trust';
import type { DatasetJoin } from '@zlens/core/datasets/descriptor';
import { useDispatch } from '../../store/NotebookStore';
import {
  isDatasetSourceRecoveryTask,
  runDatasetSourceRecoveryAction,
} from './app-dataset-source-recovery';
import {
  runDatasetSourceRebindAction,
} from './app-dataset-source-rebind';
import {
  datasetSourceAuthoringModel,
} from './app-dataset-source-authoring';
import {
  mergeStudioPartialPreview,
  settleStudioPreviewRun,
  withoutPagePreviewReceipt,
} from './app-studio-preview-settlement';
import { PublishedAppAudience } from './AppAudienceEditor';

// Moved to builder/; re-exported for existing callers and tests.
export { DatasetSourceAuthoringDialog, DatasetSourceRebindReviewDialog };

const UnifiedAgentRunPanel = lazy(() => import('../agent/UnifiedAgentRunPanel')
  .then((module) => ({ default: module.UnifiedAgentRunPanel })));

type StudioPanel = 'pages' | 'sources' | 'filters' | 'templates';
type StudioBreakpoint = 'wide' | 'medium' | 'narrow';
type StudioPreviewMode = 'auto' | StudioBreakpoint;
type StudioTemplate = AppStudioBuildDraft['template'];

type StudioFilterAvailability = {
  values: string[];
  truncated: boolean;
  valueCount?: number;
  valueCountCapped?: boolean;
  dateRange?: { min: string; max: string };
};

/**
 * App Studio uses the current preview only to decide whether its repair
 * shortcut is useful. The server repeats the same authority check before it
 * ever dispatches a provider, so this never authorizes a repair by itself.
 */
export type AppAutopilotRepairShortcutAvailability = 'failed_tile' | 'healthy' | 'preview_required';

type AppAutopilotPrompt = { label: string; prompt: string };

export function appAutopilotRepairShortcutAvailability(
  selectedTile: AppStudioBuildDraft['pages'][number]['layout']['items'][number] | null,
  previewRun: DashboardRunResponse | null,
): AppAutopilotRepairShortcutAvailability {
  if (!selectedTile?.sourceId || !selectedTile.query || !previewRun || previewRun.stale || previewRun.partial) {
    return 'preview_required';
  }
  const previewTile = previewRun.tiles.find((tile) => tile.tileId === selectedTile.i && tile.tileType === 'dataset');
  if (previewTile?.status === 'error') return 'failed_tile';
  if (previewTile?.status === 'ok') return 'healthy';
  return 'preview_required';
}

export function appAutopilotExamplePrompts(
  repairAvailability: AppAutopilotRepairShortcutAvailability,
): AppAutopilotPrompt[] {
  const prompts: AppAutopilotPrompt[] = [
    { label: 'Group selected tile', prompt: 'Group the selected chart by Region.' },
    { label: 'Explain selected tile', prompt: 'Explain what the selected tile can show and which approved fields support it.' },
  ];
  if (repairAvailability === 'failed_tile') {
    prompts.push({ label: 'Repair selected tile', prompt: 'What is the smallest governed repair needed before this selected tile can answer its intended question?' });
  }
  return prompts;
}

function appAutopilotRepairShortcutHint(
  repairAvailability: AppAutopilotRepairShortcutAvailability,
): string {
  if (repairAvailability === 'healthy') {
    return 'The current preview is healthy, so there is no failed tile to repair. You can still change its title, layout, grouping, or visualization.';
  }
  if (repairAvailability === 'failed_tile') {
    return 'This tile failed in the current preview. AI can prepare a governed repair for you to review.';
  }
  return 'Run a preview before asking AI to repair a failed tile.';
}

/** Runtime-only selection from an actual settled Dataset result. The source
 * identity is retained so the server can reject a stale or mismatched tile. */
type StudioDatasetCrossFilter = {
  fromTileId: string;
  fromSourceId: string;
  fromSourceRevision: string;
  field: string;
  values: unknown[];
  exclude?: boolean;
};

type AppStudioAiActivity = {
  status: 'running' | 'error';
  retry: AppStudioAiActivityRetry;
  returnToProposal: boolean;
  error?: string;
};

type AppStudioSourceFeedback = {
  sourceId: string;
  status: Exclude<AppStudioSourceActionStatus, 'idle'>;
  view: 'KPI' | 'Chart' | 'Table';
  pageTitle: string;
  message?: string;
};

export interface AppStudioLaunchConfig {
  /** `quick`: the three quick choices, the Start form's first tab with no AI provider (round-2 design Q2). */
  mode: AppStudioLaunchMode;
  prompt: string;
  name: string;
  template: StudioTemplate;
  /** @deprecated Ignored: there is no per-App data rule (T3). */
  sourcePolicy?: AppStudioBuildDraft['sourcePolicy'];
  /** The App's domain; '' is "All domains" (the server keeps `general`). */
  domain?: string;
}

export interface AppStudioV2Props {
  /** `quick`: a manual App that opens the three quick choices after its data is picked (no AI, round-2 Q2). */
  initialMode: 'ai' | 'manual' | 'quick';
  initialPrompt: string;
  initialName?: string;
  initialDraftId?: string | null;
  initialSourcePolicy?: AppStudioBuildDraft['sourcePolicy'];
  initialTemplate?: StudioTemplate;
  startImmediately?: boolean;
  baseAppId?: string | null;
  domain?: string;
  /** The project's domains (Domains page), for the Add data domain chips. */
  domainOptions?: AuthoredDomainOption[];
  audience?: string;
  themeMode: ThemeMode;
  /** Back to Apps, with the draft as it is now so the library lists it at once. */
  onBack: (draft?: AppStudioBuildDraft | null) => void;
  onPublished: (app: AppSummary, dashboardId?: string) => void;
  onDraftDeleted: (recovery: { appName: string; recoveryId: string }) => void;
  /**
   * Whether an AI provider is connected (design D4); `undefined` while the
   * settings load, which reads as connected. Without one, the toolbar's Quick
   * tiles opens the three quick choices (round-2 Q2), and AI-only actions ask
   * to connect a provider.
   */
  aiConnected?: boolean;
  /** Opens Settings → AI provider. */
  onConnectAi?: () => void;
}

/**
 * Starting layouts, said as what they make. A layout other than Blank puts
 * one intro you edit at the top of the page (its wording differs); you add
 * the tiles. With Describe with AI, the AI also drafts the tiles under it.
 */
const TEMPLATE_OPTIONS: Array<{ id: StudioTemplate; title: string; description: string }> = [
  { id: 'executive_brief', title: 'Executive Brief', description: 'An intro to edit: the decision this page supports. Then add KPIs and evidence.' },
  { id: 'operational_dashboard', title: 'Operational Dashboard', description: 'An intro to edit: what this page monitors. Then add KPIs, trends and detail.' },
  { id: 'investigation', title: 'Investigation', description: 'An intro to edit: the question. Then add findings, caveats and evidence.' },
  { id: 'blank', title: 'Blank page', description: 'One empty page.' },
];

export { studioTextTileLines } from './builder/text-tile-lines';

/**
 * The manual start button says where it goes: the Data step comes first, so
 * "Open blank Studio" promised a canvas it did not open (Codex G2).
 */
export function manualLaunchLabel(template: StudioTemplate): string {
  return template === 'blank' ? 'Continue to data' : 'Continue to data (with an intro)';
}

/**
 * A manual App's name when the author leaves the field empty. It is the
 * field's placeholder, never its value: a pre-filled name looked like a
 * placeholder, and what a new user typed was added to the end of it
 * (new-user test V9).
 */
export const UNTITLED_APP_NAME = 'Untitled Analytics App';

/**
 * Where AI changes a tile, in the words the canvas shows: the ✦ button and "Change with AI" in the tile's "…" menu.
 * Only a tile built from fields has them; a text tile or one added from an Ask answer as text does not.
 */
export const TILE_AI_HINT = 'Use the ✦ button on a tile, or “Change with AI” in its “…” menu. Only a tile built from fields can be changed with AI.';

/** The add saved the tile; the save after it (chart, place, story spot) failed. */
class TileAddedFollowUpError extends Error {}

/** The name a new App starts with: what the author typed, else the manual default. Quick start names it after its Domain later. */
/**
 * The example in the "Describe with AI" box: in the chosen domain's words, never another business's
 * (V11: an NBA project still read "weekly revenue health App for finance leaders").
 */
export function describeWithAiPlaceholder(domainLabel?: string): string {
  const domain = domainLabel?.trim();
  return domain
    ? `For example: the ${domain} numbers your team checks most, how they changed over time, and the detail behind them.`
    : 'For example: the numbers your team checks most, how they changed over time, and the detail behind them.';
}

export function launchAppName(config: Pick<AppStudioLaunchConfig, 'mode' | 'name'>): string {
  if (config.mode === 'ai') return '';
  return config.name.trim() || (config.mode === 'manual' ? UNTITLED_APP_NAME : '');
}

export function AppStudioLaunchSurface({
  config,
  domainOptions = [],
  busy = false,
  error,
  aiConnected,
  onConnectAi,
  onChange,
  onSubmit,
}: {
  config: AppStudioLaunchConfig;
  /** The project's domains (Domains page). */
  domainOptions?: AuthoredDomainOption[];
  busy?: boolean;
  error?: string | null;
  /**
   * Whether an AI provider is connected (design D4); `undefined` while the
   * settings load. With none, the Describe with AI tab is Quick start: three
   * quick choices after the data is picked, and no free text (round-2 Q2).
   */
  aiConnected?: boolean;
  /** Opens Settings → AI provider. */
  onConnectAi?: () => void;
  onChange: (patch: Partial<AppStudioLaunchConfig>) => void;
  onSubmit: () => void;
}): JSX.Element {
  const noAi = aiConnected === false;
  const mode = appStudioLaunchTab(config.mode, aiConnected);
  // Left empty, a manual App is named UNTITLED_APP_NAME (the placeholder) and a Quick start App after its Domain.
  const canSubmit = mode === 'ai' ? Boolean(config.prompt.trim()) : true;
  const domainLabel = domainOptions.find((option) => option.value === config.domain)?.label ?? config.domain ?? '';
  return <section className="dql-app-studio-home" aria-labelledby="app-studio-home-title">
    <style>{APP_STUDIO_V2_STYLES}</style>
    <div className="dql-studio-v2-intro">
      <span className="eyebrow"><Sparkles size={14} /> ZLens App Studio 2.0</span>
      <h1 id="app-studio-home-title">Start with the decision.<br />Shape the experience together.</h1>
      <p>{noAi ? 'Start from a few quick choices or build by hand.' : 'Build with AI or by hand.'} Only you can see it until you publish it.</p>
    </div>
    <div className="dql-studio-v2-start-card">
      <div className="mode-switch" role="tablist" aria-label="Authoring mode">
        {noAi
          ? <button type="button" role="tab" aria-selected={mode === 'quick'} className={mode === 'quick' ? 'on' : ''} onClick={() => onChange({ mode: 'quick', template: 'blank' })}><LayoutGrid size={16} /> {QUICK_START_TAB}</button>
          : <button type="button" role="tab" aria-selected={mode === 'ai'} className={mode === 'ai' ? 'on' : ''} onClick={() => onChange({ mode: 'ai', template: config.template === 'blank' ? 'operational_dashboard' : config.template })}><Sparkles size={16} /> Describe with AI</button>}
        <button type="button" role="tab" aria-selected={mode === 'manual'} className={mode === 'manual' ? 'on' : ''} onClick={() => onChange({ mode: 'manual', template: 'blank' })}><LayoutDashboard size={16} /> Start manually</button>
      </div>
      <label className="primary-field">
        <span>{mode === 'ai' ? 'What decision should this App support?' : 'What should this App be called?'}</span>
        {mode === 'ai'
          ? <textarea value={config.prompt} onChange={(event) => onChange({ prompt: event.target.value })} placeholder={describeWithAiPlaceholder(domainLabel)} rows={4} />
          : <input value={config.name} onChange={(event) => onChange({ name: event.target.value })} placeholder={mode === 'quick' ? (domainLabel ? quickStartAppName({ domainLabel }) : 'Sales overview') : UNTITLED_APP_NAME} />}
      </label>
      <label className="launch-domain-field">
        <span>Domain</span>
        <select value={config.domain ?? ''} onChange={(event) => onChange({ domain: event.target.value })} aria-label="Domain">
          <option value="">All domains</option>
          {domainOptions.map((option) => <option key={option.value} value={option.value} disabled={option.disabled}>{option.label}</option>)}
        </select>
        <small>{DOMAIN_EXPLANATION} Lists of data start on this one; you can still pick data from any domain.</small>
      </label>
      {mode === 'quick' ? <div className="ai-launch-explainer quick"><span><LayoutGrid size={16} /></span><div><strong>Pick your data, then a total, a trend and a top list</strong><small>You get exactly the tiles you choose, with plain titles. No AI is used. Left empty, the name is the Domain’s, like “Sales overview”.{onConnectAi ? <> <button type="button" className="link" onClick={onConnectAi}>{CONNECT_AI_TO_DESCRIBE_IN_WORDS}</button></> : null}</small></div></div> : null}
      {mode === 'ai' ? <div className="ai-launch-explainer"><span><Sparkles size={16} /></span><div><strong>AI picks your data, certified first, and drafts a first version</strong><small>You review the data it chose and every tile before anything is applied.</small></div></div> : null}
      {mode === 'quick' ? null : <details className="launch-options" open={mode === 'manual'}>
        <summary><span>Starting layout</span><strong>{TEMPLATE_OPTIONS.find((option) => option.id === config.template)?.title ?? 'Operational Dashboard'}</strong><ChevronDown size={15} /></summary>
        <div className="template-grid">
          {TEMPLATE_OPTIONS.map((option) => <button key={option.id} type="button" className={config.template === option.id ? 'on' : ''} onClick={() => onChange({ template: option.id })}><span>{templateIcon(option.id)}</span><strong>{option.title}</strong><small>{option.description}</small></button>)}
        </div>
      </details>}
      {error ? <StudioErrorBanner error={error} /> : null}
      <button type="button" className="launch-action" onClick={onSubmit} disabled={busy || !canSubmit}>{busy ? 'Preparing…' : mode === 'ai' ? <><Sparkles size={17} /> Generate editable App</> : mode === 'quick' ? <><Database size={17} /> Choose data</> : <><LayoutDashboard size={17} /> {manualLaunchLabel(config.template)}</>}</button>
      <small className="launch-next-step">Only you can see it until you publish · preview with live data · publish when ready</small>
    </div>
  </section>;
}

function AppStudioAiActivitySurface({
  docked = false,
  activity,
  label,
  voice = 'ai',
  onBack,
  onReturn,
  onRetry,
}: {
  /** In the Studio's right column instead of full screen. */
  docked?: boolean;
  activity: AppStudioAiActivity;
  label: string;
  /** Keyword suggestions say so while they run (design D4). */
  voice?: AppStudioPlannerVoice;
  onBack: () => void;
  onReturn?: () => void;
  onRetry: () => void;
}): JSX.Element {
  return <section className={`${docked ? 'studio-ai-activity-docked' : 'dql-studio-v2-loading'} studio-ai-activity`} aria-labelledby="studio-ai-activity-title" aria-busy={activity.status === 'running'}>
    {docked ? null : <style>{APP_STUDIO_V2_STYLES}</style>}
    {docked ? null : <button type="button" className="icon" onClick={onBack} aria-label="Back to Apps"><ArrowLeft size={18} /></button>}
    <div>
      <span className="loading-mark"><Sparkles size={20} /></span>
      {activity.status === 'running' ? <>
        <strong id="studio-ai-activity-title">{voice === 'keywords' ? 'Matching your words to your data' : docked ? 'Drafting a plan' : 'Preparing your editable App proposal'}</strong>
        <small className="studio-ai-activity-label" role="status" aria-live="polite">{label}</small>
        <small>{docked ? 'Proposed tiles appear on the page for you to apply or discard. Sources keep their catalog trust.' : 'Data stays Certified or Not certified yet exactly as cataloged. You review it before the page is generated.'}</small>
      </> : <>
        <strong id="studio-ai-activity-title">{voice === 'keywords' ? appStudioPlannerWords('keywords').errorTitle : 'The source proposal needs another try'}</strong>
        {/* Plain words; the server's code stays under Technical details (new-user test V8, item 4). */}
        <small role="alert">{studioErrorWords(activity.error ?? 'App Studio could not prepare the source proposal.').message}</small>
        {activity.error && studioErrorWords(activity.error).technical ? <details className="studio-error-technical"><summary>Technical details</summary><code>{studioErrorWords(activity.error).technical}</code></details> : null}
        <span className="studio-ai-activity-actions">{onReturn ? <button type="button" onClick={onReturn}>Back to source review</button> : null}<button type="button" className="primary" onClick={onRetry}>{appStudioPlannerWords(voice).retryLabel}</button></span>
      </>}
    </div>
  </section>;
}

export function AppStudioV2({
  initialMode,
  initialPrompt,
  initialName = '',
  initialDraftId,
  initialSourcePolicy: _initialSourcePolicy,
  initialTemplate,
  startImmediately = false,
  baseAppId,
  domain,
  domainOptions = [],
  audience,
  themeMode,
  onBack,
  onPublished,
  onDraftDeleted,
  aiConnected,
  onConnectAi,
}: AppStudioV2Props): JSX.Element {
  const [draft, setDraft] = useState<AppStudioBuildDraft | null>(null);
  const dispatchNotebook = useDispatch();
  /** History keeps every App's versions (the app for Snowflake): Delete draft can say it comes back from there. */
  const historyKept = useSnowflakeApp();
  /** The App's domain, stored on its first page when the draft is created; `general` means every domain. */
  const draftDomain = appDraftDomain(draft);
  const [mode] = useState<'ai' | 'manual'>(initialMode === 'quick' ? 'manual' : initialMode);
  /** Quick start (round-2 Q2): after the Data step, the three quick choices build the first tiles. */
  const quickStart = initialMode === 'quick';
  /** The author typed the App's name on the Start form; otherwise Build App names it "<Domain> overview". */
  const quickNameTyped = Boolean(initialName.trim());
  const [quickError, setQuickError] = useState<string | null>(null);
  /** A Domain's name as the Domains page shows it; '' for All domains. */
  const domainLabelOf = (value?: string): string => {
    const id = (value ?? '').trim();
    if (!id || id.toLowerCase() === 'general') return '';
    return domainOptions.find((option) => option.value === id)?.label ?? id;
  };
  const [template, setTemplate] = useState<StudioTemplate>(initialTemplate ?? (initialMode === 'ai' ? 'operational_dashboard' : 'blank'));
  const [prompt, setPrompt] = useState(initialPrompt);
  const [name, setName] = useState(initialName);
  const [panel, setPanel] = useState<StudioPanel>('sources');
  const [panelOpen, setPanelOpen] = useState(() => typeof window === 'undefined' || window.innerWidth > 820);
  const [previewMode, setPreviewMode] = useState<StudioPreviewMode>('auto');
  const [workspaceWidth, setWorkspaceWidth] = useState(1260);
  const [activePageId, setActivePageId] = useState('overview');
  const [selectedTileId, setSelectedTileId] = useState<string | null>(null);
  /**
   * Tiles added in this session ("pageId:tileId"): each shows a one-click
   * offer for the page filters it can take ("Customer Name filter can apply
   * to this tile — Apply"). Nothing links on its own; "Keep unfiltered"
   * dismisses one offer ("pageId:tileId:filterId").
   */
  const [filterOfferTiles, setFilterOfferTiles] = useState<ReadonlySet<string>>(() => new Set());
  const [dismissedFilterOffers, setDismissedFilterOffers] = useState<ReadonlySet<string>>(() => new Set());
  const [selectedSource, setSelectedSource] = useState<AppBlockRecommendation | null>(null);
  const [catalog, setCatalog] = useState<AppBlockRecommendation[]>([]);
  const [catalogQuery, setCatalogQuery] = useState('');
  const [catalogRefreshNonce, setCatalogRefreshNonce] = useState(0);
  /** A new manual App picks its data first (the Data step), then opens the canvas. */
  const [stage, setStage] = useState<StudioStage>('canvas');
  /**
   * The App's first AI proposal ("Describe with AI") goes through the Data
   * step: AI shows the data it picked, then Build pages shows its tiles. Off
   * once the proposal is applied or discarded.
   */
  const [aiDataFlow, setAiDataFlow] = useState(false);
  /** The canvas "+ Add data" dialog. */
  const [addDataOpen, setAddDataOpen] = useState(false);
  /**
   * Add data was opened from the "No data tiles" warning (run 27, gap 4): each add also places a table tile, and
   * Done goes back to Review and publish when one was placed. Off for every other way into Add data.
   */
  const [addDataPlacesTiles, setAddDataPlacesTiles] = useState(false);
  const addDataTilesPlacedRef = useRef(0);
  /** Catalog records resolved when data was added, so the App's data list can show domain and owner. */
  const [knownSourceItems, setKnownSourceItems] = useState<Record<string, AppBlockRecommendation>>({});
  /** Tile settings "Choose another Dataset" opens the Data pane switcher. */
  const [dataPickerRequest, setDataPickerRequest] = useState(0);
  // Field-based tiles are on unless the project sets `apps.datasets: false`.
  const [datasetTilesEnabled, setDatasetTilesEnabled] = useState(true);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [proposal, setProposal] = useState<AppStudioAiProposal | null>(null);
  /** Proposed tiles the author declined; cleared whenever the proposal changes. */
  const [skippedProposalTileIds, setSkippedProposalTileIds] = useState<ReadonlySet<string>>(() => new Set());
  /** Page AI adds to the open page unless the author asks to rebuild it. */
  const [replacePageWithAi, setReplacePageWithAi] = useState(false);
  useEffect(() => { setSkippedProposalTileIds(new Set()); }, [proposal?.id]);
  const [selectedProposalSourceIds, setSelectedProposalSourceIds] = useState<Set<string>>(new Set());
  const [proposalAddingSourceId, setProposalAddingSourceId] = useState<string | null>(null);
  const [aiActivity, setAiActivity] = useState<AppStudioAiActivity | null>(null);
  const [aiActivityIndex, setAiActivityIndex] = useState(0);
  /**
   * Describe with AI could not plan the App (new-user test V8, item 4): the
   * Data step opened the manual picker instead; this is the server's error,
   * shown there in plain words with Try AI again.
   */
  const [aiPlanFallback, setAiPlanFallback] = useState<string | null>(null);
  /** Counts AI plan requests; a reply to an older one (left with Pick data myself) is ignored. */
  const aiPlanSequenceRef = useRef(0);
  /** The Describe with AI draft this visit created or resumed; removed on leaving while it is still empty. */
  const createdAiDraftIdRef = useRef<string | null>(null);
  const [sourceFeedback, setSourceFeedback] = useState<AppStudioSourceFeedback | null>(null);
  const [undoStack, setUndoStack] = useState<AppStudioBuildDraft[]>([]);
  const [redoStack, setRedoStack] = useState<AppStudioBuildDraft[]>([]);
  const [busy, setBusy] = useState(false);
  // Saves in flight (C1): Publish and Run wait for them instead of ignoring the click.
  const [saveGate] = useState(createDraftSaveGate);
  useEffect(() => { saveGate.setBusy(busy); }, [saveGate, busy]);
  /** What the Publish button is doing after a click: waiting for saves, then checking. */
  const [publishPhase, setPublishPhase] = useState<'saving' | 'checking' | null>(null);
  const publishPhaseRef = useRef(publishPhase);
  publishPhaseRef.current = publishPhase;
  const [runWaitingForSaves, setRunWaitingForSaves] = useState(false);
  /** The error a Publish stopped by a failed save shows; its banner offers Try again. */
  const [publishBlockedBy, setPublishBlockedBy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /**
   * The App could not move to a newer version of one of its data sources
   * (R03). `message` is what the banner says (it is also `error`), with the
   * planner's reason under Technical details and the ways out as buttons.
   */
  const [sourceSwitchProblem, setSourceSwitchProblem] = useState<{ sourceId: string; message: string; technical: string; after: 'certified' | 'refresh' } | null>(null);
  const [savedMessage, setSavedMessage] = useState<string>(() => draftStatusWords({ published: Boolean(baseAppId) }));
  const [previewRunsByPage, setPreviewRunsByPage] = useState<Record<string, DashboardRunResponse>>({});
  const [previewing, setPreviewing] = useState(false);
  const [savingDatasetTileId, setSavingDatasetTileId] = useState<string | null>(null);
  const [replacingDatasetTileId, setReplacingDatasetTileId] = useState<string | null>(null);
  const [previewingSemanticConversionTileId, setPreviewingSemanticConversionTileId] = useState<string | null>(null);
  const [acceptingSemanticConversionTileId, setAcceptingSemanticConversionTileId] = useState<string | null>(null);
  /** Saved review drafts are local UI affordances, never source authority. */
  const [savedDatasetReviewDrafts, setSavedDatasetReviewDrafts] = useState<Record<string, Extract<DatasetTileSaveAsBlockResponse, { ok: true }>>>({});
  const [semanticTileConversionPreviews, setSemanticTileConversionPreviews] = useState<Record<string, Extract<SemanticTileConversionPreviewResponse, { ok: true }>>>({});
  // App-scoped selections are separate from page values. A page added after a
  // selection should hydrate from this state only when it declares the App
  // control; same-id page-local controls remain local.
  const [previewAppScopedFilterValues, setPreviewAppScopedFilterValues] = useState<Record<string, unknown>>({});
  const [previewVariablesByPage, setPreviewVariablesByPage] = useState<Record<string, Record<string, unknown>>>({});
  const [previewCrossFiltersByPage, setPreviewCrossFiltersByPage] = useState<Record<string, StudioDatasetCrossFilter[]>>({});
  /** Read-only hierarchy exploration state. This is never serialized into the App draft. */
  const [previewHierarchyDrillsByPage, setPreviewHierarchyDrillsByPage] = useState<Record<string, DashboardDatasetHierarchyDrill[]>>({});
  const [filterOptionsByPage, setFilterOptionsByPage] = useState<Record<string, Record<string, StudioFilterAvailability>>>({});
  /** A move or resize in progress on the canvas; its items are drawn until the save lands. */
  const [gesture, setGesture] = useState<CanvasGesture | null>(null);
  /** A story drafted by AI (or from the data), shown until applied or discarded. */
  const [storyProposal, setStoryProposal] = useState<{ pageId: string; result: StoryDraftResponseV1 } | null>(null);
  const [storyDrafting, setStoryDrafting] = useState(false);
  const [canvasProposal, setCanvasProposal] = useState<{ pageId: string; result: CanvasDraftResponseV1 } | null>(null);
  const [canvasDrafting, setCanvasDrafting] = useState(false);
  const lastStoryModel = storyProposal?.result.model ?? null;
  /** The draft whose undo history has been restored from this browser. */
  const [historyDraftId, setHistoryDraftId] = useState<string | null>(null);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  /** The App's History (V2, the app for Snowflake): its versions over the Studio. */
  const [historyOpen, setHistoryOpen] = useState(false);
  const [publishReviewOpen, setPublishReviewOpen] = useState(false);
  const publishReviewOpenRef = useRef(publishReviewOpen);
  publishReviewOpenRef.current = publishReviewOpen;
  /** Whether the project folder is a git repository; Publish mentions git only then. Unknown until asked. */
  const [projectInGit, setProjectInGit] = useState<boolean | undefined>(undefined);
  useEffect(() => {
    if (!publishReviewOpen || projectInGit !== undefined) return;
    let cancelled = false;
    api.fetchGitStatus().then((status) => { if (!cancelled) setProjectInGit(Boolean(status.inRepo)); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [publishReviewOpen, projectInGit]);
  const [publishIssues, setPublishIssues] = useState<string[]>([]);
  /** Why a tile of local analysis could not be saved as a saved query (run 26, F2), in plain words. */
  const [localAnalysisProblems, setLocalAnalysisProblems] = useState<string[]>([]);
  // The project's `apps.requireCertifiedToPublish` (T3), read when Publish opens.
  const [requireCertifiedToPublish, setRequireCertifiedToPublish] = useState(false);
  const [datasetAuthoringSource, setDatasetAuthoringSource] = useState<AppBlockRecommendation | null>(null);
  const [datasetAuthoringProposal, setDatasetAuthoringProposal] = useState<ContextAuthoringProposalV1 | null>(null);
  const [datasetRebindPrompt, setDatasetRebindPrompt] = useState<{ sourceId: string; title: string } | null>(null);
  /** The saved query "Make row-level" is open for (Data pane). */
  const [savedQueryFields, setSavedQueryFields] = useState<AppBlockRecommendation | null>(null);
  /** The short review before "I vouch for this — certify" (design Q1). */
  const [certifyReview, setCertifyReview] = useState<{ sourceId: string; name: string } | null>(null);
  // T4: a join certifies in its own short review, here, never a detour to Modeling.
  const [certifyJoin, setCertifyJoin] = useState<{ sourceId: string; joinId: string; name: string } | null>(null);
  /** Saved queries whose result columns are being read as fields, or could not be (design D1). */
  const [savedQueryFieldReads, setSavedQueryFieldReads] = useState<Record<string, { state: 'reading' } | { state: 'failed'; error: string }>>({});
  const [copilotOpen, setCopilotOpen] = useState(false);
  /** Edit shows the build chrome; View shows the page exactly as a reader sees it. */
  const [studioView, setStudioView] = useState<'edit' | 'view'>('edit');
  /** The tile whose ⋯ menu is open. */
  const [tileMenuId, setTileMenuId] = useState<string | null>(null);
  // Forecast tiles and the "unusual" marker: only where advanced analytics is switched on.
  const advancedAnalytics = useAdvancedAnalytics();
  /** App-level settings (decision, source policy, review tasks) open in the right column. */
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** A tile being built from fields; it lives on the canvas until added or cancelled. */
  const [draftTile, setDraftTile] = useState<DraftTileState | null>(null);
  const [draftResult, setDraftResult] = useState<QueryResult | undefined>();
  // Why the new tile's run refused it (it would combine rows of an average): Add stays off.
  const [draftRefusal, setDraftRefusal] = useState<string | undefined>();
  /** App data the author picked in the Data panel (a selected tile's Dataset wins). */
  const [chosenDatasetKey, setChosenDatasetKey] = useState<string | null>(null);
  /** Page shown on the canvas while an AI proposal is open (it may be a proposed new page). */
  const [proposalPageId, setProposalPageId] = useState<string | null>(null);
  /** One AI entry point: compose or revise the page, or change the selected tile. */
  const [aiScope, setAiScope] = useState<'page' | 'tile'>('page');
  /** The tile whose query and compiled SQL are shown inline on the canvas. */
  const [dqlTileId, setDqlTileId] = useState<string | null>(null);
  const [copilotExpanded, setCopilotExpanded] = useState(false);
  const [copilotRunning, setCopilotRunning] = useState(false);
  const [autopilotTileSelectionRequested, setAutopilotTileSelectionRequested] = useState(false);
  /** An immutable universal AgentRun artifact, never an App-side chat draft. */
  const [autopilotReview, setAutopilotReview] = useState<AppAutopilotChangeProposal | null>(null);
  const gestureRef = useRef<CanvasGesture | null>(null);
  const canvasRef = useRef<HTMLElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  /** Set each render once the canvas state is known; the listeners below call through it. */
  const canvasKeyHandlerRef = useRef<((event: KeyboardEvent) => void) | null>(null);
  const commitGestureRef = useRef<((gesture: CanvasGesture) => void) | null>(null);
  const immediateStartRef = useRef(false);
  const previewSequenceRef = useRef(0);
  const previewRunScopeRef = useRef(createAppStudioPreviewRunScope());
  const filterPreviewTimerRef = useRef<number | null>(null);
  // The latest state, for filter re-runs that start before React re-renders
  // (an immediate run) or after it (a debounced one). A closure would carry
  // the values from when the control changed, which ran the PREVIOUS choice.
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const previewAppScopedFilterValuesRef = useRef(previewAppScopedFilterValues);
  previewAppScopedFilterValuesRef.current = previewAppScopedFilterValues;
  const previewVariablesByPageRef = useRef(previewVariablesByPage);
  previewVariablesByPageRef.current = previewVariablesByPage;
  const sourceFeedbackTimerRef = useRef<number | null>(null);
  const workspaceRef = useRef<HTMLElement>(null);
  // The App keeps one durable universal-AI thread. The selected page/tile/run
  // key filters which immutable thread turns are presented as current; it does
  // not create a new thread for every preview or discard audit history.
  const copilotThread = usePersistedAgentThreadId(`app-studio:${draft?.id ?? initialDraftId ?? 'new'}`);

  useEffect(() => {
    const adaptStudioShell = () => {
      const width = window.innerWidth;
      setPanelOpen(width > 820);
    };
    adaptStudioShell();
    window.addEventListener('resize', adaptStudioShell);
    return () => window.removeEventListener('resize', adaptStudioShell);
  }, []);

  useEffect(() => {
    const node = workspaceRef.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => setWorkspaceWidth(Math.max(0, Math.floor(entry.contentRect.width))));
    observer.observe(node);
    return () => observer.disconnect();
  }, [draft]);

  useEffect(() => {
    if (aiActivity?.status !== 'running') return;
    setAiActivityIndex(0);
    if (typeof window === 'undefined' || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    const timer = window.setInterval(() => {
      setAiActivityIndex((current) => nextAppStudioAiActivityIndex(current));
    }, 1200);
    return () => window.clearInterval(timer);
  }, [aiActivity?.status, aiActivity?.retry.requiredSourceIds.join('|')]);

  useEffect(() => {
    let active = true;
    setBusy(Boolean(baseAppId || initialDraftId));
    void api.listAppBuilds().then(async (result) => {
      if (!active) return;
      const localDrafts = result.drafts.filter((item) => item.state !== 'project_published');
      if (initialDraftId) {
        const selected = localDrafts.find((item) => item.id === initialDraftId);
        if (!selected) throw new Error('The local App draft is no longer available.');
        setDraft(selected);
        setName(selected.name);
        setActivePageId(selected.pages[0]?.id ?? 'overview');
        setSavedMessage(selected.unchangedFromPublished ? NO_UNPUBLISHED_CHANGES : draftStatusWords({ published: Boolean(selected.baseApp) }));
        // An AI draft with no pages built yet (one Ask or an MCP client made,
        // or a "Describe with AI" draft left early) opens at the AI Data step.
        const aiResume = appStudioAiDataResume(selected);
        if (aiResume) {
          // Left again with nothing in it, it is removed like a new one (V12: Continue on an empty copy only planned it again).
          if (!selected.baseApp) createdAiDraftIdRef.current = selected.id;
          setPrompt(aiResume.prompt);
          setStage('data');
          setAiDataFlow(true);
          await requestAiProposal(selected, aiResume.prompt, aiResume.requiredSourceIds, false, true);
        }
        return;
      }
      if (!baseAppId) return;
      const existing = localDrafts.find((item) => item.baseApp?.appId === baseAppId);
      const resolved = existing ?? (await api.createAppBuild({
        baseAppId,
        goal: prompt.trim() || 'Edit this governed App',
        audience,
        domain,
        authoringMode: 'manual',
        template: 'blank',
      })).draft;
      if (!active) return;
      setDraft(resolved);
      setName(resolved.name);
      setActivePageId(resolved.pages[0]?.id ?? 'overview');
      // A fresh edit of a published App has changed nothing yet (round 3), nor has one opened before and left
      // unchanged (V18 p9).
      setSavedMessage(existing && !existing.unchangedFromPublished ? UNPUBLISHED_CHANGES : NO_UNPUBLISHED_CHANGES);
    }).catch((cause) => {
      if (active && (baseAppId || initialDraftId)) setError(messageOf(cause));
    }).finally(() => {
      if (active) setBusy(false);
    });
    return () => { active = false; };
  }, [baseAppId, initialDraftId]);

  useEffect(() => {
    if (!draft) return;
    let active = true;
    const controller = new AbortController();
    setCatalogLoading(true);
    setCatalogError(null);
    const timer = window.setTimeout(() => {
      void api.listAppSourceCandidates(draft.id, {
        query: catalogQuery,
        limit: 50,
        ...(draftDomain ? { domains: [draftDomain] } : {}),
      }, controller.signal).then((page) => {
        if (!active) return;
        setCatalog(page.items);
        setDatasetTilesEnabled(page.features?.datasets !== false);
      }).catch((cause) => {
        if (active && !controller.signal.aborted) {
          setCatalog([]);
          setCatalogError(messageOf(cause));
        }
      }).finally(() => { if (active) setCatalogLoading(false); });
    }, catalogQuery ? 180 : 0);
    return () => {
      active = false;
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [catalogRefreshNonce, draft?.id, draftDomain, catalogQuery]);

  useEffect(() => {
    const handleAskResult = (event: Event) => {
      const detail = (event as CustomEvent<{
        draft?: AppStudioBuildDraft;
        pageId?: string;
        tileId?: string;
      }>).detail;
      if (!detail?.draft || detail.draft.id !== draft?.id) return;
      previewSequenceRef.current += 1;
      setPreviewing(false);
      setPreviewRunsByPage({});
      setPreviewHierarchyDrillsByPage({});
      setFilterOptionsByPage({});
      setDraft(detail.draft);
      setName(detail.draft.name);
      setActivePageId(detail.pageId ?? detail.draft.pages[0]?.id ?? 'overview');
      setSelectedTileId(detail.tileId ?? null);
      setProposal(null);
      setAutopilotReview(null);
      setSavedMessage('Ask result added · loading preview…');
    };
    window.addEventListener('dql-app-build-updated', handleAskResult);
    return () => window.removeEventListener('dql-app-build-updated', handleAskResult);
  }, [draft?.id]);

  const activePage = useMemo(
    () => draft?.pages.find((page) => page.id === activePageId) ?? draft?.pages[0] ?? null,
    [activePageId, draft],
  );
  const previewVariablesForPage = (
    page: AppStudioBuildDraft['pages'][number],
    pageValues = previewVariablesByPage[page.id] ?? {},
    appValues = previewAppScopedFilterValues,
  ): Record<string, unknown> => hydrateAppScopedDashboardFilterValues({
    filters: page.filters ?? [],
    pageValues,
    appValues,
  });
  const previewRun = activePage ? previewRunsByPage[activePage.id] ?? null : null;
  const previewVariables = activePage ? previewVariablesForPage(activePage) : {};
  const previewCrossFilters = activePage ? previewCrossFiltersByPage[activePage.id] ?? [] : [];
  const previewHierarchyDrills = activePage ? previewHierarchyDrillsByPage[activePage.id] ?? [] : [];
  const activeFilterOptions = activePage ? filterOptionsByPage[activePage.id] ?? {} : {};
  // A preview run lists option values only for some filters. Dataset-bound
  // choice filters fall back to the field's distinct values, the same lookup
  // the published viewer uses, so a Region filter is never a blank text box.
  const datasetFieldValueCacheRef = useRef<Record<string, FilterValueList>>({});
  useEffect(() => {
    if (!activePage) return;
    let cancelled = false;
    for (const filter of activePage.filters ?? []) {
      if (filter.type !== 'select' && filter.type !== 'multiselect') continue;
      if (filter.options?.length || activeFilterOptions[filter.id]?.values.length) continue;
      const source = datasetOptionSource(filter as never, (activePage as { datasets?: never }).datasets);
      if (!source) continue;
      const key = `${source.sourceId}:${source.field}`;
      // The first page of values, and whether more exist: a capped list
      // searches every value on the server as the author types.
      const apply = (list: FilterValueList) => {
        if (cancelled || list.values.length === 0) return;
        setFilterOptionsByPage((current) => {
          const pageOptions = current[activePage.id] ?? {};
          if (pageOptions[filter.id]?.values.length) return current;
          return { ...current, [activePage.id]: { ...pageOptions, [filter.id]: { values: list.values, truncated: Boolean(list.truncated), valueCount: list.valueCount ?? list.values.length, ...(list.valueCountCapped ? { valueCountCapped: true } : {}) } } };
        });
      };
      const cached = datasetFieldValueCacheRef.current[key];
      if (cached) { apply(cached); continue; }
      void api.datasetFieldValues(source.sourceId, source.field).then((result) => {
        if (!result.ok) return;
        const list: FilterValueList = { values: result.values, truncated: result.truncated, ...(result.valueCount !== undefined ? { valueCount: result.valueCount } : {}), ...(result.valueCountCapped ? { valueCountCapped: true } : {}) };
        datasetFieldValueCacheRef.current[key] = list;
        apply(list);
      });
    }
    return () => { cancelled = true; };
  }, [activePage, filterOptionsByPage]);
  // While editing, Auto keeps the Desktop grid (the layout the author
  // arranges) until the canvas is phone-sized; opening a side pane must not
  // swap in the derived tablet layout mid-edit.
  const breakpoint: StudioBreakpoint = previewMode === 'auto'
    ? workspaceWidth < 720 ? 'narrow' : studioView === 'edit' || workspaceWidth >= 1120 ? 'wide' : 'medium'
    : previewMode;
  const visibleItems = useMemo(() => {
    if (!activePage) return [];
    const projection = activePage.layout.responsive?.[breakpoint];
    const columns = breakpoint === 'wide' ? 12 : breakpoint === 'medium' ? 6 : 1;
    const items = collapseTemplateIntroductions(projection?.items ?? activePage.layout.items, draft?.template);
    // Desktop shows the author's placement; tablet and phone stay derived.
    return breakpoint === 'wide' ? settleGridLayout(items, CANVAS_COLUMNS) : flowGridLayout(items, columns);
  }, [activePage, breakpoint, draft?.template]);
  const canvasItems = gesture && gesture.pageId === activePage?.id ? gesture.items : visibleItems;
  const rowPx = canvasRowHeight(activePage?.layout.rowHeight);
  const selectedTile = activePage?.layout.items.find((item) => item.i === selectedTileId) ?? null;
  const selectedDatasetTile = selectedTile?.sourceId && selectedTile.query ? selectedTile : null;
  const autopilotRepairAvailability = appAutopilotRepairShortcutAvailability(selectedDatasetTile, previewRun);
  const selectAppAutopilotTile = (tileId: string) => {
    setSelectedTileId(tileId);
    setAutopilotTileSelectionRequested(false);
  };
  // Only a selected Dataset tile is a valid App Autopilot target. A heading or
  // narrative component can stay selected for its inspector without making a
  // server response disappear behind a mismatched presentation key.
  const autopilotPresentationScope = appAutopilotPresentationContextKey({
    draftId: draft?.id ?? initialDraftId ?? undefined,
    pageId: activePageId,
    tileId: selectedDatasetTile?.i,
    previewRunId: previewRun?.runId,
  });
  useEffect(() => {
    // A proposal belongs to the exact context in which it was generated. It
    // remains in the immutable AgentRun history, but cannot be applied after a
    // page, tile, or preview switch presents a new current context.
    setAutopilotReview(null);
  }, [autopilotPresentationScope]);
  const runtimeFilterFields = useMemo<StudioRuntimeFilterFields>(() => Object.fromEntries(
    Object.entries(previewRunsByPage).map(([pageId, run]) => [pageId, Object.fromEntries(
      run.tiles.map((tile) => [tile.tileId, tile.filterableColumns ?? []]),
    )]),
  ), [previewRunsByPage]);
  const filterCandidates = useMemo(
    () => discoverAppFilterCandidates(draft?.pages ?? [], catalog, runtimeFilterFields, draft?.sources ?? []),
    [catalog, draft?.pages, draft?.sources, runtimeFilterFields],
  );
  const proposalSummary = useMemo(() => proposal ? summarizeAppStudioAiPlan(proposal) : null, [proposal]);
  useEffect(() => {
    if (!proposal && !autopilotReview) setProposalPageId(null);
  }, [proposal, autopilotReview]);
  // The same list the publish dialog shows (B6). Pages that only need a
  // fresh run are run by Publish itself, so they are not counted as fixes.
  // Who certified each of the App's data and when (D5, F03): the draft holds
  // no receipts, so they come from the current catalog records Studio holds.
  const trustDraft = useMemo(
    () => draft ? draftWithSourceReceipts(draft, [...Object.values(knownSourceItems), ...catalog]) : null,
    [catalog, draft, knownSourceItems],
  );
  const publishStepCount = useMemo(
    () => trustDraft ? publicationReadiness(trustDraft, publishIssues, previewRunsByPage, { requireCertifiedToPublish }).fixCount : 0,
    [trustDraft, previewRunsByPage, publishIssues, requireCertifiedToPublish],
  );
  // Each tile's trust from the same answer Publish uses (B6): the editor's dot
  // never says certified while Publish says the tile is not certified yet.
  const studioTrust = useMemo(() => trustDraft ? draftTrust(trustDraft, previewRunsByPage) : null, [trustDraft, previewRunsByPage]);

  useEffect(() => {
    setSelectedProposalSourceIds(new Set(proposal?.defaultSelectedSourceIds ?? proposalSummary?.sources.map((source) => source.id) ?? []));
  }, [proposal, proposalSummary]);

  // The AI Data step shows each pick's domain: resolve the picks the catalog page did not list.
  useEffect(() => {
    if (!draft || !aiDataFlow || !proposalSummary) return;
    const seen = new Set([...Object.keys(knownSourceItems), ...catalog.map((item) => item.sourceId ?? item.id)]);
    const missing = proposalSummary.sources.map((source) => source.id).filter((sourceId) => !seen.has(sourceId));
    if (!missing.length) return;
    let active = true;
    void api.resolveAppSourceCandidates(draft.id, missing, { includeReviewRequired: true }).then((resolved) => {
      if (!active) return;
      setKnownSourceItems((items) => ({ ...items, ...Object.fromEntries(resolved.items.map((item) => [item.sourceId ?? item.id, item])) }));
    }).catch(() => undefined);
    return () => { active = false; };
  }, [aiDataFlow, draft?.id, proposalSummary]);

  // The App's own data, resolved by id whatever the Data list's page shows,
  // and again whenever a source changes (certified, refreshed): each tile's
  // byline says who certified it and when (F03), and a saved query changed
  // since it was certified says so (F07).
  const appSourceKey = (draft?.sources ?? [])
    .filter((source) => source.kind === 'block' || source.kind === 'certified_block' || source.kind === 'review_block')
    .map((source) => `${source.id}@${source.sourceRevision ?? ''}:${source.lifecycle ?? ''}:${source.trustState}`)
    .join('|');
  useEffect(() => {
    if (!draft || !appSourceKey) return;
    const ids = appSourceKey.split('|').map((entry) => entry.slice(0, entry.lastIndexOf('@')));
    let active = true;
    void api.resolveAppSourceCandidates(draft.id, ids, { includeReviewRequired: true }).then((resolved) => {
      if (!active || !resolved.items.length) return;
      setKnownSourceItems((items) => ({ ...items, ...Object.fromEntries(resolved.items.map((item) => [item.sourceId ?? item.id, item])) }));
    }).catch(() => undefined);
    return () => { active = false; };
  }, [appSourceKey, draft?.id]);

  useEffect(() => {
    if (!proposalSummary || selectedSource || catalog.length === 0) return;
    const sourceRefs = new Set(proposalSummary.sources.map((source) => source.label.toLowerCase()));
    const match = catalog.find((item) => sourceRefs.has(humanize(item.name).toLowerCase()))
      ?? catalog.find((item) => proposalSummary.components.some((component) => component.source === item.id || component.source === item.name));
    if (match) setSelectedSource(match);
  }, [catalog, proposalSummary, selectedSource]);

  const createDraft = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await api.createAppBuild({
        baseAppId: baseAppId ?? undefined,
        name: quickStart ? quickStartAppName({ name, domainLabel: domainLabelOf(domain) }) : name.trim() || undefined,
        goal: prompt.trim() || name.trim() || 'A dashboard of live, checked numbers',
        audience,
        domain,
        authoringMode: mode,
        template,
      });
      setDraft(result.draft);
      setName(result.draft.name);
      if (mode === 'ai' && !baseAppId) createdAiDraftIdRef.current = result.draft.id;
      setActivePageId(result.draft.pages[0]?.id ?? 'overview');
      setStage(initialStudioStage({ mode, resumingDraft: false, editingPublishedApp: Boolean(baseAppId) }));
      setAiDataFlow(mode === 'ai' && !baseAppId);
      setSavedMessage(draftStatusWords({ published: Boolean(latestDraftRef.current?.baseApp), saved: true }));
      setPreviewRunsByPage({});
      setPreviewVariablesByPage({});
      setFilterOptionsByPage({});
      if (mode === 'ai') {
        setAiActivityIndex(0);
        setAiActivity({ status: 'running', retry: appStudioProposalRetry(prompt, []), returnToProposal: false });
        await requestAiProposal(result.draft, prompt, [], false, true);
      }
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  };

  const requestAiProposal = async (
    base = draft,
    nextPrompt = prompt,
    selectedBlockIds?: string[],
    returnToProposal = Boolean(proposal),
    /** The Data step's first plan: when it fails, open the manual picker instead of a dead end. */
    fallBackToPicking = false,
  ): Promise<boolean> => {
    if (!base) return false;
    const sequence = ++aiPlanSequenceRef.current;
    const current = () => sequence === aiPlanSequenceRef.current;
    const requiredSourceIds = appStudioProposalRequestSourceIds(selectedBlockIds, selectedSource?.id);
    const retry = appStudioProposalRetry(nextPrompt, requiredSourceIds ?? []);
    setAiActivityIndex(0);
    setAiActivity({ status: 'running', retry, returnToProposal });
    setAiPlanFallback(null);
    setBusy(true);
    setError(null);
    try {
      const targetPageId = base.pages.some((page) => page.id === activePageId) ? activePageId : base.pages[0]?.id;
      const result = await api.proposeAppBuildChanges(base.id, {
        prompt: nextPrompt.trim() || base.frame.goal,
        expectedRevision: base.revision,
        proposalHash: base.proposalHash,
        selectedBlockIds: requiredSourceIds,
        ...(targetPageId ? { pageId: targetPageId } : {}),
        mode: replacePageWithAi ? 'replace' : 'add',
      });
      // The author chose Pick data myself while AI was planning: keep their choice.
      if (!current()) return false;
      setProposal(result.proposal);
      setAiActivity(null);
      setCopilotOpen(false);
      setSavedMessage(appStudioPlannerVoice(result.proposal, aiConnected) === 'keywords' ? 'Keyword suggestions ready for review' : 'AI plan ready for review');
      return true;
    } catch (cause) {
      if (!current()) return false;
      const message = messageOf(cause);
      if (fallBackToPicking && !returnToProposal) {
        // Never a dead end with every Add to App disabled: the manual picker
        // opens, says why in plain words, and offers AI again.
        setProposal(null);
        setAiActivity(null);
        setAiDataFlow(false);
        setProposalPageId(null);
        setStage('data');
        setAiPlanFallback(message);
        setSavedMessage('AI couldn’t plan this App · pick the data yourself');
        return false;
      }
      setSavedMessage(aiConnected === false ? 'Keyword suggestions need attention' : 'AI proposal needs attention');
      setAiActivity({ status: 'error', retry, returnToProposal, error: message });
      return false;
    } finally {
      if (current()) setBusy(false);
    }
  };

  const reviseAiProposal = async (
    answers?: Record<string, string>,
    requiredSourceIds = Array.from(selectedProposalSourceIds),
    showActivity = true,
  ): Promise<boolean> => {
    if (!draft || !proposal) return false;
    const exactRequiredIds = Array.from(new Set(requiredSourceIds.filter(Boolean)));
    const retry = appStudioRevisionRetry(answers, exactRequiredIds);
    if (showActivity) {
      setAiActivityIndex(0);
      setAiActivity({ status: 'running', retry, returnToProposal: true });
    }
    setBusy(true);
    setError(null);
    try {
      const result = await api.reviseAppBuildProposal(draft.id, proposal.id, {
        expectedRevision: draft.revision,
        expectedProposalHash: draft.proposalHash,
        answers,
        selectedSourceIds: exactRequiredIds,
      });
      setProposal(result.proposal);
      if (showActivity) setAiActivity(null);
      setSavedMessage(appStudioPlannerVoice(result.proposal, aiConnected) === 'keywords' ? 'Keyword suggestions updated' : 'AI proposal revised on the server');
      return true;
    } catch (cause) {
      const message = messageOf(cause);
      if (showActivity) {
        setAiActivity({ status: 'error', retry, returnToProposal: true, error: message });
      } else {
        setError(message);
      }
      return false;
    } finally {
      setBusy(false);
    }
  };

  const generateAiGap = async (requirementId: string) => {
    if (!draft || !proposal) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api.generateAppBuildGap(draft.id, proposal.id, {
        expectedRevision: draft.revision,
        expectedProposalHash: draft.proposalHash,
        requirementId,
      });
      // A missing source is never converted into an app-local SQL tile. The
      // server returns an immutable, compile-checked Dataset draft proposal;
      // the existing App plan remains untouched until an author explicitly
      // reviews and saves that separate source definition.
      setDatasetAuthoringProposal(result.contextProposal);
      setSavedMessage('Review the typed data draft for this uncovered requirement');
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  };

  const addSourceToAiProposal = async (
    sourceId: string,
    reviewRequired: boolean,
    source?: AppBlockRecommendation,
    /** The Data step shows the activity steps while AI re-plans. */
    showActivity = false,
  ): Promise<boolean> => {
    if (!draft || !proposal || !proposalSummary) return false;
    const requiredSourceIds = appStudioProposalRequiredSourceIds(selectedProposalSourceIds, sourceId);
    const addMode = appStudioProposalSourceAddMode({
      alreadyProposed: proposalSummary.sources.some((candidate) => candidate.id === sourceId),
      reviewRequired,
    });
    if (source) setSelectedSource(source);
    if (addMode === 'select_existing') {
      setSelectedProposalSourceIds((current) => new Set([...current, sourceId]));
      return true;
    }
    setProposalAddingSourceId(sourceId);
    try {
      return await reviseAiProposal(undefined, requiredSourceIds, showActivity);
    } finally {
      setProposalAddingSourceId(null);
    }
  };

  const retryAiActivity = (activity: AppStudioAiActivity) => {
    const retry = activity.retry;
    if (retry.kind === 'revise') {
      void reviseAiProposal(retry.answers, retry.requiredSourceIds, true);
      return;
    }
    if (retry.kind === 'enable_review_and_propose') {
      void addSourceToAiProposal(retry.sourceId, true);
      return;
    }
    void requestAiProposal(draft, retry.prompt, retry.requiredSourceIds, activity.returnToProposal);
  };

  useEffect(() => {
    if (!startImmediately || initialDraftId || baseAppId || draft || immediateStartRef.current) return;
    immediateStartRef.current = true;
    void createDraft();
  }, [baseAppId, draft, initialDraftId, startImmediately]);

  /** A page can rerun single tiles only while its current results are whole and unexplored. */
  const canRerunTilesOnly = (pageId: string) => {
    const run = previewRunsByPage[pageId];
    return Boolean(run && !run.incomplete
      && !(previewCrossFiltersByPage[pageId]?.length)
      && !(previewHierarchyDrillsByPage[pageId]?.length));
  };

  // Saves run one at a time against the newest draft. Two quick edits (a
  // blur that saves one field while the next field saves) used to send the
  // same revision twice, and the second failed with a proposal conflict.
  const latestDraftRef = useRef(draft);
  latestDraftRef.current = draft;
  // Back hands the library the draft as it is now: a new App is listed at once (round 3).
  /**
   * Leaving App Studio. A Describe with AI draft this visit made that still holds nothing (its plan failed or was
   * never applied) is discarded on the way out: an empty App is not left in the list, where its Continue would plan
   * it again (V12: eight such Apps with one name). It was a plan, not an App, so it leaves no trash entry and no line
   * in History (V3); the server discards only a draft nobody built or changed, and deletes anything else to the trash.
   */
  const goBack = () => {
    const current = latestDraftRef.current;
    if (current && createdAiDraftIdRef.current === current.id && isEmptyAiDraft(current)) {
      createdAiDraftIdRef.current = null;
      aiPlanSequenceRef.current += 1;
      void api.deleteAppBuild(current.id, current.revision, current.proposalHash, { discard: true })
        .catch(() => undefined)
        .finally(() => onBack(null));
      return;
    }
    onBack(current);
  };
  // A tile just added, or the tile being built, is scrolled into view (round 3):
  // the author may be at the bottom of the page while it lands near the top.
  const pendingRevealRef = useRef<string | null>(null);
  // The tile previews are drawn again only when what they show changes (round 3):
  // their actions call the newest handlers through this ref, never a stale copy.
  const tileHandlersRef = useRef<StudioTileHandlers | null>(null);
  const revealTile = (tileId: string) => { pendingRevealRef.current = tileId; };
  useEffect(() => {
    const tileId = pendingRevealRef.current;
    if (!tileId) return;
    const element = canvasRef.current?.querySelector<HTMLElement>(`[data-tile-id="${tileId.replace(/["\\]/g, '\\$&')}"]`);
    if (!element) return;
    pendingRevealRef.current = null;
    element.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
  }, [draft]);
  const buildingTile = Boolean(draftTile);
  useEffect(() => {
    if (!buildingTile) return;
    canvasRef.current?.querySelector<HTMLElement>('.draft-tile')?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
  }, [buildingTile]);
  const mutationQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  /** Runs `work` after every save already queued, so it always starts from the newest draft. */
  const enqueueDraftWork = <T,>(work: () => Promise<T>): Promise<T> => {
    const queued = saveGate.track(mutationQueueRef.current.then(work));
    mutationQueueRef.current = queued.catch(() => undefined);
    return queued;
  };
  const mutate = (operations: AppStudioDraftOperation[], recordHistory = true, rerunTileIds?: string[]): Promise<AppStudioBuildDraft | null> => {
    if (!draft || operations.length === 0) return Promise.resolve(null);
    return enqueueDraftWork(() => applyMutation(operations, recordHistory, rerunTileIds));
  };
  /**
   * A save whose operations are worked out from the newest draft when its turn
   * comes, not from what was on screen when it was asked for (round 3): two
   * quick field clicks on one tile both land, the second on top of the first.
   */
  const mutateFromLatest = (build: (current: AppStudioBuildDraft) => AppStudioDraftOperation[] | null): Promise<AppStudioBuildDraft | null> => {
    if (!draft) return Promise.resolve(null);
    return enqueueDraftWork(async () => {
      const current = latestDraftRef.current;
      const operations = current ? build(current) : null;
      return operations?.length ? applyMutation(operations, true) : null;
    });
  };
  const applyMutation = async (operations: AppStudioDraftOperation[], recordHistory: boolean, rerunTileIds?: string[]) => {
    const current = latestDraftRef.current;
    if (!current) return null;
    setBusy(true);
    setSavedMessage('Saving…');
    setError(null);
    try {
      const previous = current;
      const keepVisiblePreview = operations.every(keepsSettledPreview);
      const pageId = activePage?.id;
      const priorRun = pageId ? previewRunsByPage[pageId] : undefined;
      // Editing, adding or removing a tile reruns only that tile; the rest of
      // the page keeps its results. Page-wide edits still rerun everything.
      // A caller that knows which tiles an edit reaches (a filter offer applied
      // to one tile) says so; the rest of the page keeps its results.
      const plan = !keepVisiblePreview && pageId && canRerunTilesOnly(pageId)
        ? (rerunTileIds ? { rerunTileIds, dropTileIds: rerunTileIds } : incrementalPreviewPlan(operations, pageId))
        : undefined;
      const result = await api.patchAppBuild(current.id, current.revision, operations, current.proposalHash);
      latestDraftRef.current = result.draft;
      setDraft(result.draft);
      setAutopilotReview(null);
      if (plan && pageId && priorRun) {
        const dropped = new Set(plan.dropTileIds);
        const kept = new Set(priorRun.tiles.map((tile) => tile.tileId).filter((tileId) => !dropped.has(tileId)));
        const page = result.draft.pages.find((candidate) => candidate.id === pageId);
        // Any data tile without a current result reruns, which also recovers a
        // tile whose earlier bounded run was superseded.
        const rerun = (page?.layout.items ?? []).filter((item) => isDataTile(item) && !kept.has(item.i)).map((item) => item.i);
        previewSequenceRef.current += 1;
        setPreviewing(false);
        setPreviewRunsByPage((current) => {
          const run = current[pageId];
          if (!run) return current;
          return { ...current, [pageId]: { ...run, partial: true, facts: [], tiles: run.tiles.filter((tile) => kept.has(tile.tileId)) } };
        });
        setSavedDatasetReviewDrafts((current) => Object.fromEntries(Object.entries(current).filter(([key]) => !dropped.has(key.slice(pageId.length + 1)))));
        if (rerun.length) void runPreviewForDraft(result.draft, pageId, undefined, undefined, { affectedTileIds: rerun, edit: true });
      } else if (!keepVisiblePreview) {
        previewSequenceRef.current += 1;
        setPreviewRunsByPage({});
        setPreviewHierarchyDrillsByPage({});
        setFilterOptionsByPage({});
        setSavedDatasetReviewDrafts({});
        setPreviewing(false);
      }
      if (recordHistory) {
        setUndoStack((items) => [...items.slice(-29), previous]);
        setRedoStack([]);
      }
      setSavedMessage(draftStatusWords({ published: Boolean(latestDraftRef.current?.baseApp), saved: true }));
      saveGate.clearFailure();
      return result.draft;
    } catch (cause) {
      setSavedMessage('Save failed');
      setError(messageOf(cause));
      saveGate.recordFailure({ message: messageOf(cause), retry: () => enqueueDraftWork(() => applyMutation(operations, recordHistory, rerunTileIds)) });
      return null;
    } finally {
      setBusy(false);
    }
  };

  /**
   * Saving a reusable block is intentionally not an App mutation. The route
   * receives only the current tile identity and optimistic guards; it reloads
   * current governed execution evidence on the server before creating a
   * separate review draft.
   */
  const saveDatasetTileAsReusableBlock = async (
    page: AppStudioBuildDraft['pages'][number],
    tile: AppStudioBuildDraft['pages'][number]['layout']['items'][number],
  ) => {
    if (!draft || !tile.query) return;
    const run = previewRunsByPage[page.id];
    const runTile = run?.tiles.find((candidate) => candidate.tileId === tile.i);
    if (!run || !runTile || runTile.status !== 'ok' || !isCurrentDatasetTileEvidence(tile, runTile)) {
      setError('Run the current tile before saving it as a reusable review draft.');
      return;
    }
    setSavingDatasetTileId(tile.i);
    setError(null);
    try {
      const result = await api.saveDatasetTileAsBlock(draft.id, page.id, tile.i, {
        runId: run.runId,
        expectedRevision: draft.revision,
        expectedProposalHash: draft.proposalHash,
        name: tile.title?.trim() || undefined,
        domain: page.metadata.domain || undefined,
      });
      if (!result.ok) {
        setError(`${result.code}: ${result.error}`);
        setSavedMessage('Reusable saved query was not saved');
        return;
      }
      setSavedDatasetReviewDrafts((current) => ({ ...current, [`${page.id}:${tile.i}`]: result }));
      setSavedMessage(`Reusable review draft saved at ${result.path}`);
    } catch (cause) {
      setError(messageOf(cause));
      setSavedMessage('Reusable saved query was not saved');
    } finally {
      setSavingDatasetTileId((current) => current === tile.i ? null : current);
    }
  };

  /**
   * Replacement is deliberately not an ordinary patch: the server reruns the
   * saved block and current Dataset statement inside one read scope, then
   * writes the review-required App mutation atomically.
   */
  const replaceDatasetTileWithSavedBlock = async (
    page: AppStudioBuildDraft['pages'][number],
    tile: AppStudioBuildDraft['pages'][number]['layout']['items'][number],
  ) => {
    if (!draft || !tile.query) return;
    const saved = savedDatasetReviewDrafts[`${page.id}:${tile.i}`];
    const run = previewRunsByPage[page.id];
    const runTile = run?.tiles.find((candidate) => candidate.tileId === tile.i);
    if (!saved?.replacementEligible) {
      setError('Save a current representable tile as a review draft before replacing it.');
      return;
    }
    if (!run || !runTile || runTile.status !== 'ok' || !isCurrentDatasetTileEvidence(tile, runTile)) {
      setError('Run the current tile before replacing it with a review draft.');
      return;
    }
    setReplacingDatasetTileId(tile.i);
    setError(null);
    try {
      const result = await api.replaceDatasetTileWithBlock(draft.id, page.id, tile.i, {
        runId: run.runId,
        expectedRevision: draft.revision,
        expectedProposalHash: draft.proposalHash,
        blockPath: saved.path,
        // The button is explicit about changing the source policy. The server
        // remains the authority for whether this acknowledgement is needed.
        enableReviewRequired: true,
      });
      if (!result.ok) {
        setError(`${result.code}: ${result.error}`);
        setSavedMessage('Tile was not replaced');
        return;
      }
      setUndoStack((items) => [...items.slice(-29), draft]);
      setRedoStack([]);
      setDraft(result.draft);
      previewSequenceRef.current += 1;
      setPreviewRunsByPage({});
      setPreviewHierarchyDrillsByPage({});
      setFilterOptionsByPage({});
      setSavedDatasetReviewDrafts({});
      setSavedMessage('Replaced with the review draft · its results match');
    } catch (cause) {
      setError(messageOf(cause));
      setSavedMessage('Tile was not replaced');
    } finally {
      setReplacingDatasetTileId((current) => current === tile.i ? null : current);
    }
  };

  /**
   * Legacy semantic conversion is a two-step review flow. The first call is
   * non-mutating; the server returns a short-lived proposal only after it
   * proves the two governed paths in one current read scope.
   */
  const previewLegacySemanticConversion = async (
    page: AppStudioBuildDraft['pages'][number],
    tile: AppStudioBuildDraft['pages'][number]['layout']['items'][number],
  ) => {
    if (!draft || !tile.semantic || tile.query) return;
    setPreviewingSemanticConversionTileId(tile.i);
    setError(null);
    try {
      const result = await api.previewSemanticTileConversion(draft.id, page.id, tile.i, {
        expectedRevision: draft.revision,
        expectedProposalHash: draft.proposalHash,
      });
      if (!result.ok) {
        setError(`${result.code}: ${result.error}`);
        setSavedMessage('Conversion was not previewed');
        return;
      }
      setSemanticTileConversionPreviews((current) => ({ ...current, [`${page.id}:${tile.i}`]: result }));
      setSavedMessage('Conversion is ready for review · the App is unchanged');
    } catch (cause) {
      setError(messageOf(cause));
      setSavedMessage('Conversion was not previewed');
    } finally {
      setPreviewingSemanticConversionTileId((current) => current === tile.i ? null : current);
    }
  };

  /** Acceptance reruns proof under current authority before this local draft changes. */
  const acceptLegacySemanticConversion = async (
    page: AppStudioBuildDraft['pages'][number],
    tile: AppStudioBuildDraft['pages'][number]['layout']['items'][number],
  ) => {
    if (!draft || !tile.semantic || tile.query) return;
    const preview = semanticTileConversionPreviews[`${page.id}:${tile.i}`];
    if (!preview) {
      setError('Preview the current legacy semantic tile before applying this conversion.');
      return;
    }
    setAcceptingSemanticConversionTileId(tile.i);
    setError(null);
    try {
      const result = await api.acceptSemanticTileConversion(draft.id, page.id, tile.i, preview.proposalId, {
        expectedRevision: draft.revision,
        expectedProposalHash: draft.proposalHash,
      });
      if (!result.ok) {
        setError(`${result.code}: ${result.error}`);
        setSavedMessage('Conversion was not applied');
        return;
      }
      setUndoStack((items) => [...items.slice(-29), draft]);
      setRedoStack([]);
      setDraft(result.draft);
      previewSequenceRef.current += 1;
      setPreviewRunsByPage({});
      setPreviewHierarchyDrillsByPage({});
      setFilterOptionsByPage({});
      setSavedDatasetReviewDrafts({});
      setSemanticTileConversionPreviews({});
      setSavedMessage('Converted to a field query · its results match');
    } catch (cause) {
      setError(messageOf(cause));
      setSavedMessage('Conversion was not applied');
    } finally {
      setAcceptingSemanticConversionTileId((current) => current === tile.i ? null : current);
    }
  };

  /** The universal AgentRun artifact is an explicit review boundary. */
  const applyAutopilotChange = async () => {
    if (!draft || !autopilotReview) return;
    setCopilotRunning(true);
    setError(null);
    try {
      const previous = draft;
      const result = await api.applyAppAutopilotChange(autopilotReview.runId, autopilotReview.id, {
        expectedRevision: draft.revision,
        expectedProposalHash: draft.proposalHash,
        proposalHash: autopilotReview.proposalHash,
      });
      // A query change invalidates the complete draft's settled-preview and
      // preflight authority. Do not leave another page's old result looking
      // current after the server has cleared its draft receipts.
      previewSequenceRef.current += 1;
      setPreviewRunsByPage({});
      setPreviewAppScopedFilterValues({});
      setPreviewVariablesByPage({});
      setPreviewHierarchyDrillsByPage({});
      setPreviewCrossFiltersByPage({});
      setFilterOptionsByPage({});
      setPreviewing(false);
      setDraft(result.draft);
      setName(result.draft.name);
      setUndoStack((items) => [...items.slice(-29), previous]);
      setRedoStack([]);
      setSelectedTileId(autopilotReview.tileId);
      setAutopilotReview(null);
      setSavedMessage(`${result.deduped ? 'AI tile change was already applied locally' : 'AI tile change applied locally'} · run a fresh preview before publishing`);
    } catch (cause) {
      setError(messageOf(cause));
      setSavedMessage('AI tile change needs a fresh review or preview');
    } finally {
      setCopilotRunning(false);
    }
  };

  const applyProposal = async () => {
    if (!proposal || !draft) return;
    setBusy(true);
    setError(null);
    setSavedMessage('Composing App…');
    try {
      const previous = draft;
      const result = await api.composeAppBuild(draft.id, appStudioAiComposeRequest(draft, proposal.id, selectedProposalSourceIds, skippedProposalTileIds));
      const next = result.draft;
      setDraft(next);
      setAiDataFlow(false);
      setUndoStack((items) => [...items.slice(-29), previous]);
      setRedoStack([]);
      setPreviewRunsByPage({});
      setFilterOptionsByPage({});
      setProposal(null);
      setName(next.name);
      const generatedPage = next.pages.find((page) => page.id === proposal.targetPageId) ?? next.pages[0];
      setActivePageId(generatedPage?.id ?? activePageId);
      if (generatedPage && pageHasDataTiles(generatedPage)) {
        setSavedMessage('App generated · loading data…');
        await runPreviewForDraft(next, generatedPage.id);
      }
    } catch (cause) {
      setSavedMessage('Compose failed');
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  };

  const undo = async () => {
    if (!draft || undoStack.length === 0) return;
    const target = undoStack[undoStack.length - 1];
    const current = draft;
    const next = await mutate(restoreOperations(current, target), false);
    if (!next) return;
    setUndoStack((items) => items.slice(0, -1));
    setRedoStack((items) => [...items, current]);
  };

  const redo = async () => {
    if (!draft || redoStack.length === 0) return;
    const target = redoStack[redoStack.length - 1];
    const current = draft;
    const next = await mutate(restoreOperations(current, target), false);
    if (!next) return;
    setRedoStack((items) => items.slice(0, -1));
    setUndoStack((items) => [...items, current]);
  };

  const addPage = async () => {
    if (!draft) return;
    const index = draft.pages.length + 1;
    const id = `page-${index}`;
    const page: AppStudioBuildDraft['pages'][number] = {
      // The public `upsert_page` reducer owns App-filter inheritance. It
      // promotes this new page to v3 only when a Dataset-bound App control
      // must retain its explicit empty mapping; Studio never copies bindings
      // or decides compatibility in the browser.
      version: 2,
      id,
      metadata: {
        title: `Page ${index}`,
        description: 'Responsive analytical page',
        domain: draft.pages[0]?.metadata.domain,
        audience: draft.frame.audience,
        visibility: 'private',
        lifecycle: 'draft',
      },
      layout: {
        kind: 'grid', cols: 12, rowHeight: 80, items: [],
        responsive: {
          wide: { kind: 'grid', cols: 12, rowHeight: 80, items: [] },
          medium: { kind: 'grid', cols: 6, rowHeight: 80, items: [] },
          narrow: { kind: 'grid', cols: 1, rowHeight: 80, items: [] },
        },
      },
    };
    const next = await mutate([{ type: 'upsert_page', page }]);
    if (next) setActivePageId(id);
  };

  /**
   * Source authoring is intentionally separate from adding a field tile. The
   * dialog only accepts a current block Dataset catalog row; semantic models
   * remain provider-owned and cannot be relabelled as a DQL source patch.
   */
  const openDatasetAuthoring = (source: AppBlockRecommendation) => {
    if (!datasetSourceAuthoringModel(source)) {
      setError(source.capabilities?.dataset?.kind === 'semantic'
        ? 'These Metrics are owned by their semantic model. Update the semantic model, then refresh App sources.'
        : 'Refresh this source before authoring its field definition.');
      return;
    }
    setDatasetAuthoringProposal(null);
    setDatasetAuthoringSource(source);
    setError(null);
  };

  const previewDatasetAuthoringChange = async (change: DatasetAuthoringChange) => {
    if (!draft || !datasetAuthoringSource) return;
    setBusy(true);
    setError(null);
    setSavedMessage('Preparing reviewed field definition…');
    try {
      const proposal = await api.createContextProposal({
        origin: 'manual',
        operations: [{
          id: `dataset-change-${crypto.randomUUID()}`,
          kind: 'dataset_change',
          change,
          evidence: [
            `App Studio source ${datasetAuthoringSource.sourceId ?? datasetAuthoringSource.id}`,
            `Data source version ${datasetAuthoringSource.sourceRevision ?? datasetAuthoringSource.fingerprint}`,
          ],
        }],
      });
      setDatasetAuthoringSource(null);
      setDatasetAuthoringProposal(proposal);
      setSavedMessage('Review the exact field definition change');
    } catch (cause) {
      setSavedMessage('Field definition needs attention');
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  };

  const finishDatasetAuthoringProposal = (proposal: ContextAuthoringProposalV1) => {
    setDatasetAuthoringProposal(null);
    // Source acceptance writes only the DQL definition. Existing App bindings
    // remain revision-pinned until the author deliberately refreshes them.
    setSelectedSource(null);
    setCatalogRefreshNonce((current) => current + 1);
    setSavedMessage(proposal.status === 'committed'
      ? 'Field definition saved; it is not certified yet. Refresh this data to use it.'
      : 'Field proposal closed without changing this App’s data.');
    setPanel('sources');
    setPanelOpen(true);
  };

  /**
   * Refresh is a second, deliberate operation after a reviewed source change.
   * It always resolves the current catalog immediately, so the same action is
   * available after a browser or CLI restart rather than depending on a
   * transient "just accepted" proposal state.
   */
  /** The data's name as the author knows it: "Rerun Cert Probe", never its file or id. */
  const sourceDisplayName = (sourceId: string): string => {
    const item = knownSourceItems[sourceId] ?? catalog.find((candidate) => (candidate.sourceId ?? candidate.id) === sourceId);
    if (item?.name) return humanize(item.name);
    const stored = latestDraftRef.current?.sources.find((source) => source.id === sourceId);
    const fileName = stored?.sourceRef?.split('/').pop()?.replace(/\.[a-z]+$/i, '');
    return fileName ? humanize(fileName) : 'this data';
  };
  const showSourceSwitchProblem = (sourceId: string, technical: string, after: 'certified' | 'refresh') => {
    const message = sourceSwitchWords(sourceDisplayName(sourceId), after);
    setSourceSwitchProblem({ sourceId, message, technical, after });
    setSavedMessage('Data still needs attention');
    setError(message);
  };

  const refreshDatasetBinding = async (sourceId: string, enableReviewPreview = false) => {
    if (!draft) return;
    setBusy(true);
    setError(null);
    setSavedMessage('Checking the current field definition…');
    try {
      const result = await runDatasetSourceRebindAction({
        draft,
        sourceId,
        enableReviewPreview,
        resolveCandidates: (draftId, sourceIds, options) => api.resolveAppSourceCandidates(draftId, sourceIds, options),
        patchDraft: (draftId, expectedRevision, operations, expectedProposalHash) => (
          api.patchAppBuild(draftId, expectedRevision, operations, expectedProposalHash)
        ),
        onPreviewInvalidated: () => {
          previewSequenceRef.current += 1;
          setPreviewRunsByPage({});
          setFilterOptionsByPage({});
          setPreviewing(false);
        },
      });
      if (!result.ok) {
        if (result.code === 'REVIEW_POLICY_REQUIRED') {
          const title = catalog.find((item) => (item.sourceId ?? item.id) === sourceId)?.name
            ?? draft.sources.find((source) => source.id === sourceId)?.sourceRef
            ?? sourceId;
          setDatasetRebindPrompt({ sourceId, title });
          setSavedMessage('Review policy choice required');
        } else {
          showSourceSwitchProblem(sourceId, result.error, 'refresh');
        }
        return;
      }
      const previous = draft;
      setDraft(result.draft);
      setUndoStack((items) => [...items.slice(-29), previous]);
      setRedoStack([]);
      setPublishIssues([]);
      setDatasetRebindPrompt(null);
      setCatalogRefreshNonce((current) => current + 1);
      setSavedMessage(result.plan.requiresReviewPolicy
        ? 'Data refreshed for local review preview · Project publication remains blocked'
        : 'Data refreshed · run a current preview');
    } catch (cause) {
      setSavedMessage('Data refresh failed');
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  };

  const datasetLinkProposal = (page: AppStudioBuildDraft['pages'][number], tile: AppStudioBuildDraft['pages'][number]['layout']['items'][number]) => (
    busy || previewing ? undefined : proposeDatasetCrossFilterLinks({
      page,
      tile,
      descriptorFor: (binding) => draft?.sources.find((source) => source.id === binding.sourceId && source.sourceRevision === binding.sourceRevision)?.capabilities?.dataset,
    })
  );
  // One click saves the proposed mappings as ordinary page interactions; the
  // author can inspect or remove each one in the tile's Interactions panel.
  const linkDatasetTileField = (tile: AppStudioBuildDraft['pages'][number]['layout']['items'][number]) => {
    if (!activePage) return;
    const proposal = datasetLinkProposal(activePage, tile);
    if (!proposal) return;
    const existing = activePage.interactions?.crossFilter?.mappings ?? [];
    void mutate([{
      type: 'set_interactions',
      pageId: activePage.id,
      interactions: {
        ...(activePage.interactions ?? {}),
        crossFilter: { ...(activePage.interactions?.crossFilter ?? {}), mappings: [...existing, ...proposal.mappings] },
      },
    }]);
  };

  /**
   * Connect one source to the App (the Data step and "+ Add data"). The
   * current catalog record is resolved first, then saved with the existing
   * `upsert_source` operation. Certified or not, data is added the same way
   * (T3: no per-App data rule).
   */
  const addDataSource = async (sourceId: string, options: { allowReview: boolean; refresh?: boolean }): Promise<boolean> => (
    (await addDataSourceResolved(sourceId, options)).ok
  );

  /** addDataSource, with the catalog record it added (a tile is placed from it). */
  const addDataSourceResolved = async (sourceId: string, options: { allowReview: boolean; refresh?: boolean }): Promise<{ ok: boolean; candidate?: AppBlockRecommendation }> => {
    const current = latestDraftRef.current;
    if (!current) return { ok: false };
    setError(null);
    try {
      let resolved = await api.resolveAppSourceCandidates(current.id, [sourceId], { includeReviewRequired: true });
      let candidate = resolved.items.find((item) => (item.sourceId ?? item.id) === sourceId);
      // A saved query comes with its result's fields (design D1). When they
      // can't be read it is still added, and shows as it is.
      if (candidate && datasetTilesEnabled && savedQueryNeedsFields(candidate)) {
        const fields = await api.readSavedQueryFields(sourceId);
        if (fields.ok && fields.read) {
          resolved = await api.resolveAppSourceCandidates(current.id, [sourceId], { includeReviewRequired: true });
          candidate = resolved.items.find((item) => (item.sourceId ?? item.id) === sourceId) ?? candidate;
        } else if (!fields.ok) {
          setSavedQueryFieldReads((reads) => ({ ...reads, [sourceId]: { state: 'failed', error: fields.error ?? 'ZLens could not read its columns.' } }));
        }
      }
      const plan = planAddDataSource(current, candidate, options);
      if (!plan.ok) {
        setError(plan.error);
        return { ok: false };
      }
      const next = await mutate(plan.operations);
      if (!next) return { ok: false };
      if (candidate) setKnownSourceItems((items) => ({ ...items, [sourceId]: candidate }));
      setSavedMessage(options.refresh
        ? `${candidate ? humanize(candidate.name) : 'Data'} fields are ready`
        : `${candidate ? humanize(candidate.name) : 'Data'} added to this App`);
      if (stage === 'canvas' && candidate) setChosenDatasetKey(candidate.id);
      return { ok: true, ...(candidate ? { candidate } : {}) };
    } catch (cause) {
      setError(messageOf(cause));
      return { ok: false };
    }
  };

  /** A table tile for data in the App, on the open page (Add data opened from the "No data tiles" warning, gap 4). */
  const placeTableTile = async (candidate: AppBlockRecommendation, query?: TileQuery): Promise<boolean> => {
    const placed = await addComponent('table', candidate, query);
    if (placed) addDataTilesPlacedRef.current += 1;
    return placed;
  };

  /** Add data from the "No data tiles" warning: the data is added, then its table tile is placed (gap 4). */
  const addDataAndTile = async (sourceId: string, options: { allowReview: boolean }): Promise<boolean> => {
    const outcome = await addDataWithTile(sourceId, options, { add: addDataSourceResolved, placeTable: placeTableTile });
    if (outcome.problem) setError(outcome.problem);
    return outcome.added;
  };

  /** "Add a tile" for data already in the App that no tile uses (gap 4: the run's saved query was added, with no tile). */
  const addTileForSource = async (sourceId: string): Promise<boolean> => {
    const current = latestDraftRef.current;
    if (!current) return false;
    try {
      const known = knownSourceItems[sourceId] ?? catalog.find((item) => (item.sourceId ?? item.id) === sourceId);
      const candidate = known ?? (await api.resolveAppSourceCandidates(current.id, [sourceId], { includeReviewRequired: true }))
        .items.find((item) => (item.sourceId ?? item.id) === sourceId);
      if (!candidate) {
        setError('This data is no longer in the project. Remove it, then add data again.');
        return false;
      }
      const outcome = await placeDataTableTile(candidate, placeTableTile);
      if (outcome.problem) setError(outcome.problem);
      return outcome.placed;
    } catch (cause) {
      setError(messageOf(cause));
      return false;
    }
  };

  /** Close Add data. Opened from the "No data tiles" warning and a tile was placed: Review and publish opens again. */
  const closeAddData = () => {
    setAddDataOpen(false);
    const back = reviewAgainAfterAddData(addDataPlacesTiles, addDataTilesPlacedRef.current);
    setAddDataPlacesTiles(false);
    addDataTilesPlacedRef.current = 0;
    if (back) void publishFromToolbarRef.current();
  };

  /**
   * A saved query got fields (design D1): it is a Dataset now. The catalog
   * reloads; when the saved query is already this App's data, its copy in
   * the App is replaced with the new one so the Data pane shows its fields.
   */
  const savedQueryFieldsAdded = async (sourceId: string, status: 'checked' | 'review' | 'draft') => {
    setSavedQueryFields(null);
    setCatalogRefreshNonce((current) => current + 1);
    const current = latestDraftRef.current;
    const inApp = Boolean(current?.sources.some((source) => source.id === sourceId));
    if (inApp && !(await addDataSource(sourceId, { allowReview: false }))) return;
    setSavedMessage(status === 'checked'
      ? 'Row-level now · checked, not certified yet'
      : 'Row-level now · not certified yet');
  };

  /**
   * Data was certified on purpose (design Q1: "I vouch for this — certify",
   * from the publish check or a Data list ⋯ menu). Certifying writes a new
   * revision of its file, so the App's copy and the tiles that use it are
   * refreshed to that revision. When the publish check is open, its pages
   * run again so the check can say "Ready to publish".
   */
  const afterDataCertified = async (sourceId: string) => {
    setCertifyReview(null);
    setCatalogRefreshNonce((value) => value + 1);
    const current = latestDraftRef.current;
    if (!current) return;
    // Tiles made from its fields, and a forecast or "why" made from one of
    // them, refresh together, each as its kind needs (B12).
    const usedByTiles = current.pages.some((page) => page.layout.items.some((tile) => tile.sourceId === sourceId
      && Boolean(tile.query || tile.forecast || tile.driver)));
    if (!usedByTiles) {
      const source = current.sources.find((candidate) => candidate.id === sourceId);
      const shownAsItIs = current.pages.some((page) => page.layout.items.some((tile) => !tile.query && tile.sourceId === sourceId));
      if (source && shownAsItIs) {
        // A saved query shown as it is (T4): its copy and its tiles move to the certified revision,
        // and its open review tasks are done: certifying was the review.
        try {
          const resolved = await api.resolveAppSourceCandidates(current.id, [sourceId]);
          const operations: AppStudioDraftOperation[] = [
            ...certifiedBlockOperations(current, [source], new Map(resolved.items.map((item) => [item.id, item]))),
            ...current.reviewTasks
              .filter((task) => task.status === 'open' && task.sourceId === sourceId)
              .map((task) => ({ type: 'remove_review_task' as const, taskId: task.id })),
          ];
          if (operations.length) await mutate(operations);
        } catch (cause) {
          setError(messageOf(cause));
          return;
        }
      } else if (source) {
        await addDataSource(sourceId, { allowReview: false, refresh: true });
      }
      setSavedMessage('Certified');
      const latest = latestDraftRef.current;
      if (!latest || !publishReviewOpenRef.current) return;
      setPublishIssues([]);
      let refreshed = latest;
      for (const page of refreshed.pages.filter((candidate) => pageHasDataTiles(candidate))) {
        const recorded = await runPreviewForDraft(refreshed, page.id, previewVariablesForPage(page), undefined, { refresh: true });
        if (!recorded) return;
        refreshed = recorded;
      }
      await publish(false, refreshed);
      return;
    }
    setBusy(true);
    setError(null);
    let next: AppStudioBuildDraft | null = null;
    try {
      const result = await runDatasetSourceRebindAction({
        draft: current,
        sourceId,
        resolveCandidates: (draftId, sourceIds, options) => api.resolveAppSourceCandidates(draftId, sourceIds, options),
        patchDraft: (draftId, expectedRevision, operations, expectedProposalHash) => api.patchAppBuild(draftId, expectedRevision, operations, expectedProposalHash),
        onPreviewInvalidated: () => {
          previewSequenceRef.current += 1;
          setPreviewRunsByPage({});
          setFilterOptionsByPage({});
          setPreviewing(false);
        },
      });
      if (!result.ok) {
        showSourceSwitchProblem(sourceId, result.error, 'certified');
        return;
      }
      next = result.draft;
      // Its review tasks ("… must be certified …") are done: certifying was the review.
      const doneTasks = next.reviewTasks.filter((task) => task.status === 'open' && task.sourceId === sourceId);
      if (doneTasks.length) {
        next = (await api.patchAppBuild(next.id, next.revision, doneTasks.map((task) => ({ type: 'remove_review_task' as const, taskId: task.id })), next.proposalHash)).draft;
      }
      latestDraftRef.current = next;
      setDraft(next);
      setUndoStack((items) => [...items.slice(-29), current]);
      setRedoStack([]);
      setPublishIssues([]);
      setSavedMessage('Certified · running the page again');
    } catch (cause) {
      setError(messageOf(cause));
      return;
    } finally {
      setBusy(false);
    }
    if (!next || !publishReviewOpenRef.current) return;
    let refreshed = next;
    for (const page of refreshed.pages.filter((candidate) => pageHasDataTiles(candidate))) {
      const recorded = await runPreviewForDraft(refreshed, page.id, previewVariablesForPage(page), undefined, { refresh: true });
      if (!recorded) return;
      refreshed = recorded;
    }
    await publish(false, refreshed);
  };

  /** Open a saved query in Block Studio, where saved queries certify (design Q1). */
  const openSavedQueryInBlockStudio = (path: string) => {
    setCertifyReview(null);
    setPublishReviewOpen(false);
    const file = { name: path.split('/').pop() ?? path, path, type: 'block' as const, folder: 'blocks' };
    dispatchNotebook({ type: 'FILE_ADDED', file });
    void api.openBlockStudio(path).then((payload) => dispatchNotebook({ type: 'OPEN_BLOCK_STUDIO', file, payload }));
  };

  /**
   * A saved query in this App without fields yet (an App made before design
   * D1, or a fresh checkout): read its result columns, then refresh the App's
   * copy so the Data pane shows them. A failure leaves it usable as it is.
   */
  const readSavedQueryFieldsIntoApp = async (item: AppBlockRecommendation) => {
    const sourceId = item.sourceId ?? item.id;
    setSavedQueryFieldReads((reads) => ({ ...reads, [sourceId]: { state: 'reading' } }));
    const response = await api.readSavedQueryFields(sourceId);
    if (!response.ok) {
      setSavedQueryFieldReads((reads) => ({ ...reads, [sourceId]: { state: 'failed', error: response.error ?? 'ZLens could not read its columns.' } }));
      return;
    }
    const inApp = Boolean(latestDraftRef.current?.sources.some((source) => source.id === sourceId));
    if (inApp) await addDataSource(sourceId, { allowReview: false, refresh: true });
    setCatalogRefreshNonce((current) => current + 1);
    setSavedQueryFieldReads((reads) => {
      const next = { ...reads };
      delete next[sourceId];
      return next;
    });
  };

  const removeDataSource = async (sourceId: string) => {
    const current = latestDraftRef.current;
    if (!current) return;
    const next = await mutate(planRemoveDataSource(current, sourceId));
    if (!next) return;
    setChosenDatasetKey((key) => key === sourceId ? null : key);
    setSelectedTileId((tileId) => tileId && next.pages.some((page) => page.layout.items.some((tile) => tile.i === tileId)) ? tileId : null);
    setSavedMessage('Data removed from this App · Undo is available');
  };

  const addComponent = async (
    kind: 'heading' | 'text' | 'kpi' | 'chart' | 'table',
    sourceOverride?: AppBlockRecommendation | null,
    datasetQuery?: TileQuery,
    datasetTitle?: string,
    /** Visualization the author already saw while building the tile. */
    datasetVisualization?: AppStudioBuildDraft['pages'][number]['layout']['items'][number]['viz']['type'],
    /** The shelves the author built the tile on (RFC 0009). */
    datasetEncoding?: DashboardVizEncoding,
    /** How the tile was made; a tile built from field clicks is not left selected. */
    origin: StudioAddOrigin = 'source',
  ): Promise<boolean> => {
    if (!draft || !activePage) return false;
    const source = kind === 'heading' || kind === 'text'
      ? null
      : sourceOverride === undefined ? selectedSource : sourceOverride;
    if (kind !== 'heading' && kind !== 'text' && !source) {
      setPanel('sources');
      setPanelOpen(true);
      setError('Choose a table, Metrics or a saved query, then use Add to page.');
      return false;
    }
    if (source) {
      const sourceId = source.sourceId ?? source.id;
      const view = componentKindLabel(kind as 'kpi' | 'chart' | 'table');
      setSelectedSource(source);
      if (sourceFeedbackTimerRef.current !== null) window.clearTimeout(sourceFeedbackTimerRef.current);
      setSourceFeedback({ sourceId, status: 'adding', view, pageTitle: activePage.metadata.title });
      setBusy(true);
      setSavedMessage('Composing source…');
      setError(null);
      try {
        // Saved in turn after any queued edit, from the newest draft (round 3),
        // so an add never races a field click that is still saving.
        const composedAdd = await enqueueDraftWork(async () => {
          const previous = latestDraftRef.current ?? draft;
          let result = await api.composeAppBuild(previous.id, {
            mode: 'manual',
            expectedRevision: previous.revision,
            expectedProposalHash: previous.proposalHash,
            selections: [{
              sourceId,
              pageId: activePage.id,
              view: kind as 'kpi' | 'chart' | 'table',
              ...(datasetQuery ? { query: datasetQuery } : {}),
              ...(datasetTitle?.trim() ? { title: datasetTitle.trim() } : {}),
            }],
          });
          const addedTileId = result.tileIds[0];
          const composedPage = result.draft.pages.find((page) => page.id === activePage.id);
          const addedTile = composedPage?.layout.items.find((item) => item.i === addedTileId);
          const followUp: AppStudioDraftOperation[] = [];
          if (addedTile && ((datasetVisualization && addedTile.viz.type !== datasetVisualization) || datasetEncoding)) {
            // Keep the chart the author built (a date reads as a line), on the
            // shelves they built it on.
            followUp.push({ type: 'update_tile', pageId: activePage.id, tileId: addedTile.i, patch: { viz: {
              ...addedTile.viz,
              ...(datasetVisualization ? { type: datasetVisualization } : {}),
              ...(datasetEncoding && addedTile.query && !addedTile.query.detail ? { encoding: datasetEncoding } : {}),
            } } });
          }
          if (composedPage && addedTile) {
            // The new tile fills the first gap it fits instead of going under the page.
            const others = settleGridLayout(composedPage.layout.items.filter((item) => item.i !== addedTile.i), CANVAS_COLUMNS);
            const spot = firstFreeGridCell(others, addedTile.w, addedTile.h, CANVAS_COLUMNS);
            if (spot.y < addedTile.y || (spot.y === addedTile.y && spot.x !== addedTile.x)) {
              followUp.push({ type: 'update_tile', pageId: activePage.id, tileId: addedTile.i, patch: { x: spot.x, y: spot.y } });
            }
          }
          if (composedPage && addedTile) {
            // A page shown as a report or a custom layout shows the new tile
            // there too, at the end, so the author sees what they added.
            const shownAs = composedPage.narrative?.presentation;
            const tileNode: CanvasNode = { kind: 'element', tag: 'dql-tile', attrs: [['tile', addedTile.i]], children: [] };
            const layout = shownAs === 'canvas' && composedPage.canvas?.html ? checkCanvasHtml(composedPage.canvas.html) : null;
            if (composedPage.canvas && layout && layout.issues.length === 0) {
              followUp.push({ type: 'set_canvas', pageId: activePage.id, canvas: { ...composedPage.canvas, html: serializeCanvasNodes(insertCanvasNodes(parseCanvasHtml(layout.html), [tileNode]).nodes), generatedBy: 'author' } });
            }
            if (shownAs === 'story' && composedPage.narrative && !composedPage.narrative.blocks.some((block) => block.kind === 'tile' && block.tileId === addedTile.i)) {
              const taken = new Set(composedPage.narrative.blocks.map((block) => block.id));
              let n = composedPage.narrative.blocks.length + 1;
              while (taken.has(`b${n}`)) n += 1;
              followUp.push({ type: 'set_narrative', pageId: activePage.id, narrative: { ...composedPage.narrative, blocks: [...composedPage.narrative.blocks, { id: `b${n}`, kind: 'tile', tileId: addedTile.i }] } });
            }
          }
          // The tile is saved: from here on every save starts from this
          // revision, even if the follow-up below fails (V10 retest: the next
          // Remove said "This App changed in another tab").
          latestDraftRef.current = result.draft;
          setDraft(result.draft);
          if (followUp.length) {
            // Same undo step as the add.
            try {
              const patched = await api.patchAppBuild(result.draft.id, result.draft.revision, followUp, result.draft.proposalHash);
              result = { ...result, draft: patched.draft };
            } catch (cause) {
              // Added, but its chart, place or story spot was not saved: say
              // that, and never offer a retry that would add it twice.
              setUndoStack((items) => [...items.slice(-29), previous]);
              setRedoStack([]);
              throw new TileAddedFollowUpError(messageOf(cause));
            }
          }
          // The new tile is scrolled into view wherever it landed (round 3).
          if (addedTileId) revealTile(addedTileId);
          latestDraftRef.current = result.draft;
          setDraft(result.draft);
          setUndoStack((items) => [...items.slice(-29), previous]);
          setRedoStack([]);
          return { result, addedTileId };
        });
        const { result, addedTileId } = composedAdd;
        saveGate.clearFailure();
        // A tile built from field clicks leaves the selection alone: the author
        // may already be on the next tile.
        if (origin !== 'field_draft') setSelectedTileId(selectionAfterAdd(origin, result.tileIds[0]));
        if (addedTileId) setFilterOfferTiles((current) => new Set([...current, `${activePage.id}:${addedTileId}`]));
        setSourceFeedback({ sourceId, status: 'added', view, pageTitle: activePage.metadata.title });
        sourceFeedbackTimerRef.current = window.setTimeout(() => {
          setSourceFeedback((current) => current?.sourceId === sourceId ? null : current);
          sourceFeedbackTimerRef.current = null;
        }, 1800);
        setSavedMessage(`${kind === 'chart' ? 'Chart' : humanize(kind)} added · loading data…`);
        if (addedTileId && canRerunTilesOnly(activePage.id)) {
          // The rest of the page keeps its results; only the new tile runs.
          await runPreviewForDraft(result.draft, activePage.id, undefined, undefined, { affectedTileIds: [addedTileId], edit: true });
          return true;
        }
        previewSequenceRef.current += 1;
        setPreviewRunsByPage({});
        setFilterOptionsByPage({});
        await runPreviewForDraft(result.draft, activePage.id);
        return true;
      } catch (cause) {
        const message = messageOf(cause);
        if (cause instanceof TileAddedFollowUpError) {
          setSavedMessage(TILE_ADDED_FOLLOW_UP_FAILED);
          setError(`${TILE_ADDED_FOLLOW_UP_FAILED}: ${message}`);
          setSourceFeedback(null);
          return true;
        }
        setSavedMessage('Compose failed');
        setSourceFeedback({ sourceId, status: 'error', view, pageTitle: activePage.metadata.title, message });
        setError(message);
        saveGate.recordFailure({ message, retry: () => addComponent(kind, source, datasetQuery, datasetTitle, datasetVisualization, datasetEncoding, origin) });
        return false;
      } finally {
        setBusy(false);
      }
    }
    if (kind !== 'heading' && kind !== 'text') return false;
    const tileId = `${kind}-${Date.now().toString(36)}`;
    const width = 12;
    const height = kind === 'heading' ? 1 : 2;
    const nextY = activePage.layout.items.reduce((max, item) => Math.max(max, item.y + item.h), 0);
    const tile: AppStudioBuildDraft['pages'][number]['layout']['items'][number] = {
      i: tileId,
      x: 0,
      y: nextY,
      w: width,
      h: height,
      title: kind === 'heading' ? 'Section heading' : 'Narrative',
      text: { markdown: kind === 'heading' ? '## New section' : 'Add context, interpretation, or guidance.' },
      sourceClass: 'narrative',
      viz: { type: kind === 'heading' ? 'heading' : 'text' },
      trustState: 'draft_ready',
      reviewStatus: 'draft_ready',
    };
    const operations: AppStudioDraftOperation[] = [{ type: 'add_tile', pageId: activePage.id, tile }];
    const next = await mutate(operations);
    if (next) {
      setSelectedTileId(tileId);
      setSavedMessage(`${humanize(kind)} added`);
    }
    return Boolean(next);
  };

  const arrangePage = async () => {
    if (!activePage || !draft) return;
    const items = flowGridLayout(collapseTemplateIntroductions(activePage.layout.items, draft.template), 12);
    const next = await mutate([{ type: 'set_layout', pageId: activePage.id, layout: { ...activePage.layout, items } }]);
    if (next) setSavedMessage('Page arranged · preview preserved');
  };

  /** The author accepted a new tile's filter offer: link that one tile, then refresh the page. */
  const applyTileFilterOffer = async (offer: StudioTileFilterOffer) => {
    const page = latestDraftRef.current?.pages.find((candidate) => candidate.id === offer.pageId);
    if (!page) return;
    const operations = tileFilterOfferOperations(page, offer);
    if (!operations.length) return;
    // Applying a filter to one new tile re-runs that tile only (round 3); the
    // rest of the page keeps its results instead of going back to skeletons.
    const onlyThisTile = offer.pageId === activePage?.id && canRerunTilesOnly(offer.pageId);
    const next = await mutate(operations, true, onlyThisTile ? [offer.tileId] : undefined);
    if (!next) return;
    const tileTitle = page.layout.items.find((tile) => tile.i === offer.tileId)?.title || humanize(offer.tileId);
    setSavedMessage(`${offer.filterLabel} filter now applies to ${tileTitle} · refreshing…`);
    if (onlyThisTile) return;
    await runPreviewForDraft(next, offer.pageId, previewVariablesByPage[offer.pageId] ?? {});
  };
  const pendingTileFilterOffers = (pageId: string, tileId: string): StudioTileFilterOffer[] => {
    if (!draft || !filterOfferTiles.has(`${pageId}:${tileId}`)) return [];
    return tileFilterOffers({ pages: draft.pages, pageId, tileId, catalog, runtimeFields: runtimeFilterFields, boundSources: draft.sources })
      .filter((offer) => !dismissedFilterOffers.has(`${pageId}:${tileId}:${offer.filterId}`));
  };

  const saveFilter = async (configuration: StudioFilterConfiguration) => {
    if (!draft || !activePage) return;
    const selected = new Set(configuration.selectedMappingKeys);
    // A date filter's hand-mapped date fields become that Dataset's binding.
    const mappings = filterTileMappingsForField(draft.pages, catalog, configuration.fieldId, runtimeFilterFields, draft.sources, studioFilterMappingOptions(configuration));
    if (!mappings.some((mapping) => mapping.supported)) {
      setError('This field is not available on a compatible tile.');
      return;
    }
    const operations: AppStudioDraftOperation[] = [];
    for (const page of draft.pages) {
      const pageMappings = mappings.filter((mapping) => mapping.pageId === page.id);
      const linkedMappings = pageMappings.filter((mapping) => mapping.supported && selected.has(mapping.key));
      const datasetMappings = pageMappings.filter((mapping) => (
        mapping.supported && Boolean(mapping.datasetId && mapping.datasetField)
      ));
      // An App-scoped control is one durable logical definition on every
      // page. A page that has no compatible Dataset still retains that
      // control without a made-up field binding, so the runtime can surface a
      // specific unmapped/excluded state instead of silently dropping the App
      // filter when a page or Dataset is added later.
      const shouldAddToPage = configuration.scope === 'app'
        || ((linkedMappings.length > 0 || datasetMappings.length > 0) && page.id === activePage.id);
      const existingFilter = (page.filters ?? []).some((filter) => filter.id === configuration.id);
      if (shouldAddToPage) {
        // A Dataset may back several field-query components. Preserve the
        // author's exact selection instead of collapsing it into a Dataset-
        // wide mapping, including an explicit empty selection.
        const datasetBindings = datasetFilterBindingsForSelection(datasetMappings, selected);
        operations.push({
          type: 'set_filter',
          pageId: page.id,
          filter: {
            id: configuration.id,
            label: configuration.label.trim() || humanize(configuration.fieldId),
            type: configuration.type,
            bindsTo: configuration.fieldId,
            field: { name: configuration.fieldId },
            required: configuration.required,
            multiple: configuration.type === 'multiselect',
            // A date-only control represents a calendar range. Persist the
            // browser's declared IANA zone so timestamp Dataset fields can
            // compile an exact start-inclusive/end-exclusive interval.
            // Single and relative dates follow the same rule (a whole day /
            // a resolved range), so they carry the zone too.
            ...(configuration.type === 'daterange' || configuration.type === 'date' || configuration.type === 'relative_date' ? {
              timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
            } : {}),
            // A page/app filter must still visit unmapped Dataset tiles so the
            // runtime can expose an explicit "not mapped" badge. Mapping is
            // carried by datasetBindings, never silently narrowed by scope.
            scope: configuration.scope === 'app' ? { app: true } : { page: page.id },
            // Preserve an explicit empty Dataset binding on an App-scoped
            // control. New/unmapped pages must surface an exclusion until an
            // author selects a source-qualified mapping.
            ...(configuration.scope === 'app' || Object.keys(datasetBindings).length ? { datasetBindings } : {}),
            optionSource: { mode: 'distinct_query', field: configuration.fieldId, limit: 100 },
          },
        });
      } else if (existingFilter) {
        operations.push({ type: 'remove_filter', pageId: page.id, filterId: configuration.id });
      }
      for (const tile of page.layout.items.filter((item) => item.block || item.semantic || item.draftAnalysis)) {
        const mapping = pageMappings.find((item) => item.tileId === tile.i);
        const currentBindings = tile.filterBindings ?? [];
        // "Applies" stores a link; "Does not apply" (unchecked, or a tile that
        // cannot take this field) stores an explicit exclusion so publishing
        // treats the tile as decided and readers see "Not filtered by …".
        const nextBindings = studioTileFilterBindings({
          tile,
          filterId: configuration.id,
          fieldId: configuration.fieldId,
          required: configuration.required,
          filterOnPage: shouldAddToPage,
          applies: Boolean(mapping?.supported && selected.has(mapping.key)),
          mapping,
        });
        if (JSON.stringify(nextBindings) !== JSON.stringify(currentBindings)) {
          operations.push({ type: 'update_tile', pageId: page.id, tileId: tile.i, patch: { filterBindings: nextBindings } });
        }
      }
    }
    const next = await mutate(operations);
    if (!next) return;
    setPreviewVariablesByPage((current) => Object.fromEntries(Object.entries(current).map(([pageId, variables]) => {
      if (next.pages.find((page) => page.id === pageId)?.filters?.some((filter) => filter.id === configuration.id)) return [pageId, variables];
      const { [configuration.id]: _removed, ...rest } = variables;
      return [pageId, rest];
    })));
    const nextPage = next.pages.find((page) => page.id === activePage.id);
    if (nextPage && pageHasDataTiles(nextPage)) {
      setSavedMessage(`${configuration.label.trim() || humanize(configuration.fieldId)} filter linked · refreshing ${linkedComponentCount(next, configuration.id)} tiles…`);
      await runPreviewForDraft(next, activePage.id, previewVariablesByPage[activePage.id] ?? {});
    } else {
      setSavedMessage(`${configuration.label.trim() || humanize(configuration.fieldId)} filter saved`);
    }
  };

  const removeFilter = async (filterId: string) => {
    if (!draft || !activePage) return;
    const operations: AppStudioDraftOperation[] = [];
    for (const page of draft.pages) {
      if ((page.filters ?? []).some((filter) => filter.id === filterId)) {
        operations.push({ type: 'remove_filter', pageId: page.id, filterId });
      }
      for (const tile of page.layout.items.filter((item) => item.filterBindings?.some((binding) => binding.filter === filterId))) {
        operations.push({
          type: 'update_tile',
          pageId: page.id,
          tileId: tile.i,
          patch: { filterBindings: (tile.filterBindings ?? []).filter((binding) => binding.filter !== filterId) },
        });
      }
    }
    const nextVariablesByPage = Object.fromEntries(Object.entries(previewVariablesByPage).map(([pageId, variables]) => {
      const { [filterId]: _removed, ...rest } = variables;
      return [pageId, rest];
    }));
    setPreviewVariablesByPage(nextVariablesByPage);
    setPreviewAppScopedFilterValues((current) => {
      if (!Object.prototype.hasOwnProperty.call(current, filterId)) return current;
      const { [filterId]: _removed, ...remaining } = current;
      return remaining;
    });
    setPreviewHierarchyDrillsByPage({});
    setFilterOptionsByPage((current) => Object.fromEntries(Object.entries(current).map(([pageId, options]) => {
      const { [filterId]: _removed, ...rest } = options;
      return [pageId, rest];
    })));
    const next = await mutate(operations);
    const nextPage = next?.pages.find((page) => page.id === activePage.id);
    if (next && nextPage && pageHasDataTiles(nextPage)) {
      setSavedMessage(`${humanize(filterId)} filter removed · refreshing linked tiles…`);
      await runPreviewForDraft(next, activePage.id, nextVariablesByPage[activePage.id] ?? {});
    } else if (next) {
      setSavedMessage(`${humanize(filterId)} filter removed`);
    }
  };

  const applyTemplate = async (nextTemplate: StudioTemplate) => {
    if (!draft || !activePage) return;
    const operations: AppStudioDraftOperation[] = [
      { type: 'set_template', template: nextTemplate },
      { type: 'upsert_page', page: studioTemplatePage(activePage, nextTemplate, draft.name) },
    ];
    await mutate(operations);
  };

  /** Save new tile positions from the canvas. The reducer settles them again, so the file matches. */
  const commitCanvasLayout = async (items: AppStudioBuildDraft['pages'][number]['layout']['items'], message: string) => {
    if (!activePage) return null;
    const positions = new Map(items.map((item) => [item.i, item]));
    const changed = activePage.layout.items.some((item) => {
      const next = positions.get(item.i);
      return next && (next.x !== item.x || next.y !== item.y || next.w !== item.w || next.h !== item.h);
    });
    if (!changed) return draft;
    const nextItems = activePage.layout.items.map((item) => {
      const next = positions.get(item.i);
      return next ? { ...item, x: next.x, y: next.y, w: next.w, h: next.h } : item;
    });
    const next = await mutate([{ type: 'set_layout', pageId: activePage.id, layout: { ...activePage.layout, items: nextItems } }]);
    if (next) setSavedMessage(message);
    return next;
  };

  const duplicateTile = async (tileId: string) => {
    if (!activePage) return;
    const source = visibleItems.find((item) => item.i === tileId) ?? activePage.layout.items.find((item) => item.i === tileId);
    if (!source) return;
    const copyId = copyTileId(activePage.layout.items, source.i);
    const copy = { ...source, i: copyId, title: source.title ? `${source.title} (copy)` : source.title };
    const placed = placeGridCopy(breakpoint === 'wide' ? visibleItems : settleGridLayout(activePage.layout.items, CANVAS_COLUMNS), source, copy, CANVAS_COLUMNS);
    const position = placed.find((item) => item.i === copyId) ?? copy;
    const positions = new Map(placed.map((item) => [item.i, item]));
    const next = await mutate([
      { type: 'add_tile', pageId: activePage.id, tile: { ...copy, x: position.x, y: position.y } },
      {
        type: 'set_layout',
        pageId: activePage.id,
        layout: {
          ...activePage.layout,
          items: [...activePage.layout.items, { ...copy, x: position.x, y: position.y }].map((item) => {
            const at = positions.get(item.i);
            return at ? { ...item, x: at.x, y: at.y, w: at.w, h: at.h } : item;
          }),
        },
      },
    ]);
    if (next) {
      setSelectedTileId(copyId);
      setSavedMessage('Tile duplicated');
      // Keyboard focus follows the copy, so the next shortcut acts on it.
      window.requestAnimationFrame(() => {
        const card = [...(gridRef.current?.querySelectorAll<HTMLElement>('[data-tile-id]') ?? [])].find((node) => node.dataset.tileId === copyId);
        card?.focus();
      });
    }
  };

  /**
   * "Why did it move?" as a tile (RFC 0008 step 7): explain the latest
   * complete period of a trend tile, broken down by the Dataset's approved
   * dimensions. The new tile takes the first gap wide enough for it.
   */
  const addDriverTile = async (tileId: string) => {
    if (!activePage) return;
    const source = activePage.layout.items.find((item) => item.i === tileId);
    const definition = source ? driverProbeFor(source, previewRun?.tiles.find((item) => item.tileId === tileId)) : null;
    if (!source || !definition) return;
    const taken = new Set(activePage.layout.items.map((item) => item.i));
    let id = `${tileId}-why`;
    for (let n = 2; taken.has(id); n += 1) id = `${tileId}-why-${n}`;
    const settled = settleGridLayout(activePage.layout.items, CANVAS_COLUMNS);
    const spot = firstFreeGridCell(settled, 12, 6, CANVAS_COLUMNS);
    const tile: AppStudioBuildDraft['pages'][number]['layout']['items'][number] = {
      i: id,
      x: spot.x,
      y: spot.y,
      w: 12,
      h: 6,
      sourceId: source.sourceId,
      ...(source.sourceRevision ? { sourceRevision: source.sourceRevision } : {}),
      ...(source.filterBindings ? { filterBindings: source.filterBindings } : {}),
      ...(source.trustState ? { trustState: source.trustState } : {}),
      ...(source.reviewStatus ? { reviewStatus: source.reviewStatus } : {}),
      ...(source.sourceClass ? { sourceClass: source.sourceClass } : {}),
      driver: definition,
      viz: { type: 'waterfall' },
      title: `Why ${source.title || 'this'} moved`,
    };
    // The driver joins the filters its source tile is listed in, so it
    // explains the same filtered data the reader is looking at.
    const filterUpdates = filtersForNewDriverTile(activePage.filters, tileId, id)
      .map((filter) => ({ type: 'set_filter' as const, pageId: activePage.id, filter }));
    const next = await mutate([{ type: 'add_tile', pageId: activePage.id, tile }, ...filterUpdates]);
    if (next) {
      setSelectedTileId(id);
      setSavedMessage('Driver tile added');
    }
  };

  /**
   * A forecast tile (advanced analytics) for a chart over time: its measure by
   * its date, one period ahead with an 80% range, next to the chart. It joins
   * the filters its source chart is listed in, like a driver tile.
   */
  const addForecastTile = async (tileId: string) => {
    if (!activePage || !advancedAnalytics) return;
    const source = activePage.layout.items.find((item) => item.i === tileId);
    const definition = source ? forecastDefinitionFor(source) : null;
    if (!source || !definition) return;
    const id = forecastTileId(tileId, new Set(activePage.layout.items.map((item) => item.i)));
    const settled = settleGridLayout(activePage.layout.items, CANVAS_COLUMNS);
    const spot = firstFreeGridCell(settled, 6, 6, CANVAS_COLUMNS);
    const tile: AppStudioBuildDraft['pages'][number]['layout']['items'][number] = {
      i: id,
      x: spot.x,
      y: spot.y,
      w: 6,
      h: 6,
      sourceId: source.sourceId,
      ...(source.sourceRevision ? { sourceRevision: source.sourceRevision } : {}),
      ...(source.filterBindings ? { filterBindings: source.filterBindings } : {}),
      // A forecast is never certified (D4): it takes no trust stamp from its source.
      ...(source.sourceClass ? { sourceClass: source.sourceClass } : {}),
      forecast: definition,
      viz: { type: 'line' },
      title: `${source.title || 'This'}: forecast`,
    };
    const filterUpdates = filtersForNewDriverTile(activePage.filters, tileId, id)
      .map((filter) => ({ type: 'set_filter' as const, pageId: activePage.id, filter }));
    const next = await mutate([{ type: 'add_tile', pageId: activePage.id, tile }, ...filterUpdates]);
    if (next) {
      setSelectedTileId(id);
      setSavedMessage('Forecast tile added');
    }
  };

  const removeTile = async (tileId: string) => {
    if (!activePage) return;
    const next = await mutate([{ type: 'remove_tile', pageId: activePage.id, tileId }]);
    if (next) setSelectedTileId((current) => current === tileId ? null : current);
  };

  const runCanvasShortcut = async (shortcut: CanvasShortcut, targetTileId: string | null) => {
    if (shortcut.kind === 'undo') return undo();
    if (shortcut.kind === 'redo') return redo();
    if (shortcut.kind === 'deselect') {
      setSelectedTileId(null);
      setTileMenuId(null);
      return;
    }
    const tile = targetTileId ? visibleItems.find((item) => item.i === targetTileId) : undefined;
    if (!tile) return;
    setSelectedTileId(tile.i);
    if (shortcut.kind === 'duplicate') return duplicateTile(tile.i);
    if (shortcut.kind === 'remove') return removeTile(tile.i);
    if (breakpoint !== 'wide') {
      setSavedMessage('Switch the preview to Desktop to arrange tiles');
      return;
    }
    const next = shortcut.kind === 'move'
      ? nudgeGridItem(visibleItems, tile.i, shortcut.dx, shortcut.dy, CANVAS_COLUMNS)
      : resizeGridItem(visibleItems, tile.i, tile.w + shortcut.dw, tile.h + shortcut.dh, CANVAS_COLUMNS);
    await commitCanvasLayout(next, shortcut.kind === 'move' ? 'Tile moved · preview preserved' : 'Tile resized · preview preserved');
  };

  const approveSemanticPreview = async () => {
    if (!draft || !activePage || !previewRun) {
      setError('Run this page successfully before approving Metrics results.');
      return;
    }
    const approvalTiles = legacySemanticTilesNeedingApproval(draft);
    if (approvalTiles.length === 0) {
      // Dataset source lifecycle is catalog authority. Never manufacture a
      // legacy semantic approval or invalidate settled Dataset receipts here.
      setSavedMessage('No legacy Metrics tile needs approval. Data trust follows its current contract.');
      return;
    }
    const approval = planLegacySemanticApproval(draft, activePage, previewRun);
    if (approval.operations.length === 0) {
      const pagesToPreview = approval.pendingPageIds
        .filter((pageId) => pageId !== activePage.id)
        .map((pageId) => draft.pages.find((page) => page.id === pageId)?.metadata.title ?? pageId);
      setError(pagesToPreview.length > 0
        ? `Open ${pagesToPreview.join(', ')} and run its preview before approving its Metrics result.`
        : `Run ${activePage.metadata.title || activePage.id} successfully before approving its Metrics result.`);
      return;
    }
    const next = await mutate(approval.operations);
    if (next) setSavedMessage('Semantic results approved · run preview once more');
  };

  const removeLocalAnalysisForPublication = async () => {
    if (!draft) return;
    const sources = publicationBlockingSources(draft)
      .filter((source) => source.kind !== 'governed_semantic' && source.kind !== 'semantic_query');
    if (sources.length === 0) return;
    const sourceIds = new Set(sources.map((source) => source.id));
    const sourceRefs = new Set(sources.flatMap((source) => [source.id, source.sourceRef, source.id.replace(/^[^:]+:/, '')]));
    const removedTiles = draft.pages.flatMap((page) => page.layout.items
      .filter((tile) => {
        const blockRef = tile.block ? ('blockId' in tile.block ? tile.block.blockId : tile.block.ref) : null;
        const refs = [tile.draftAnalysis?.ref, blockRef].filter((value): value is string => Boolean(value));
        return refs.some((ref) => sourceRefs.has(ref) || sourceRefs.has(ref.replace(/^[^:]+:/, '')));
      })
      .map((tile) => ({ pageId: page.id, tileId: tile.i })));
    const removedTileIds = new Set(removedTiles.map((tile) => tile.tileId));
    const operations: AppStudioDraftOperation[] = [
      ...removedTiles.map((tile): AppStudioDraftOperation => ({ type: 'remove_tile', pageId: tile.pageId, tileId: tile.tileId })),
      ...sources.map((source): AppStudioDraftOperation => ({ type: 'remove_source', sourceId: source.id })),
      ...draft.reviewTasks.filter((task) => (task.sourceId && sourceIds.has(task.sourceId)) || (task.tileId && removedTileIds.has(task.tileId)))
        .map((task): AppStudioDraftOperation => ({ type: 'remove_review_task', taskId: task.id })),
      {
        type: 'set_coverage',
        coverage: draft.coverage.map((coverage) => {
          const nextSourceIds = coverage.sourceIds.filter((id) => !sourceIds.has(id));
          const nextComponentIds = coverage.componentIds.filter((id) => !removedTileIds.has(id));
          return {
            ...coverage,
            sourceIds: nextSourceIds,
            componentIds: nextComponentIds,
            ...(coverage.status === 'covered' && (nextSourceIds.length === 0 || nextComponentIds.length === 0)
              ? { status: 'gap' as const, reasons: [...coverage.reasons, 'Local draft analysis was removed from the publication draft.'] }
              : {}),
          };
        }),
      },
    ];
    const next = await mutate(operations);
    if (next) {
      setPublishIssues([]);
      setSavedMessage('Local analysis removed · Undo is available');
    }
  };

  /**
   * "Save as a saved query" (run 26, F2): each tile of local analysis is saved
   * as a saved query draft, never certified here, and reads it instead, as it
   * was. One after another, each from the draft the last one left. A tile that
   * can't be saved says why and stays as it is, with Remove still offered.
   */
  const saveLocalAnalysisAsSavedQueries = () => enqueueDraftWork(async () => {
    const start = latestDraftRef.current;
    const tiles = start ? localAnalysisTiles(start) : [];
    if (!start || tiles.length === 0) return;
    setBusy(true);
    setError(null);
    setLocalAnalysisProblems([]);
    setSavedMessage('Saving as a saved query…');
    const problems: string[] = [];
    let current = start;
    let saved = 0;
    for (const tile of tiles) {
      try {
        const result = await api.saveLocalAnalysisAsSavedQuery(current.id, {
          pageId: tile.pageId,
          tileId: tile.tileId,
          expectedRevision: current.revision,
          expectedProposalHash: current.proposalHash,
        });
        current = result.draft;
        saved += 1;
      } catch (cause) {
        problems.push(messageOf(cause));
      }
    }
    if (saved > 0) {
      latestDraftRef.current = current;
      setDraft(current);
      setUndoStack((items) => [...items.slice(-29), start]);
      setRedoStack([]);
      // The tiles read their saved queries now: their page runs again.
      previewSequenceRef.current += 1;
      setPreviewRunsByPage({});
      setPreviewHierarchyDrillsByPage({});
      setFilterOptionsByPage({});
      setSavedDatasetReviewDrafts({});
      setPreviewing(false);
      setPublishIssues([]);
    }
    setLocalAnalysisProblems(problems);
    setSavedMessage(saved > 0
      ? `${saved === 1 ? 'Saved as a saved query' : `${saved} tiles saved as saved queries`} · not certified yet`
      : 'Not saved as a saved query');
    setBusy(false);
  });

  /** A tile on a join nobody certified yet: take its related fields off it (one of the publish dialog's choices). */
  const removeReviewRelatedFields = async (item: AppTileNeedingJoinReview) => {
    const tile = draft?.pages.find((page) => page.id === item.pageId)?.layout.items.find((candidate) => candidate.i === item.tileId);
    const patch = tile ? tilePatchWithoutRelatedFields(tile, item.relatedFields) : null;
    if (!patch) return;
    const next = await mutate([{ type: 'update_tile', pageId: item.pageId, tileId: item.tileId, patch }]);
    if (next) {
      setPublishIssues([]);
      setSavedMessage(`${item.tileTitle || 'The tile'} no longer uses ${item.joins.map((join) => join.label).join(', ')} · run the preview again`);
    }
  };
  /** Open the short review of a join (T4), named as the Data list names it ("Orders → Location"). */
  const openJoinCertify = (sourceId: string, join: DatasetJoin, dataName?: string) => {
    const known = dataName ?? appData.find((item) => (item.sourceId ?? item.id) === sourceId)?.name;
    setCertifyJoin({ sourceId, joinId: join.id, name: `${known ? humanize(known) : 'Data'} → ${humanize(join.label)}` });
  };

  /**
   * A join was certified (T4). Its Dataset's copy in the App is read again
   * (the join is certified in it now), and when the publish check is open
   * its pages run again so the count updates in place and the tile leaves
   * the not-certified list.
   */
  const afterJoinCertified = async (sourceId: string) => {
    setCertifyJoin(null);
    setCatalogRefreshNonce((value) => value + 1);
    const current = latestDraftRef.current;
    if (!current) return;
    if (current.sources.some((source) => source.id === sourceId)) await addDataSource(sourceId, { allowReview: false, refresh: true });
    setSavedMessage('Join certified');
    const next = latestDraftRef.current;
    if (!next || !publishReviewOpenRef.current) return;
    let refreshed = next;
    for (const page of refreshed.pages.filter((candidate) => pageHasDataTiles(candidate))) {
      const recorded = await runPreviewForDraft(refreshed, page.id, previewVariablesForPage(page), undefined, { refresh: true });
      if (!recorded) return;
      refreshed = recorded;
    }
    await publish(false, refreshed);
  };

  /**
   * The saved draft, read again (F11): after the App changed in another tab,
   * the page shows the latest version and runs again before Publish.
   */
  const reloadLatestDraft = async () => {
    const current = latestDraftRef.current;
    if (!current) return;
    setBusy(true);
    try {
      const { drafts } = await api.listAppBuilds();
      const latest = drafts.find((candidate) => candidate.id === current.id);
      if (!latest) {
        setError('This draft is not here any more. Go back to Apps to see the latest version.');
        return;
      }
      latestDraftRef.current = latest;
      previewSequenceRef.current += 1;
      setDraft(latest);
      setName(latest.name);
      setPreviewing(false);
      setPreviewRunsByPage({});
      setFilterOptionsByPage({});
      setPublishIssues([]);
      setPublishReviewOpen(false);
      setUndoStack([]);
      setRedoStack([]);
      setError(null);
      saveGate.clearFailure();
      setPublishBlockedBy(null);
      setSavedMessage('Refreshed · this is the latest version');
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  };

  const publish = async (publishWhenReady = true, targetDraft = draft) => {
    if (!targetDraft) return;
    setBusy(true);
    setError(null);
    try {
      // Read the project's publish setting fresh: a change to dql.config.json applies now.
      if (!publishWhenReady) {
        await api.getAppsSettings()
          .then((settings) => setRequireCertifiedToPublish(Boolean(settings.requireCertifiedToPublish)))
          .catch(() => undefined);
      }
      // The confirmation button commits the exact preflight receipt already
      // shown as ready. Starting another preflight here caused readiness to
      // oscillate when source or preview state changed between two requests.
      if (publishWhenReady && targetDraft.state === 'preflight_ready' && localPublicationSteps(targetDraft, previewRunsByPage).length === 0 && publishIssues.length === 0) {
        const result = await api.publishAppBuild(targetDraft.id, targetDraft.revision, targetDraft.proposalHash);
        setDraft(result.draft);
        setPublishReviewOpen(false);
        onPublished(result.app, result.draft.pages[0]?.id);
        return;
      }
      const preflight = await api.preflightAppBuild(targetDraft.id, targetDraft.revision, targetDraft.proposalHash);
      setDraft(preflight.draft);
      if (!publishWhenReady) {
        setPublishIssues([]);
        setPublishReviewOpen(true);
        return;
      }
      const result = await api.publishAppBuild(preflight.draft.id, preflight.draft.revision, preflight.draft.proposalHash);
      setDraft(result.draft);
      setPublishReviewOpen(false);
      onPublished(result.app, result.draft.pages[0]?.id);
    } catch (cause) {
      const details = cause instanceof DqlApiError && cause.details && typeof cause.details === 'object'
        ? cause.details as { errors?: unknown; draft?: unknown }
        : null;
      const errors = Array.isArray(details?.errors)
        ? details.errors.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        : [];
      if (errors.length) {
        if (details?.draft && typeof details.draft === 'object') setDraft(details.draft as AppStudioBuildDraft);
        setPublishIssues(errors);
        setPublishReviewOpen(true);
      } else {
        setError(`Project publication needs attention. ${messageOf(cause)}`);
      }
    } finally {
      setBusy(false);
    }
  };

  const removeRequirementFromPublishScope = async (requirementId: string) => {
    if (!draft) return;
    const next = await mutate([{
      type: 'set_requirements',
      requirements: draft.requirements.map((requirement) => (
        requirement.id === requirementId ? { ...requirement, required: false } : requirement
      )),
      coverage: draft.coverage,
    }]);
    if (next) setPublishIssues([]);
  };

  const reviseRequirementWithAi = (question: string) => {
    if (!draft) return;
    if (aiConnected === false) {
      // No AI: nothing reads the question; the quick choices add the tiles for it (round-2 Q2).
      setPublishReviewOpen(false);
      setAiScope('page');
      setCopilotOpen(true);
      return;
    }
    const instruction = `Revise this App so it can answer this publish question with governed evidence: ${question}`;
    setPrompt(instruction);
    setPublishReviewOpen(false);
    void requestAiProposal(draft, instruction);
  };

  const answerBuildFrameQuestion = async (questionId: string, answerId: string) => {
    if (!draft) return;
    const clarificationQuestions = (draft.frame.clarificationQuestions ?? []).map((question) => (
      question.id === questionId ? { ...question, answerId } : question
    ));
    const next = await mutate([{ type: 'set_frame', frame: { ...draft.frame, clarificationQuestions } }]);
    if (next) setPublishIssues([]);
  };

  const refreshCertifiedSourceTrust = async () => {
    if (!draft) return;
    const operations: AppStudioDraftOperation[] = [];
    const blockSources = draft.sources.filter((item) => item.kind === 'block' || item.kind === 'certified_block' || item.kind === 'review_block');
    const resolved = await api.resolveAppSourceCandidates(draft.id, blockSources.map((source) => source.id));
    const byId = new Map(resolved.items.map((source) => [source.id, source]));
    const unavailableSources = blockSources.filter((source) => !byId.has(source.id));
    if (unavailableSources.length) {
      setPublishReviewOpen(false);
      setPanel('sources');
      setPanelOpen(true);
      setError(`${unavailableSources.map((source) => sourceDisplayName(source.id)).join(', ')} ${unavailableSources.length === 1 ? 'is' : 'are'} no longer certified. Replace or remove ${unavailableSources.length === 1 ? 'this source' : 'these sources'} before publication.`);
      return;
    }
    operations.push(...certifiedBlockOperations(draft, blockSources, byId));
    if (!operations.length) {
      setPublishIssues([]);
      setSavedMessage('Certified sources are already current');
      await publish(false);
      return;
    }
    const next = await mutate(operations);
    if (next) {
      setPublishIssues([]);
      setSavedMessage('Source trust refreshed · run preview again');
    }
  };

  /**
   * A capability-free Dataset placeholder is deliberately non-executable. A
   * Resolve action for its server-created drift task first checks the current
   * catalog, then sends an identity-only upsert that the API canonicalizes.
   * Other review tasks keep their existing explicit local resolution flow.
   */
  const resolveReviewTask = async (task: AppStudioBuildDraft['reviewTasks'][number]) => {
    if (!draft) return;
    if (!isDatasetSourceRecoveryTask(draft, task)) {
      const next = await mutate([{ type: 'set_review_task', task: { ...task, status: 'resolved' } }]);
      // Only this task's own server line goes: the other items stay listed until the next check (bug 9).
      if (next) setPublishIssues((current) => current.filter((issue) => issue !== `Review task is still open: ${task.message}`));
      return;
    }
    if (!task.sourceId) return;
    setBusy(true);
    setSavedMessage('Checking current data source…');
    setError(null);
    try {
      const recovery = await runDatasetSourceRecoveryAction({
        draft,
        task,
        resolveCandidates: (draftId, sourceIds) => api.resolveAppSourceCandidates(draftId, sourceIds),
        patchDraft: (draftId, expectedRevision, operations, expectedProposalHash) => (
          api.patchAppBuild(draftId, expectedRevision, operations, expectedProposalHash)
        ),
        onPreviewInvalidated: () => {
          previewSequenceRef.current += 1;
          setPreviewRunsByPage({});
          setFilterOptionsByPage({});
          setPreviewing(false);
        },
      });
      if (!recovery.ok) {
        showSourceSwitchProblem(task.sourceId, recovery.error, 'refresh');
        setPanel('sources');
        setPanelOpen(true);
        return;
      }
      // Keep this one request atomic: canonical source authority, derived tile
      // display state, and only the exact drift tasks change together.
      const previous = draft;
      setDraft(recovery.draft);
      setUndoStack((items) => [...items.slice(-29), previous]);
      setRedoStack([]);
      setPublishIssues([]);
      setSavedMessage('Data source restored · run a current preview');
    } catch (cause) {
      setSavedMessage('Data source restoration failed');
      setError(messageOf(cause));
      setPanel('sources');
      setPanelOpen(true);
    } finally {
      setBusy(false);
    }
  };

  const deleteLocalDraft = async () => {
    if (!draft) return;
    setBusy(true);
    setError(null);
    try {
      const deleted = await api.deleteAppBuild(draft.id, draft.revision, draft.proposalHash);
      if (deleted.recoveryId) onDraftDeleted({ appName: draft.name, recoveryId: deleted.recoveryId });
      else onBack(null);
    } catch (cause) {
      setDeleteConfirmOpen(false);
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  };

  async function runPreviewForDraft(
    targetDraft: AppStudioBuildDraft,
    pageId: string,
    variablesOverride?: Record<string, unknown>,
    crossFiltersOverride?: StudioDatasetCrossFilter[],
    interaction?: {
      hierarchyDrills?: DashboardDatasetHierarchyDrill[];
      affectedTileIds?: string[];
      /** A rerun of just the tiles an edit changed. */
      edit?: boolean;
      /** Explicit user refresh bypasses the optional local result cache. */
      refresh?: boolean;
      /** A rerun of the tiles linked to this changed filter (its label). */
      filterLabel?: string;
    },
  ): Promise<AppStudioBuildDraft | null> {
    const page = targetDraft.pages.find((candidate) => candidate.id === pageId);
    if (!page) return null;
    const hierarchyDrills = interaction?.hierarchyDrills ?? [];
    const affectedTileIds = [...new Set([
      ...(interaction?.affectedTileIds ?? []),
      ...hierarchyDrills.map((drill) => drill.tileId),
    ])];
    const boundedInteraction = affectedTileIds.length > 0;
    const priorPreview = previewRunsByPage[page.id];
    const sequence = previewSequenceRef.current + 1;
    previewSequenceRef.current = sequence;
    setActivePageId(page.id);
    setPreviewing(true);
    setError(null);
    // A changed filter/source scope must not continue to present old rows as
    // the current preview while this full run is in flight. An interaction
    // keeps only unrelated tiles visible; its selected tile is removed until
    // the server validates the drill against the current source/query.
    setPreviewRunsByPage((current) => {
      if (!current[page.id]) return current;
      const next = { ...current };
      if (!boundedInteraction) {
        delete next[page.id];
      } else {
        next[page.id] = {
          ...current[page.id]!,
          partial: true,
          facts: [],
          filterOptions: undefined,
          tiles: current[page.id]!.tiles.filter((tile) => !affectedTileIds.includes(tile.tileId)),
        };
      }
      return next;
    });
    if (!boundedInteraction) {
      setPreviewHierarchyDrillsByPage((current) => {
        if (!current[page.id]) return current;
        const { [page.id]: _cleared, ...remaining } = current;
        return remaining;
      });
    }
    try {
      const variables = previewVariablesForPage(
        page,
        variablesOverride ?? previewVariablesByPageRef.current[page.id] ?? {},
        previewAppScopedFilterValuesRef.current,
      );
      const crossFilters = crossFiltersOverride ?? previewCrossFiltersByPage[page.id] ?? [];
      const result = await api.runAppBuildPreview(targetDraft.id, page.id, variables, crossFilters, {
        runScope: previewRunScopeRef.current,
        ...(interaction?.refresh ? { refresh: true } : {}),
        // A preview receipt is eligible for local publication only after every
        // authored component has run in the current draft scope. Hierarchy
        // exploration is deliberately bounded and stays read-only.
        ...(boundedInteraction ? { affectedTileIds } : { fullRun: true }),
        ...(hierarchyDrills.length ? { datasetDrills: hierarchyDrills } : {}),
      });
      if (sequence !== previewSequenceRef.current) return null;
      // Store the runtime envelope before considering publication evidence.
      // A mixed run has safe current rows and governed component errors; the
      // strict receipt API will reject it, but that must not discard sibling
      // results from the Studio.
      const displayed = result.partial && boundedInteraction && priorPreview
        ? mergeStudioPartialPreview(priorPreview, result, page.layout.items)
        : result;
      setPreviewRunsByPage((current) => ({ ...current, [page.id]: displayed }));
      if (result.filterOptions?.length) {
        setFilterOptionsByPage((current) => {
          const pageOptions = { ...(current[page.id] ?? {}) };
          for (const optionSet of result.filterOptions ?? []) {
            const cached = pageOptions[optionSet.filterId];
            pageOptions[optionSet.filterId] = {
              values: Array.from(new Set([
              ...(cached?.values ?? []),
              ...optionSet.values,
              ])).sort((left, right) => left.localeCompare(right, undefined, { numeric: true, sensitivity: 'base' })),
              truncated: Boolean(cached?.truncated || optionSet.truncated),
              valueCount: optionSet.valueCount ?? cached?.valueCount,
              dateRange: mergeStudioDateRanges(cached?.dateRange, optionSet.dateRange),
            };
          }
          return { ...current, [page.id]: pageOptions };
        });
      }
      const settlement = settleStudioPreviewRun(result);
      if (settlement.kind !== 'receipt_candidate') {
        if (settlement.kind === 'incomplete' && settlement.clearStoredReceipt) {
          setDraft((current) => current
            && current.id === targetDraft.id
            && current.proposalHash === targetDraft.proposalHash
            ? withoutPagePreviewReceipt(current, page.id)
            : current);
        }
        if (settlement.kind === 'incomplete') setPublishIssues([settlement.message]);
        const updatedTiles = affectedTileIds.length === 1 ? '1 tile' : `${affectedTileIds.length} tiles`;
        setSavedMessage(interaction?.filterLabel && result.partial && settlement.kind === 'unavailable'
          ? `${interaction.filterLabel} applied · ${updatedTiles} updated`
          : interaction?.edit && result.partial && settlement.kind === 'unavailable'
            ? `Updated ${updatedTiles} · Run the whole page before publishing`
            : settlement.message);
        return null;
      }
      const recorded = await api.patchAppBuild(targetDraft.id, targetDraft.revision, [{
        type: 'set_preview_receipt',
        receipt: {
          id: result.runId,
          pageId: page.id,
          revision: targetDraft.revision,
          snapshotId: result.snapshotId,
          filterFingerprint: result.filterFingerprint,
          resultFingerprint: result.resultFingerprint,
          createdAt: new Date().toISOString(),
        },
      }], targetDraft.proposalHash);
      if (sequence !== previewSequenceRef.current) return null;
      setDraft(recorded.draft);
      setPublishIssues([]);
      setSavedMessage(previewSettledWords(settlement.readyCount, settlement.totalCount));
      return recorded.draft;
    } catch (cause) {
      if (sequence === previewSequenceRef.current) setError(messageOf(cause));
      return null;
    } finally {
      if (sequence === previewSequenceRef.current) setPreviewing(false);
    }
  }

  const runPreviewForDraftRef = useRef(runPreviewForDraft);
  runPreviewForDraftRef.current = runPreviewForDraft;
  const previewRunsByPageRef = useRef(previewRunsByPage);
  previewRunsByPageRef.current = previewRunsByPage;
  const previewHierarchyDrillsByPageRef = useRef(previewHierarchyDrillsByPage);
  previewHierarchyDrillsByPageRef.current = previewHierarchyDrillsByPage;

  const runPreview = async (pageId = activePage?.id, refresh = false) => {
    if (!draft || !pageId) return;
    // A save still in flight is waited for, never a reason to ignore the click (C1).
    await runAfterPendingSaves(saveGate, async () => {
      const current = latestDraftRef.current;
      if (!current) return;
      await runPreviewForDraftRef.current(current, pageId, undefined, undefined, refresh ? { refresh: true } : undefined);
    }, { onWaiting: setRunWaitingForSaves });
  };

  const runPreviewAndReview = async (pageId: string) => {
    if (!draft || !pageId) return;
    const recorded = await runPreviewForDraft(draft, pageId, undefined, undefined, { refresh: true });
    if (!recorded) return;
    setPublishIssues([]);
    await publish(false, recorded);
  };

  const runAllPreviewsAndReview = async () => {
    if (!draft) return;
    let current = draft;
    const pages = current.pages.filter((page) => pageHasDataTiles(page));
    for (const page of pages) {
      const recorded = await runPreviewForDraft(current, page.id, previewVariablesForPage(page), undefined, { refresh: true });
      if (!recorded) return;
      current = recorded;
    }
    setPublishIssues([]);
    await publish(false, current);
  };

  // One Publish button: pages that only need a fresh run are run first, so
  // the review lists only what needs the author. A click made while a change
  // is still saving waits for it ("Saving changes…") and then opens the
  // review on the saved draft; it is never dropped (C1). A save that fails
  // stops here with a plain message and Try again.
  const publishFromToolbar = async () => {
    if (!draft || publishPhaseRef.current) return;
    publishPhaseRef.current = 'checking';
    setPublishPhase('checking');
    setPublishBlockedBy(null);
    try {
      const outcome = await runAfterPendingSaves(saveGate, async () => {
        const current = latestDraftRef.current;
        if (!current) return;
        await publishDraftFromToolbarRef.current(current);
      }, {
        stopOnFailure: true,
        onWaiting: (waiting) => {
          publishPhaseRef.current = waiting ? 'saving' : 'checking';
          setPublishPhase(waiting ? 'saving' : 'checking');
        },
      });
      if (outcome.status === 'save_failed') {
        setError(outcome.failure.message);
        setPublishBlockedBy(outcome.failure.message);
      }
    } finally {
      publishPhaseRef.current = null;
      setPublishPhase(null);
    }
  };
  /**
   * Publish, from the saved draft `start`: run pages that need a fresh run, then open the review. When the last
   * check said a run no longer matches its page, every page with data runs again first, so the review lists only
   * what needs the author.
   */
  const publishDraftFromToolbar = async (start: AppStudioBuildDraft) => {
    const stale = publicationNeedsFreshRun(publishIssues) ? start.pages.filter(pageHasDataTiles) : pagesNeedingSettledPreview(start);
    if (!stale.length) {
      await publish(false, start);
      return;
    }
    let current = start;
    for (const page of stale) {
      const recorded = await runPreviewForDraftRef.current(current, page.id, previewVariablesForPage(page), undefined, { refresh: true });
      if (!recorded) return;
      current = recorded;
    }
    setPublishIssues([]);
    await publish(false, current);
  };
  const publishDraftFromToolbarRef = useRef(publishDraftFromToolbar);
  publishDraftFromToolbarRef.current = publishDraftFromToolbar;
  /** Try again after a failed save stopped Publish: save the change again, then Publish. */
  const retrySaveThenPublish = async () => {
    const failure = saveGate.failure();
    saveGate.clearFailure();
    setPublishBlockedBy(null);
    setError(null);
    if (failure?.retry) await saveGate.track(failure.retry());
    await publishFromToolbarRef.current();
  };
  const publishFromToolbarRef = useRef(publishFromToolbar);
  publishFromToolbarRef.current = publishFromToolbar;
  /** The ways out of a source that could not switch (R03): refresh it again, or choose it again from Add data. */
  const sourceSwitchActions = (problem: NonNullable<typeof sourceSwitchProblem>) => [
    ...(problem.after === 'certified' ? [{ label: 'Refresh this data', onClick: () => { setSourceSwitchProblem(null); setError(null); void refreshDatasetBinding(problem.sourceId); } }] : []),
    { label: 'Choose it again from Add data', onClick: () => { setSourceSwitchProblem(null); setError(null); setPublishReviewOpen(false); setAddDataOpen(true); } },
  ];

  const dismissStudioError = () => {
    // Dismissing a failed-save message is the author's choice to go on without that change.
    if (publishBlockedBy !== null) saveGate.clearFailure();
    setPublishBlockedBy(null);
    setError(null);
  };

  /**
   * A filter change re-runs only the tiles linked to that filter, at once, the
   * way the reader view applies a filter. Every other tile keeps its result:
   * it is never re-run or blanked. Typing into a text or number control waits
   * a moment so each keystroke does not start a run; the run then reads the
   * latest state, never the values from when the timer was set.
   */
  const applyFilterValue = (filter: NonNullable<AppStudioBuildDraft['pages'][number]['filters']>[number], rawValue: unknown) => {
    if (!draft || !activePage) return;
    const value = studioFilterValue(filter, rawValue);
    const pageId = activePage.id;
    const label = filter.label ?? humanize(filter.id);
    const linkedPageIds = new Set(pagesForDashboardFilterValue(draft.pages, pageId, filter));
    const nextVariablesByPage = { ...previewVariablesByPageRef.current };
    for (const linkedPageId of linkedPageIds) {
      const { [filter.id]: _previous, ...rest } = nextVariablesByPage[linkedPageId] ?? {};
      nextVariablesByPage[linkedPageId] = value === undefined ? rest : { ...rest, [filter.id]: value };
    }
    if (isAppScopedDashboardFilter(filter)) {
      const { [filter.id]: _previous, ...rest } = previewAppScopedFilterValuesRef.current;
      const nextAppScopedValues = value === undefined ? rest : { ...rest, [filter.id]: value };
      previewAppScopedFilterValuesRef.current = nextAppScopedValues;
      setPreviewAppScopedFilterValues(nextAppScopedValues);
    }
    previewVariablesByPageRef.current = nextVariablesByPage;
    setPreviewVariablesByPage(nextVariablesByPage);
    // Other pages that carry this App filter run again when they are opened.
    const otherPageIds = [...linkedPageIds].filter((linkedPageId) => linkedPageId !== pageId);
    if (otherPageIds.length) {
      setPreviewRunsByPage((current) => {
        const next = { ...current };
        for (const linkedPageId of otherPageIds) delete next[linkedPageId];
        return next;
      });
      setPreviewHierarchyDrillsByPage((current) => {
        const next = { ...current };
        for (const linkedPageId of otherPageIds) delete next[linkedPageId];
        return next;
      });
    }
    if (filterPreviewTimerRef.current !== null) {
      window.clearTimeout(filterPreviewTimerRef.current);
      filterPreviewTimerRef.current = null;
    }
    const run = () => {
      const latestDraft = draftRef.current;
      const page = latestDraft?.pages.find((candidate) => candidate.id === pageId);
      if (!latestDraft || !page) return;
      const variables = previewVariablesForPage(page, previewVariablesByPageRef.current[pageId] ?? {}, previewAppScopedFilterValuesRef.current);
      // Nothing settled to keep yet (the page has not run, or a full run is
      // in flight): run the whole page with the new value instead.
      const plan = studioFilterRunPlan({ page, filterId: filter.id, hasSettledPreview: Boolean(previewRunsByPageRef.current[pageId]) });
      if (plan.kind === 'none') {
        setSavedMessage(`${label} is not linked to a tile on this page`);
        return;
      }
      if (plan.kind === 'page') {
        setSavedMessage(`${label} changed · running the page…`);
        void runPreviewForDraftRef.current(latestDraft, pageId, variables);
        return;
      }
      const linkedTileIds = plan.tileIds;
      setSavedMessage(`${label} changed · updating ${linkedTileIds.length === 1 ? '1 linked tile' : `${linkedTileIds.length} linked tiles`}…`);
      void runPreviewForDraftRef.current(latestDraft, pageId, variables, undefined, {
        // A hierarchy drill on a linked tile is re-run with it, under the new value.
        hierarchyDrills: (previewHierarchyDrillsByPageRef.current[pageId] ?? []).filter((drill) => linkedTileIds.includes(drill.tileId)),
        affectedTileIds: linkedTileIds,
        filterLabel: label,
      });
    };
    if (filter.type === 'search' || filter.type === 'number' || filter.type === 'string') {
      setSavedMessage(`${label} changed · applying…`);
      filterPreviewTimerRef.current = window.setTimeout(() => {
        filterPreviewTimerRef.current = null;
        run();
      }, 300);
      return;
    }
    run();
  };

  const applyDatasetCrossFilter = (tile: AppStudioBuildDraft['pages'][number]['layout']['items'][number], field: string, values: unknown[], exclude = false) => {
    if (!draft || !activePage || !tile.query || !tile.sourceId || !tile.sourceRevision) return;
    const output = tileQueryOutputAliases(tile.query).find((candidate) => candidate.kind === 'dimension' && candidate.alias === field);
    const mappings = activePage.interactions?.crossFilter?.mappings.filter((mapping) => mapping.fromTileId === tile.i && mapping.fromField === field) ?? [];
    const distinctValues = [...new Map(values.filter((value) => value !== undefined && value !== null).map((value) => [JSON.stringify(value), value])).values()];
    // Keep only / Exclude on the tile's own Dataset needs no mapping (RFC 0009 step 6a).
    const own = tile.query.dimensions.some((dimension) => !dimension.timeGrain && (dimension.alias ?? dimension.field) === field)
      && Boolean(activePage.datasets?.some((dataset) => dataset.sourceId === tile.sourceId && dataset.sourceRevision === tile.sourceRevision));
    if (!output || (mappings.length === 0 && !own) || distinctValues.length === 0) {
      setSavedMessage(`No filter link is set up for ${humanize(field)}. Open this tile’s interaction settings to map it.`);
      return;
    }
    const nextCrossFilter: StudioDatasetCrossFilter = {
      fromTileId: tile.i,
      fromSourceId: tile.sourceId,
      fromSourceRevision: tile.sourceRevision,
      field: output.alias,
      values: distinctValues,
      ...(exclude ? { exclude: true } : {}),
    };
    const nextForPage = [
      ...previewCrossFilters.filter((candidate) => !(candidate.fromTileId === tile.i && candidate.field === output.alias)),
      nextCrossFilter,
    ];
    setPreviewCrossFiltersByPage((current) => ({ ...current, [activePage.id]: nextForPage }));
    setPreviewHierarchyDrillsByPage((current) => {
      const { [activePage.id]: _cleared, ...remaining } = current;
      return remaining;
    });
    setPreviewRunsByPage((current) => {
      const { [activePage.id]: _stale, ...remaining } = current;
      return remaining;
    });
    previewSequenceRef.current += 1;
    setPreviewing(false);
    setSavedMessage(`${exclude ? 'Leaving out' : 'Keeping only'} ${humanize(field)} ${distinctValues.map(String).join(', ')} in this preview.`);
    void runPreviewForDraft(draft, activePage.id, previewVariables, nextForPage);
  };

  const clearDatasetCrossFilters = () => {
    if (!draft || !activePage || previewCrossFilters.length === 0) return;
    setPreviewCrossFiltersByPage((current) => ({ ...current, [activePage.id]: [] }));
    setPreviewHierarchyDrillsByPage((current) => {
      const { [activePage.id]: _cleared, ...remaining } = current;
      return remaining;
    });
    setPreviewRunsByPage((current) => {
      const { [activePage.id]: _stale, ...remaining } = current;
      return remaining;
    });
    previewSequenceRef.current += 1;
    setPreviewing(false);
    setSavedMessage('Selected result marks cleared. Refreshing linked tiles…');
    void runPreviewForDraft(draft, activePage.id, previewVariables, []);
  };

  const removeDatasetCrossFilter = (fromTileId: string, field: string) => {
    if (!draft || !activePage) return;
    const nextForPage = previewCrossFilters.filter((filter) => !(filter.fromTileId === fromTileId && filter.field === field));
    setPreviewCrossFiltersByPage((current) => ({ ...current, [activePage.id]: nextForPage }));
    setPreviewHierarchyDrillsByPage((current) => {
      const { [activePage.id]: _cleared, ...remaining } = current;
      return remaining;
    });
    setPreviewRunsByPage((current) => {
      const { [activePage.id]: _stale, ...remaining } = current;
      return remaining;
    });
    previewSequenceRef.current += 1;
    setPreviewing(false);
    setSavedMessage(`${humanize(field)} result mark cleared. Refreshing linked tiles…`);
    void runPreviewForDraft(draft, activePage.id, previewVariables, nextForPage);
  };

  const exploreDatasetHierarchy = (
    tile: AppStudioBuildDraft['pages'][number]['layout']['items'][number],
    candidate: RuntimeDatasetHierarchyDrillCandidate,
    row: Record<string, unknown>,
  ) => {
    if (!draft || !activePage) return;
    const next = appendDatasetHierarchyDrill(previewHierarchyDrills, tile.i, candidate, row);
    if (!next.drills) {
      setSavedMessage(next.error ?? 'This result mark cannot be used for the declared hierarchy.');
      return;
    }
    setPreviewHierarchyDrillsByPage((current) => ({ ...current, [activePage.id]: next.drills! }));
    setSavedMessage(`Exploring ${humanize(candidate.toField)} · unsaved hierarchy view…`);
    void runPreviewForDraft(draft, activePage.id, previewVariables, previewCrossFilters, {
      hierarchyDrills: next.drills,
      affectedTileIds: next.drills.map((drill) => drill.tileId),
    });
  };

  const returnFromDatasetHierarchy = (tileId: string) => {
    if (!draft || !activePage) return;
    const next = popDatasetHierarchyDrill(previewHierarchyDrills, tileId);
    if (next.length === previewHierarchyDrills.length
      && !previewHierarchyDrills.some((drill) => drill.tileId === tileId)) return;
    const affectedTileIds = [...new Set([tileId, ...next.map((drill) => drill.tileId)])];
    setPreviewHierarchyDrillsByPage((current) => ({ ...current, [activePage.id]: next }));
    setSavedMessage('Returned to the previous declared grouping · unsaved hierarchy view…');
    void runPreviewForDraft(draft, activePage.id, previewVariables, previewCrossFilters, {
      hierarchyDrills: next,
      affectedTileIds,
    });
  };

  const navigateFromDatasetTile = (tile: AppStudioBuildDraft['pages'][number]['layout']['items'][number]) => {
    if (!draft || !activePage) return;
    const navigation = activePage.interactions?.navigate?.find((candidate) => candidate.fromTile === tile.i);
    const targetPage = navigation ? draft.pages.find((page) => page.id === navigation.toPage) : undefined;
    if (!navigation || !targetPage) {
      setSavedMessage('No detail-page navigation is configured for this tile. Open its interaction settings to add one.');
      return;
    }
    const withMarks = carriedNavigationVariables({
      page: activePage,
      tile,
      carryFilterIds: navigation.carryFilters,
      variables: previewVariables,
      crossFilters: previewCrossFilters,
    });
    const carried = Object.fromEntries(navigation.carryFilters
      .filter((filterId) => withMarks[filterId] !== undefined)
      .map((filterId) => [filterId, withMarks[filterId]]));
    const nextVariables = previewVariablesForPage(targetPage, {
      ...(previewVariablesByPage[targetPage.id] ?? {}),
      ...carried,
    });
    setPreviewVariablesByPage((current) => ({ ...current, [targetPage.id]: nextVariables }));
    setActivePageId(targetPage.id);
    setSelectedTileId(null);
    setSavedMessage(`Opened ${targetPage.metadata.title} with ${Object.keys(carried).length ? 'carried' : 'no'} shared filters.`);
    void runPreviewForDraft(draft, targetPage.id, nextVariables, []);
  };

  useEffect(() => {
    if (!draft || !activePage || proposal || previewing || previewRunsByPage[activePage.id] || !pageHasDataTiles(activePage)) return;
    const timer = window.setTimeout(() => {
      void runPreviewForDraft(draft, activePage.id, previewVariablesForPage(activePage));
    }, 0);
    return () => window.clearTimeout(timer);
  }, [activePage?.id, draft?.revision, proposal]);

  // Undo survives a reload: the stacks are kept per draft in this browser.
  useEffect(() => {
    if (!draft?.id || historyDraftId === draft.id) return;
    const stored = loadStudioHistory(draft.id);
    setUndoStack(stored.undo);
    setRedoStack(stored.redo);
    setHistoryDraftId(draft.id);
  }, [draft?.id, historyDraftId]);
  useEffect(() => {
    if (!historyDraftId || historyDraftId !== draft?.id) return;
    saveStudioHistory(historyDraftId, { undo: undoStack, redo: redoStack });
  }, [historyDraftId, draft?.id, undoStack, redoStack]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => canvasKeyHandlerRef.current?.(event);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Pointer tracking for a move or resize. The preview settles on every step,
  // so neighbours make room while the pointer is still down.
  const gestureActive = Boolean(gesture && !gesture.committing);
  useEffect(() => {
    if (!gestureActive) return;
    const onMove = (event: PointerEvent) => {
      const current = gestureRef.current;
      if (!current || current.committing || event.pointerId !== current.pointerId) return;
      const dx = cellsFromPixels(event.clientX - current.startX, current.columnPx);
      const dy = cellsFromPixels(event.clientY - current.startY, current.rowStepPx);
      const { origin } = current;
      const items = current.kind === 'move'
        ? moveGridItem(current.base, origin.i, origin.x + dx, origin.y + dy, CANVAS_COLUMNS)
        : resizeGridItem(
          current.base,
          origin.i,
          origin.w + (current.kind === 'resize-s' ? 0 : dx),
          origin.h + (current.kind === 'resize-e' ? 0 : dy),
          CANVAS_COLUMNS,
        );
      const next = { ...current, items, moved: current.moved || dx !== 0 || dy !== 0 };
      gestureRef.current = next;
      setGesture(next);
    };
    const onEnd = (event: PointerEvent) => {
      const current = gestureRef.current;
      if (!current || event.pointerId !== current.pointerId) return;
      if (event.type === 'pointercancel' || !current.moved) {
        gestureRef.current = null;
        setGesture(null);
        return;
      }
      const committing = { ...current, committing: true };
      gestureRef.current = committing;
      setGesture(committing);
      commitGestureRef.current?.(committing);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
    };
  }, [gestureActive]);

  useEffect(() => () => {
    if (filterPreviewTimerRef.current !== null) window.clearTimeout(filterPreviewTimerRef.current);
    if (sourceFeedbackTimerRef.current !== null) window.clearTimeout(sourceFeedbackTimerRef.current);
  }, []);

  // ─── The click menu and Explore panel (RFC 0009 step 6a) ────────────────
  const { openMarkMenu, overlays: markOverlays } = useMarkInteractions({
    themeMode,
    runProbe: (options) => {
      if (!draft || !activePage) return Promise.reject(new Error('Open a page first.'));
      return api.runAppBuildPreview(draft.id, activePage.id, previewVariablesForPage(activePage, previewVariablesByPage[activePage.id] ?? {}), previewCrossFilters, options);
    },
    drillsFor: (tileId) => previewHierarchyDrills.find((drill) => drill.tileId === tileId)?.steps,
    keepOrExclude: (item, field, value, exclude) => {
      const tile = activePage?.layout.items.find((candidate) => candidate.i === item.i);
      if (tile) applyDatasetCrossFilter(tile, field, [value], exclude);
    },
    drillDown: (item, candidate, row) => {
      const tile = activePage?.layout.items.find((entry) => entry.i === item.i);
      if (tile) exploreDatasetHierarchy(tile, candidate, row);
    },
    hasDetailsPage: (tileId) => Boolean(activePage?.interactions?.navigate?.some((interaction) => interaction.fromTile === tileId)),
    openDetailsPage: (tileId) => {
      const tile = activePage?.layout.items.find((candidate) => candidate.i === tileId);
      if (tile) navigateFromDatasetTile(tile);
    },
    ...(activePage?.interactions?.detail?.columns?.length ? { authoredColumns: activePage.interactions.detail.columns } : {}),
    label: humanize,
    saveAsTile: (item, query, title) => {
      const source = datasetItemForSource(item.sourceId);
      const descriptor = item.sourceId ? draft?.sources.find((candidate) => candidate.id === item.sourceId)?.capabilities?.dataset : undefined;
      if (!source) { setError('This tile\'s data is not in the Data panel.'); return; }
      // Show Me picks the chart for the saved view, as it does for any new tile.
      const choice = !query.detail && descriptor ? showMeFirstChoice(showMeInputFromQuery(query, showMeFactsFromDescriptor(descriptor as DatasetDescriptor))) : undefined;
      const view = query.detail || choice?.viz === 'table' ? 'table' : choice?.viz === 'single_value' ? 'kpi' : 'chart';
      void addComponent(view, source, query, title, (choice?.viz ?? 'table') as AppStudioBuildDraft['pages'][number]['layout']['items'][number]['viz']['type'], choice?.encoding);
    },
  });

  if (!draft) {
    return <div className="dql-studio-v2-loading">
      <style>{APP_STUDIO_V2_STYLES}</style>
      <button type="button" className="icon" onClick={goBack} aria-label="Back to Apps"><ArrowLeft size={18} /></button>
      <div><span className="loading-mark"><LayoutDashboard size={20} /></span><strong>{error ? 'Studio could not open' : initialDraftId ? 'Opening your App…' : baseAppId ? 'Preparing a safe edit draft…' : 'Opening Studio…'}</strong><small>{error ?? 'Your work stays private until you publish it.'}</small>{error ? <button type="button" onClick={() => { immediateStartRef.current = false; void createDraft(); }}>Try again</button> : null}</div>
    </div>;
  }


  // Catalog records known for the App's data: the canvas catalog plus what was resolved when it was added.
  const knownItems = [...Object.values(knownSourceItems), ...catalog];
  const appData = appDataItems(draft.sources, knownItems);
  const addDataBrowserProps = {
    ...(draftDomain ? { appDomain: draftDomain } : {}),
    domainOptions,
    disabled: busy,
    onAdd: addDataPlacesTiles ? addDataAndTile : addDataSource,
    ...(addDataPlacesTiles ? { onAddTile: addTileForSource } : {}),
    onRemove: (sourceId: string) => void removeDataSource(sourceId),
    fieldsEnabled: datasetTilesEnabled,
    onFieldsAdded: (sourceId: string, status: 'checked' | 'review' | 'draft') => void savedQueryFieldsAdded(sourceId, status),
    onCertified: (sourceId: string) => void afterDataCertified(sourceId),
  };
  /**
   * Quick choices → tiles (round-2 Q2): exactly the chosen tiles, composed as
   * ordinary field tiles on the open page in one change (and one undo step),
   * placed KPIs first, then charts. A new App also gets its name here when the
   * author left it empty: "<Domain> overview".
   */
  const buildQuickTiles = async (choices: QuickChoice[], target: 'app' | 'page'): Promise<boolean> => {
    if (!activePage) return false;
    const data = quickChoiceData(appData, draftDomain);
    const plan = quickChoiceTiles(data, choices);
    if (!plan.ok) {
      setQuickError(plan.error);
      return false;
    }
    setQuickError(null);
    setError(null);
    setBusy(true);
    setSavedMessage(`Adding ${plan.tiles.length} ${plan.tiles.length === 1 ? 'tile' : 'tiles'}…`);
    try {
      const previous = draft;
      let result = await api.composeAppBuild(draft.id, {
        mode: 'manual',
        expectedRevision: draft.revision,
        expectedProposalHash: draft.proposalHash,
        selections: plan.tiles.map((tile) => ({ sourceId: tile.sourceId, pageId: activePage.id, view: tile.view, query: tile.query, title: tile.title })),
      });
      const composedPage = result.draft.pages.find((page) => page.id === activePage.id);
      const added = new Set(result.tileIds);
      const spots = quickTileLayout((composedPage?.layout.items ?? []).filter((item) => !added.has(item.i)), plan.tiles, CANVAS_COLUMNS);
      const followUp: AppStudioDraftOperation[] = [];
      result.tileIds.forEach((tileId, index) => {
        const tile = composedPage?.layout.items.find((item) => item.i === tileId);
        const spec = plan.tiles[index];
        const spot = spots[index];
        if (tile && spec && spot) followUp.push({ type: 'update_tile', pageId: activePage.id, tileId, patch: { ...spot, viz: { ...tile.viz, type: spec.visualization } } });
      });
      if (composedPage) {
        // A page shown as a report or a custom layout shows the new tiles there too, at the end.
        const shownAs = composedPage.narrative?.presentation;
        const layout = shownAs === 'canvas' && composedPage.canvas?.html ? checkCanvasHtml(composedPage.canvas.html) : null;
        if (composedPage.canvas && layout && layout.issues.length === 0) {
          const nodes: CanvasNode[] = result.tileIds.map((tileId) => ({ kind: 'element', tag: 'dql-tile', attrs: [['tile', tileId]], children: [] }));
          followUp.push({ type: 'set_canvas', pageId: activePage.id, canvas: { ...composedPage.canvas, html: serializeCanvasNodes(insertCanvasNodes(parseCanvasHtml(layout.html), nodes).nodes), generatedBy: 'author' } });
        }
        if (shownAs === 'story' && composedPage.narrative) {
          const blocks = [...composedPage.narrative.blocks];
          const taken = new Set(blocks.map((block) => block.id));
          let n = blocks.length + 1;
          for (const tileId of result.tileIds) {
            if (blocks.some((block) => block.kind === 'tile' && block.tileId === tileId)) continue;
            while (taken.has(`b${n}`)) n += 1;
            taken.add(`b${n}`);
            blocks.push({ id: `b${n}`, kind: 'tile', tileId });
          }
          followUp.push({ type: 'set_narrative', pageId: activePage.id, narrative: { ...composedPage.narrative, blocks } });
        }
      }
      if (target === 'app' && !quickNameTyped) {
        const used = new Set(plan.tiles.map((tile) => tile.sourceId));
        const appName = quickStartAppName({ domainLabel: domainLabelOf(draftDomain), data: data.filter((entry) => used.has(entry.sourceId)) });
        if (appName !== result.draft.name) followUp.push({ type: 'set_name', name: appName });
      }
      if (followUp.length) {
        // Same undo step as the add.
        const patched = await api.patchAppBuild(result.draft.id, result.draft.revision, followUp, result.draft.proposalHash);
        result = { ...result, draft: patched.draft };
      }
      setDraft(result.draft);
      setName(result.draft.name);
      setUndoStack((items) => [...items.slice(-29), previous]);
      setRedoStack([]);
      setSelectedTileId(null);
      setFilterOfferTiles((current) => new Set([...current, ...result.tileIds.map((tileId) => `${activePage.id}:${tileId}`)]));
      setCopilotOpen(false);
      if (target === 'app') {
        setStage('canvas');
        setPanel('sources');
        setPanelOpen(typeof window === 'undefined' || window.innerWidth > 820);
      }
      setSavedMessage(`${plan.tiles.length} ${plan.tiles.length === 1 ? 'tile' : 'tiles'} added · loading data…`);
      previewSequenceRef.current += 1;
      setPreviewRunsByPage({});
      setFilterOptionsByPage({});
      await runPreviewForDraft(result.draft, activePage.id);
      return true;
    } catch (cause) {
      setQuickError(messageOf(cause));
      setSavedMessage('Quick tiles were not added');
      return false;
    } finally {
      setBusy(false);
    }
  };

  const openCanvas = () => {
    setStage('canvas');
    setPanel('sources');
    setPanelOpen(typeof window === 'undefined' || window.innerWidth > 820);
    const firstDataset = appData.find((item) => item.capabilities?.dataset);
    if (firstDataset) setChosenDatasetKey(firstDataset.id);
  };

  /** Build pages: the AI picks are settled; the canvas shows the proposed tiles for review. */
  const buildPagesFromAiData = () => {
    setStage('canvas');
    setPanel('sources');
    setPanelOpen(typeof window === 'undefined' || window.innerWidth > 820);
    setProposalPageId(null);
    setSavedMessage('Review the proposed tiles · nothing is saved until you apply');
  };
  /**
   * Pick data myself: leave AI's picks (or its plan still running) and pick
   * data by hand; the Data step stays open. A reply that arrives later is ignored.
   */
  const discardAiData = () => {
    aiPlanSequenceRef.current += 1;
    setBusy(false);
    setProposal(null);
    setAiActivity(null);
    setAiDataFlow(false);
    setProposalPageId(null);
    setSavedMessage(`${appStudioPlannerVoice(proposal, aiConnected) === 'keywords' ? 'Keyword suggestions' : 'AI proposal'} discarded · pick the data yourself`);
  };

  // Who makes a plan (design D4): the open proposal's provenance decides, else
  // the provider settings. Entry points that ask for a plan use the settings.
  const planVoice: AppStudioPlannerVoice = appStudioPlannerVoice(proposal, aiConnected);
  const planWords = appStudioPlannerWords(planVoice);
  const askVoice: AppStudioPlannerVoice = aiConnected === false ? 'keywords' : 'ai';
  const askWords = appStudioAskWords(askVoice);
  if (stage === 'data') {
    const aiStep = aiDataFlow && (proposal || aiActivity) ? {
      status: aiActivity?.status === 'running' ? 'running' as const : aiActivity?.status === 'error' ? 'error' as const : 'ready' as const,
      goal: proposalSummary?.frame?.goal || draft.frame.goal || prompt,
      ...(proposal && appStudioProposalAppName(proposal) ? { appName: appStudioProposalAppName(proposal) } : {}),
      ...(proposal && proposalSummary ? { model: appStudioAiDataModel(proposal, proposalSummary, selectedProposalSourceIds, knownItems) } : {}),
      activitySteps: planWords.activitySteps,
      activityIndex: aiActivityIndex,
      voice: planVoice,
      ...(onConnectAi ? { onConnectAi } : {}),
      ...(aiActivity?.error ? { activityError: aiActivity.error } : {}),
      ...(proposal && appStudioPlannerProvenanceLabel(proposal) ? { plannerLabel: appStudioPlannerProvenanceLabel(proposal) } : {}),
      busy,
      pickedSources: proposal ? appStudioPickedDraftSources(proposal, selectedProposalSourceIds) : [],
      onRemovePick: (sourceId: string) => setSelectedProposalSourceIds((current) => {
        const next = new Set(current);
        next.delete(sourceId);
        return next;
      }),
      onAddBack: (sourceId: string, reviewRequired: boolean) => void addSourceToAiProposal(sourceId, reviewRequired, undefined, true),
      onGenerateGap: (requirementId: string) => void generateAiGap(requirementId),
      onAnswer: (questionId: string, answerId: string) => void reviseAiProposal({ [questionId]: answerId }),
      onRevise: () => void requestAiProposal(draft, prompt, appStudioProposalRequiredSourceIds(selectedProposalSourceIds), true),
      onRetry: () => { if (aiActivity) retryAiActivity(aiActivity); },
      ...(proposal ? { onDismissActivityError: () => setAiActivity(null) } : {}),
      onBuildPages: buildPagesFromAiData,
      onDiscard: discardAiData,
    } : undefined;
    // Adding data while AI's picks are open makes it required and plans again;
    // removing it moves it to AI suggestions. Nothing is saved until Apply.
    const browser = aiStep ? {
      ...addDataBrowserProps,
      onAdd: (sourceId: string, options: { allowReview: boolean }) => addSourceToAiProposal(sourceId, options.allowReview, knownItems.find((item) => (item.sourceId ?? item.id) === sourceId), true),
      onRemove: aiStep.onRemovePick,
    } : addDataBrowserProps;
    const quickData = quickChoiceData(appData, draftDomain);
    return <div className="dql-studio-v2 studio-data-stage">
      <style>{APP_STUDIO_V2_STYLES}</style>
      <DataStep
        {...(quickStart && !aiStep ? { next: {
          label: 'Next: choose tiles',
          disabled: busy || quickData.length === 0,
          hint: quickData.length ? undefined : 'Add data with fields to choose tiles.',
          onClick: () => { setQuickError(null); setStage('quick'); },
        } } : {})}
        draft={draft}
        known={knownItems}
        error={error}
        onDismissError={() => setError(null)}
        {...(!aiStep && aiPlanFallback ? { aiFallback: {
          error: aiPlanFallback,
          onDismiss: () => setAiPlanFallback(null),
          onRetry: () => {
            setAiPlanFallback(null);
            setAiDataFlow(true);
            void requestAiProposal(draft, prompt, appData.map((item) => item.sourceId ?? item.id).slice(0, 12), false, true);
          },
        } } : {})}
        onBack={goBack}
        onOpenCanvas={openCanvas}
        onSkip={() => { setStage('canvas'); setPanel('sources'); }}
        browser={browser}
        {...(aiStep ? { ai: aiStep } : {})}
      />
      {datasetAuthoringProposal ? <ContextProposalReviewDrawer
        proposal={datasetAuthoringProposal}
        theme={themes[themeMode]}
        onClose={() => setDatasetAuthoringProposal(null)}
        onCommitted={finishDatasetAuthoringProposal}
      /> : null}
    </div>;
  }

  if (stage === 'quick') {
    return <div className="dql-studio-v2 studio-data-stage">
      <style>{APP_STUDIO_V2_STYLES}</style>
      <QuickStartStep
        appName={draft.name}
        data={quickChoiceData(appData, draftDomain)}
        busy={busy}
        error={quickError ?? error}
        onBack={goBack}
        onBackToData={() => { setQuickError(null); setStage('data'); }}
        onBuild={(choices) => void buildQuickTiles(choices, 'app')}
        {...(onConnectAi ? { onConnectAi } : {})}
      />
    </div>;
  }

  const editing = studioView === 'edit';
  const rightPane: 'none' | 'inspector' | 'settings' | 'ai' | 'draft' | 'proposal' = proposal || aiActivity
    ? 'proposal'
    : copilotOpen
      ? 'ai'
      : !editing
        ? 'none'
        : draftTile
          ? 'draft'
          : selectedTile
            ? 'inspector'
            : settingsOpen ? 'settings' : 'none';
  // Datasets known to the Studio: the App's own first, then the catalog (AI proposals may name others).
  const datasetItems = [...appData, ...catalog]
    .filter((item, index, all) => Boolean(item.capabilities?.dataset)
      && all.findIndex((other) => (other.sourceId ?? other.id) === (item.sourceId ?? item.id)) === index);
  // An open AI proposal (page plan or tile change) is drawn on the canvas.
  const proposalOperations = proposal
    ? operationsForSelectedAppStudioSources(proposal, selectedProposalSourceIds)
    : autopilotReview?.operations ?? null;
  const projectedPages = proposalOperations ? projectProposal(draft.pages, proposalOperations) : null;
  const projectedPage: ProposedPage | null = projectedPages
    ? (proposalPageId ? projectedPages.find((page) => page.id === proposalPageId) : undefined)
      ?? projectedPages.find((page) => page.id === activePage?.id && page.changeCount > 0)
      ?? projectedPages.find((page) => page.changeCount > 0)
      ?? projectedPages.find((page) => page.id === activePage?.id)
      ?? projectedPages[0]
      ?? null
    : null;
  /** Tiles can be dragged and resized on the Desktop canvas while editing a saved page. */
  const placedGrid = breakpoint === 'wide' && !projectedPage;
  // Story layout (RFC 0008 step 8).
  const storyMode = Boolean(activePage?.narrative?.presentation === 'story' && !projectedPage);
  // Governed HTML page (RFC 0008 step 9).
  const canvasMode = Boolean(activePage?.narrative?.presentation === 'canvas' && !projectedPage);
  const storyCatalog = previewRun ? buildStoryBindingCatalog(previewRun.tiles as StoryBindingTileInput[], Object.fromEntries((activePage?.layout.items ?? []).map((item) => [item.i, item.title]))) : {};
  const storyPageTiles = (activePage?.layout.items ?? []).filter((item) => !item.text).map((item) => ({ tileId: item.i, title: item.title || humanize(item.i) }));
  // Designing a layout needs a real AI provider (design D4).
  const storyDraftBlocked = aiConnected === false
    ? `${CONNECT_AI_ACTION} to design with AI.`
    : !previewRun
    ? 'Run the page first: the report is drafted from its latest complete results.'
    : previewRun.partial || previewRun.incomplete
      ? 'Run the whole page first: the last run covered only some tiles.'
      : null;
  // The auto-written Summary is something the author adds (D6); readers get it only then.
  const summaryAdded = pageShowsSummary(activePage?.metadata);
  const toggleSummary = async (on: boolean) => {
    if (!activePage) return;
    const { summary: _summary, ...metadata } = activePage.metadata;
    const next = await mutate([{ type: 'upsert_page', page: { ...activePage, metadata: on ? { ...metadata, summary: true } : metadata } }]);
    if (next) setSavedMessage(on ? SUMMARY_OPTION.added : SUMMARY_OPTION.removed);
  };
  const setPresentation = async (presentation: 'dashboard' | 'story' | 'canvas') => {
    if (!activePage) return;
    const current = activePage.narrative;
    if ((current?.presentation ?? 'dashboard') === presentation) return;
    const next = await mutate([{ type: 'set_narrative', pageId: activePage.id, narrative: { ...(current ?? { version: 1, blocks: [] }), version: 1, presentation } }]);
    if (next) setSavedMessage(`Page style: ${pageFormatLabel(presentation)}`);
  };
  const draftStory = async (instruction: string) => {
    if (!draft || !activePage || !previewRun || storyDraftBlocked) return;
    setStoryDrafting(true);
    setError(null);
    try {
      const result = await api.draftAppBuildStory(draft.id, activePage.id, previewRun.runId, instruction || undefined);
      if (!result.ok) throw new Error(result.error ?? 'The report could not be drafted.');
      setStoryProposal({ pageId: activePage.id, result });
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setStoryDrafting(false);
    }
  };
  const proposalForPage = storyProposal && storyProposal.pageId === activePage?.id ? storyProposal.result : null;
  const draftCanvas = async (instruction: string) => {
    if (!draft || !activePage || !previewRun || storyDraftBlocked) return;
    setCanvasDrafting(true);
    setError(null);
    try {
      const result = await api.draftAppBuildCanvas(draft.id, activePage.id, previewRun.runId, instruction || undefined);
      if (!result.ok) throw new Error(result.error ?? 'The page could not be designed.');
      setCanvasProposal({ pageId: activePage.id, result });
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setCanvasDrafting(false);
    }
  };
  const canvasProposalForPage = canvasProposal && canvasProposal.pageId === activePage?.id ? canvasProposal.result : null;
  // Numbers in a report or layout preview explain themselves, as readers will see them.
  const numberReceiptFor = (key: string) => numberReceiptInfo(storyCatalog[key], activePage?.layout.items ?? [], previewRun ?? null, undefined, storyCatalog);
  const renderCanvas = (canvas: NonNullable<typeof canvasProposalForPage>['canvas'], canvasEditing?: CanvasFrameEditing) => activePage ? (
    <CanvasPageFrame canvas={canvas} catalog={storyCatalog} items={activePage.layout.items} tiles={previewRun?.tiles ?? []} themeMode={themeMode} loading={previewing} {...(canvasEditing ? { editing: canvasEditing } : { onMark: (item, tile, row, pointer) => openMarkMenu(item, tile, row, pointer, []), receiptFor: numberReceiptFor })} />
  ) : null;
  const canvasArea = activePage ? (
    editing ? <div className="studio-canvas-page">
      {canvasProposalForPage ? <div className={`proposal-banner ${canvasProposalForPage.generatedBy === 'ai' ? '' : 'warn'}`} role="status">
        <Sparkles size={14} />
        <span>
          <strong>{canvasProposalForPage.generatedBy === 'ai' ? `Designed by ${canvasProposalForPage.model ?? 'AI'}` : 'A template from the data'}</strong>
          {' · '}{canvasProposalForPage.generatedBy === 'ai'
            ? `checked: no scripts, no network, every figure bound${canvasProposalForPage.attempts > 1 ? ' (second attempt)' : ''} · ${(canvasProposalForPage.elapsedMs / 1000).toFixed(0)} s.`
            : "the model's designs did not pass the check, so this is a plain layout from the page's values."}
          {' '}Nothing is saved until you apply.
        </span>
        <span className="proposal-banner-actions">
          <button type="button" className="primary" disabled={busy} onClick={() => { void mutate([{ type: 'set_canvas', pageId: activePage.id, canvas: canvasProposalForPage.canvas }]).then((next) => { if (next) { setCanvasProposal(null); setSavedMessage('Layout applied'); } }); }}>Apply</button>
          <button type="button" onClick={() => setCanvasProposal(null)}>Discard</button>
        </span>
      </div> : null}
      {canvasProposalForPage
        ? renderCanvas(canvasProposalForPage.canvas)
        : <CanvasEditor
          canvas={activePage.canvas}
          catalog={storyCatalog}
          pageTiles={storyPageTiles}
          disabled={busy}
          preview={renderCanvas}
          onChange={(canvas) => void mutate([{ type: 'set_canvas', pageId: activePage.id, canvas }])}
          onDraft={(instruction) => void draftCanvas(instruction)}
          drafting={canvasDrafting}
          draftBlockedReason={storyDraftBlocked}
          selectedTileId={selectedTileId}
          onSelectTile={(tileId) => { setSelectedTileId(tileId); setSettingsOpen(false); setTileMenuId(null); }}
        />}
    </div> : activePage.canvas ? renderCanvas(activePage.canvas) : <p className="studio-story-empty">This custom layout is empty.</p>
  ) : null;
  const storyArea = activePage ? (
    editing ? <div className="studio-story">
      {proposalForPage ? <div className={`proposal-banner ${proposalForPage.generatedBy === 'ai' ? '' : 'warn'}`} role="status">
        <Sparkles size={14} />
        <span>
          <strong>{proposalForPage.generatedBy === 'ai' ? `Drafted by ${proposalForPage.model ?? 'AI'}` : 'Drafted from the data'}</strong>
          {' · '}{proposalForPage.generatedBy === 'ai'
            ? `checked: every figure is bound${proposalForPage.attempts > 1 ? ' (second attempt)' : ''}; ${proposalForPage.sawValues ? 'the local model saw current values' : 'the model saw field names only'} · ${(proposalForPage.elapsedMs / 1000).toFixed(0)} s.`
            : `the model's drafts broke the rules, so this one was written from the page's values alone.`}
          {' '}Nothing is saved until you apply.
        </span>
        <span className="proposal-banner-actions">
          <button type="button" className="primary" disabled={busy} onClick={() => { void mutate([{ type: 'set_narrative', pageId: activePage.id, narrative: { ...proposalForPage.narrative, presentation: 'story' } }]).then((next) => { if (next) { setStoryProposal(null); setSavedMessage('Report applied'); } }); }}>Apply</button>
          <button type="button" onClick={() => setStoryProposal(null)}>Discard</button>
        </span>
      </div> : null}
      {proposalForPage
        ? <StoryView narrative={proposalForPage.narrative} catalog={storyCatalog} renderTile={(tileId) => renderStoryTile(tileId)} />
        : <StoryEditor
          narrative={activePage.narrative ?? { version: 1, presentation: 'story', blocks: [] }}
          catalog={storyCatalog}
          pageTiles={storyPageTiles}
          disabled={busy}
          renderTile={(tileId) => renderStoryTile(tileId)}
          onChange={(narrative) => void mutate([{ type: 'set_narrative', pageId: activePage.id, narrative }])}
          onDraft={(instruction) => void draftStory(instruction)}
          drafting={storyDrafting}
          draftBlockedReason={storyDraftBlocked}
          providerLabel={lastStoryModel}
        />}
    </div> : <StoryView narrative={activePage.narrative ?? { version: 1, presentation: 'story', blocks: [] }} catalog={storyCatalog} receiptFor={numberReceiptFor} renderTile={(tileId) => renderStoryTile(tileId)} />
  ) : null;
  const canArrange = editing && placedGrid;
  canvasKeyHandlerRef.current = (event) => {
    if (!editing || projectedPage || publishReviewOpen || deleteConfirmOpen) return;
    // The tile with keyboard focus wins over the selected one. Keys pressed
    // on a control inside a tile (a chart mark, a table row) stay with it.
    const element = event.target instanceof Element ? event.target : null;
    const card = element?.closest('[data-tile-id]') ?? null;
    const targetTileId = card?.getAttribute('data-tile-id') ?? selectedTileId;
    const shortcut = canvasShortcut(event, Boolean(targetTileId));
    if (!shortcut) return;
    const history = shortcut.kind === 'undo' || shortcut.kind === 'redo';
    if (!history && card && card !== element) return;
    const onCanvas = !element || element === document.body || Boolean(canvasRef.current?.contains(element));
    const inSettingsPanel = Boolean(selectedTileId && element?.closest('.studio-right.has-selection'));
    if (!canvasShortcutApplies(shortcut, { onCanvas, inSettingsPanel, key: event.key })) return;
    event.preventDefault();
    if (busy || gesture) return;
    void runCanvasShortcut(shortcut, targetTileId);
  };
  commitGestureRef.current = (finished) => {
    const message = finished.kind === 'move' ? 'Tile moved · preview preserved' : 'Tile resized · preview preserved';
    void commitCanvasLayout(finished.items, message).finally(() => {
      if (gestureRef.current === finished) gestureRef.current = null;
      setGesture((current) => current === finished || current?.committing ? null : current);
    });
  };
  const startGesture = (event: ReactPointerEvent<HTMLElement>, tile: AppStudioBuildDraft['pages'][number]['layout']['items'][number], kind: CanvasGesture['kind']) => {
    if (!canArrange || busy || gesture || event.button !== 0 || !activePage) return;
    if (kind === 'move' && (event.target as HTMLElement).closest('button, a, input, select, textarea, [role="menu"]')) return;
    const grid = gridRef.current;
    if (!grid) return;
    const origin = visibleItems.find((item) => item.i === tile.i);
    if (!origin) return;
    // A resize handle owns the press; a header press still moves focus, so an
    // open field elsewhere blurs and saves (the header does not select text).
    if (kind !== 'move') event.preventDefault();
    const width = grid.getBoundingClientRect().width;
    const next: CanvasGesture = {
      pageId: activePage.id,
      kind,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      columnPx: (width + CANVAS_GAP_PX) / CANVAS_COLUMNS,
      rowStepPx: rowPx + CANVAS_GAP_PX,
      origin,
      base: visibleItems,
      items: visibleItems,
      moved: false,
      committing: false,
    };
    gestureRef.current = next;
    setGesture(next);
    setSelectedTileId(tile.i);
    setTileMenuId(null);
  };
  // Declined tiles are not changes the author will apply.
  const proposalChangeCount = Math.max(0, (projectedPages?.reduce((total, page) => total + page.changeCount, 0) ?? 0)
    - (projectedPages?.reduce((total, page) => total + page.items.filter((item) => item.change === 'added' && skippedProposalTileIds.has(item.tile.i)).length, 0) ?? 0));
  const gridColumns = breakpoint === 'medium' ? 6 : breakpoint === 'narrow' ? 1 : 12;
  const datasetItemForSource = (sourceId?: string) => sourceId
    ? datasetItems.find((item) => (item.sourceId ?? item.id) === sourceId) ?? null
    : null;
  // The App data chosen in the Data pane: a Dataset (fields) or a saved query.
  const chosenAppData = chosenDatasetKey ? appData.find((item) => item.id === chosenDatasetKey) ?? null : null;
  const activeDatasetItem = (draftTile ? datasetItems.find((item) => item.id === draftTile.sourceKey) ?? null : null)
    ?? datasetItemForSource(selectedDatasetTile?.sourceId)
    ?? (chosenAppData?.capabilities?.dataset ? chosenAppData : null)
    ?? (chosenAppData ? null : appData.find((item) => item.capabilities?.dataset) ?? null);
  const activeAppData = activeDatasetItem ?? chosenAppData;
  const activeDescriptor = activeDatasetItem?.capabilities?.dataset as DatasetDescriptor | undefined;
  const fieldsAvailable = datasetTilesEnabled && Boolean(activeDatasetItem);
  const tileTarget = !draftTile && selectedDatasetTile && activeDatasetItem
    && (activeDatasetItem.sourceId ?? activeDatasetItem.id) === selectedDatasetTile.sourceId
    ? selectedDatasetTile
    : null;
  const dataPanelTarget: DataPanelTarget = draftTile
    ? { kind: 'draft', query: draftTile.query }
    : tileTarget
      ? { kind: 'tile', title: tileTarget.title || humanize(tileTarget.i), query: tileTarget.query! }
      : { kind: 'none' };
  const emptyDraft = (item: AppBlockRecommendation): DraftTileState => ({ sourceKey: item.id, query: EMPTY_TILE_QUERY, encoding: { version: 1, columns: [], rows: [] }, view: 'kpi', viewChosen: false, title: '' });
  /** "+ Add tile": always something a person can see (V3: on saved queries without fields it did nothing). */
  const openAddTile = () => {
    setStudioView('edit');
    setSelectedTileId(null);
    setCopilotOpen(false);
    setSettingsOpen(false);
    setPanel('sources');
    setPanelOpen(true);
    const step = addTileStep({
      appData,
      fieldsSource: activeDatasetItem,
      chosen: chosenAppData,
      datasetTilesEnabled,
      fieldsReadFailed: (item) => savedQueryFieldReads[item.sourceId ?? item.id]?.state === 'failed',
    });
    const focus = (selector: string) => window.setTimeout(() => document.querySelector<HTMLElement>(selector)?.focus(), 0);
    if (step.kind === 'build') {
      setDraftTile((current) => current ?? emptyDraft(step.source));
      focus('#studio-field-search');
    } else if (step.kind === 'add-data') {
      setAddDataOpen(true);
    } else if (step.kind === 'choose-data') {
      // The list of this App's data opens: pick one, then click its fields.
      setDataPickerRequest((count) => count + 1);
      setSavedMessage('New tile: choose its data, then click its fields');
    } else {
      // The saved query is chosen: its columns are read as fields, or it is offered as a Table, Chart or KPI.
      chooseDataset(step.source);
      // True whatever the read finds: its fields to click, or its whole result as a Table, Chart or KPI.
      setSavedMessage(step.kind === 'read-fields'
        ? `New tile from ${humanize(step.source.name)}: pick its fields, or add it as a Table, Chart or KPI`
        : `New tile: add ${humanize(step.source.name)} as a Table, Chart or KPI`);
      if (step.kind === 'add-as-is') focus('.saved-query-panel .source-view-options button');
    }
  };
  /** A field click builds the new tile, or edits the selected Dataset tile. */
  const pickField = (field: DatasetField) => {
    if (!activeDatasetItem || !activeDescriptor || !activePage) return;
    if (tileTarget?.query) {
      // Worked out from the tile as saved when this click's turn comes, never
      // from the screen: a quick second click lands on top of the first (round 3).
      const pageId = activePage.id;
      const tileId = tileTarget.i;
      const descriptor = activeDescriptor;
      void mutateFromLatest((current) => {
        const tile = current.pages.find((page) => page.id === pageId)?.layout.items.find((item) => item.i === tileId);
        if (!tile?.query) return null;
        const change = tileFieldClickPatch(tile, field, descriptor);
        if ('message' in change) { setSavedMessage(change.message); return null; }
        if ('error' in change) { setError(change.error); return null; }
        return [{ type: 'update_tile', pageId, tileId, patch: change.patch }];
      });
      return;
    }
    const base = draftTile && draftTile.sourceKey === activeDatasetItem.id ? draftTile : emptyDraft(activeDatasetItem);
    const ref = field.kind === 'measure' ? { measure: field.name } : { dimension: field.name };
    const encoding = encodingHas(base.encoding, ref) ? removeField(base.encoding, ref) : addFieldByClick(base.encoding, ref, isTimeField(field));
    const query = queryFromEncoding(encoding, base.query, descriptorTimeGrain(activeDescriptor));
    const next = { ...base, encoding, query };
    const keepView = base.viewChosen && datasetTileVisualizationCompatibility(query, draftVisualization(activeDescriptor, next)).compatible;
    // A field leaving the tile drops its sort; that is not the author's choice.
    setDraftTile(withDraftSortDefault(activeDescriptor, { ...base, query: next.query }, { ...next, view: keepView ? base.view : autoTileView(query, encoding, descriptorTimeField(activeDescriptor)), viewChosen: keepView }));
    setSelectedTileId(null);
    setCopilotOpen(false);
    setSettingsOpen(false);
  };
  const chooseDataset = (item: AppBlockRecommendation) => {
    setChosenDatasetKey(item.id);
    // Counted as a save in flight: Publish waits for the App's copy to refresh (C1).
    if (datasetTilesEnabled && savedQueryNeedsFields(item) && !savedQueryFieldReads[item.sourceId ?? item.id]) void saveGate.track(readSavedQueryFieldsIntoApp(item).catch(() => undefined));
    setSelectedTileId(null);
    setDraftTile((current) => current && item.capabilities?.dataset ? emptyDraft(item) : null);
  };
  const commitDraftTile = async () => {
    if (!draftTile || !activeDatasetItem) return;
    const committed = draftTile;
    const title = committed.title.trim() || defaultTileTitle(committed.query, humanize);
    const visualization = activeDescriptor ? draftVisualization(activeDescriptor, committed) : undefined;
    // A new pivot asks for its totals from the start.
    const query = visualization === 'pivot' ? withPivotRollups(withoutRowLimit(committed.query), committed.encoding, undefined) : committed.query;
    // The draft leaves at once (round 3): the next field click starts a new
    // tile while this one is saved and run, instead of landing on it (a KPI
    // turned into a bar chart by a click made a second too soon).
    setDraftTile(null);
    setSelectedTileId(null);
    const added = activeDescriptor
      ? await addComponent(committed.view, activeDatasetItem, query, title, visualization as AppStudioBuildDraft['pages'][number]['layout']['items'][number]['viz']['type'], committed.encoding, 'field_draft')
      : await addComponent(committed.view, activeDatasetItem, committed.query, title, tileVisualization(committed.query, committed.view), undefined, 'field_draft');
    // Not added: the tile comes back as it was, unless a new one was started.
    if (!added) setDraftTile((current) => current ?? committed);
  };
  // No AI provider, no AI controls on tiles (round 3): Quick tiles and Tile
  // settings stay; the ✦ button and "Change with AI" would only open a dead end.
  const tileAiAvailable = aiConnected !== false;
  /** Whether a tile's "…" menu has anything in it: everything while editing; in Preview, a tile built from fields. */
  const tileHasMenu = (tile: { query?: unknown }) => editing || Boolean(tile.query);
  const askAiAboutTile = (tileId: string) => {
    selectAppAutopilotTile(tileId);
    setAiScope('tile');
    setCopilotOpen(true);
    setTileMenuId(null);
  };
  const deviceOptions: Array<[StudioPreviewMode, string, typeof Monitor]> = [
    ['auto', 'Fit to window', LayoutDashboard],
    ['wide', 'Desktop', Monitor],
    ['medium', 'Tablet', PanelRight],
    ['narrow', 'Phone', Smartphone],
  ];
  /** A tile embedded in the story, drawn with the canvas card at full width. */
  const renderStoryTile = (tileId: string) => {
    const tile = activePage?.layout.items.find((item) => item.i === tileId);
    return tile ? <div className="studio-page-grid story-embed">{renderTile({ ...tile, w: 12 }, 'story-embed')}</div> : null;
  };
  tileHandlersRef.current = { applyDatasetCrossFilter, exploreDatasetHierarchy, returnFromDatasetHierarchy, navigateFromDatasetTile, linkDatasetTileField, openMarkMenu, previewRun };
  const tileHandlers = () => tileHandlersRef.current!;
  const renderTile = (tile: AppStudioBuildDraft['pages'][number]['layout']['items'][number], extraClass = '', badge: ReactNode = null, placed = false) => {
    return (
                <article
                  key={tile.i}
                  role="group"
                  aria-label={`App tile: ${tile.title || humanize(tile.i)}`}
                  data-tile-id={tile.i}
                  tabIndex={editing && !projectedPage ? 0 : undefined}
                  className={`studio-component-card ${extraClass} ${editing && selectedTileId === tile.i ? 'selected' : ''} ${gesture?.origin.i === tile.i ? 'gesturing' : ''} ${tile.text ? 'text-tile' : ''} ${tileMenuId === tile.i ? 'menu-open' : ''}`}
                  style={placed
                    ? { gridColumn: `${tile.x + 1} / span ${tile.w}`, gridRow: `${tile.y + 1} / span ${tile.h}` }
                    : { '--studio-tile-width': Math.min(tile.w, breakpoint === 'medium' ? 6 : breakpoint === 'narrow' ? 1 : 12), minHeight: tile.text ? undefined : breakpoint === 'narrow' ? Math.max(180, tile.h * 58) : Math.max(150, tile.h * 68) } as CSSProperties}
                  onClick={() => { if (!editing || projectedPage) return; setSelectedTileId(tile.i); setDraftTile(null); setSettingsOpen(false); setCopilotOpen(false); }}
                >
                  <header onPointerDown={placed ? (event) => startGesture(event, tile, 'move') : undefined}>
                    {editing ? <span className="drag-handle" aria-hidden="true" title={canArrange ? 'Drag to move. Arrow keys move the selected tile.' : undefined}>⠿</span> : null}
                    {badge}
                    <strong title={tile.title || humanize(tile.i)}>{tile.title || humanize(tile.i)}</strong>
                    {/* "Rolled up from a saved query" sits behind an icon, never over the value. */}
                    <TileAdaptedNote run={previewRun?.tiles.find((item) => item.tileId === tile.i)} />
                    {(() => {
                      const trust = studioTrust && activePage ? appTileTrustFor(studioTrust, activePage.id, tile.i)?.trust : undefined;
                      if (!trust) return tile.text ? null : <span className={`trust-dot ${tile.trustState === 'certified' ? 'certified' : 'review_required'}`} title={trustLabel(tile.trustState)} />;
                      const tone = trust.state === 'certified' && !trust.warning ? 'certified' : 'review_required';
                      // "Certified by Kranthi · 21 Oct", never a bare "Certified" (F03).
                      const words = trust.state === 'certified' ? trust.byline ?? trust.label : trust.label;
                      const dot = <span className={`trust-dot ${tone}`} data-trust={trust.state} role="img" aria-label={words} title={`${words}: ${trust.detail}`} />;
                      // Certified, and the old report differs since: the warning sits next to it, on the tile.
                      if (!trust.warning) return dot;
                      // The canvas header is one line: the short words, with the full sentence as its name and tooltip.
                      return <>{dot}<span className="tile-trust-warning" role="status" aria-label={trust.warning} title={`${trust.warning}${trust.warningDetail ? `: ${trust.warningDetail}` : ''}. The receipt keeps what was true when it was certified.`}><AlertTriangle size={11} aria-hidden="true" />{trust.warningShort ?? trust.warning}</span></>;
                    })()}
                    <div className={`tile-tools ${tileMenuId === tile.i ? 'open' : ''}`} onClick={(event) => event.stopPropagation()}>
                      {editing && tileAiAvailable && tile.sourceId && tile.query ? <button type="button" className={`studio-autopilot-target ${selectedDatasetTile?.i === tile.i ? 'on' : ''}`} aria-pressed={selectedDatasetTile?.i === tile.i} aria-label="Change with AI" title="Change with AI" onClick={() => askAiAboutTile(tile.i)}><Sparkles size={13} /></button> : null}
                      {tile.query ? <button type="button" className={`studio-tile-dql-toggle ${dqlTileId === tile.i ? 'on' : ''}`} aria-pressed={dqlTileId === tile.i} aria-label="View DQL" title="View DQL" onClick={() => setDqlTileId((current) => current === tile.i ? null : tile.i)}><Code2 size={13} /></button> : null}
                      {/* In Preview only a tile built from fields has actions (its DQL, asking about it): no empty menu on the others. */}
                      {tileHasMenu(tile) ? <button type="button" className="tile-more" aria-label="Tile actions" aria-haspopup="menu" aria-expanded={tileMenuId === tile.i} title="More" onClick={() => setTileMenuId((current) => current === tile.i ? null : tile.i)}><MoreHorizontal size={14} /></button> : null}
                      {tileMenuId === tile.i && tileHasMenu(tile) ? <div className="tile-menu" role="menu">
                        {tile.query ? <button type="button" role="menuitem" onClick={() => { setDqlTileId(tile.i); setTileMenuId(null); }}><Code2 size={14} /> View DQL and SQL</button> : null}
                        {tileAiAvailable && tile.sourceId && tile.query ? <button type="button" role="menuitem" onClick={() => askAiAboutTile(tile.i)}><Sparkles size={14} /> {editing ? 'Change with AI' : 'Ask about this tile'}</button> : null}
                        {editing ? <button type="button" role="menuitem" onClick={() => { setSelectedTileId(tile.i); setTileMenuId(null); setCopilotOpen(false); }}><Settings2 size={14} /> Tile settings</button> : null}
                        {editing && driverProbeFor(tile, previewRun?.tiles.find((item) => item.tileId === tile.i)) ? <button type="button" role="menuitem" onClick={() => { setTileMenuId(null); void addDriverTile(tile.i); }}><Activity size={14} /> Explain the latest change</button> : null}
                        {editing && advancedAnalytics && !tile.forecast && forecastDefinitionFor(tile) ? <button type="button" role="menuitem" onClick={() => { setTileMenuId(null); void addForecastTile(tile.i); }}><TrendingUp size={14} /> Add a forecast</button> : null}
                        {editing ? <button type="button" role="menuitem" onClick={() => { setTileMenuId(null); void duplicateTile(tile.i); }}><Copy size={14} /> Duplicate <kbd>{modifierKeyLabel()}D</kbd></button> : null}
                        {editing ? <><hr /><button type="button" role="menuitem" className="danger" onClick={() => { setTileMenuId(null); void removeTile(tile.i); }}><Trash2 size={14} /> Remove tile <kbd>Del</kbd></button></> : null}
                      </div> : null}
                    </div>
                  </header>
                  {/* "Not filtered by …" in Edit and Preview, from the run's filter
                      report, or the page's stored choice when the run predates it. */}
                  {activePage ? (() => {
                    // A tile just added that can take a page filter offers it in one click; the
                    // default stays "Not filtered by …" until the author chooses Apply.
                    const offers = editing && !projectedPage ? pendingTileFilterOffers(activePage.id, tile.i) : [];
                    const offered = new Set(offers.map((offer) => offer.filterId));
                    return <>
                      {offers.map((offer) => <div key={`offer:${offer.filterId}`} className="tile-filter-notice tile-filter-offer" role="note" data-testid="tile-filter-offer" onClick={(event) => event.stopPropagation()}>
                        <Filter size={11} />
                        <span title={`${offer.filterLabel} filter can apply to this tile${offer.via ? ` through its ${offer.via} join` : ''}. It is not linked until you choose Apply.`}><strong>{offer.filterLabel} filter can apply to this tile</strong>{offer.via ? ` · via ${offer.via}` : ''}</span>
                        <button type="button" disabled={busy} onClick={() => void applyTileFilterOffer(offer)} aria-label={`Apply the ${offer.filterLabel} filter to ${tile.title || humanize(tile.i)}`}>Apply</button>
                        <button type="button" className="quiet" onClick={() => setDismissedFilterOffers((current) => new Set([...current, `${offer.pageId}:${offer.tileId}:${offer.filterId}`]))} aria-label={`Keep ${tile.title || humanize(tile.i)} unfiltered by ${offer.filterLabel}`} title="Keep unfiltered">Not now</button>
                      </div>)}
                      {studioTileFilterNotices({ page: activePage, tile, run: previewRun?.tiles.find((item) => item.tileId === tile.i), values: previewVariables, mode: editing ? 'edit' : 'preview' })
                        .filter((notice) => !offered.has(notice.filterId))
                        .map((notice) => <div key={notice.key} className="tile-filter-notice" role="note" title={`${notice.label}. ${notice.detail}`}><Filter size={11} /><span><strong>{notice.label}</strong> · {notice.detail}</span></div>)}
                      {/* A name grouped without a key may merge namesakes (new-user round 3, problem 4). */}
                      {(previewRun?.tiles.find((item) => item.tileId === tile.i)?.dataset?.nameWarnings ?? []).map((warning) => <div key={`names:${warning.field}`} className="tile-filter-notice tile-name-warning" role="note" data-testid="tile-name-warning" title={warning.message}><AlertTriangle size={11} /><span><strong>Names may repeat</strong> · {warning.message}</span></div>)}
                    </>;
                  })() : null}
                  {(() => { const retired = retiredTileNotice(previewRun?.tiles.find((item) => item.tileId === tile.i)); return retired ? <div className="tile-filter-notice retired" role="note" title={retired.detail}><Archive size={11} /><span><strong>{retired.label}</strong></span></div> : null; })()}
                  {dqlTileId === tile.i ? <div className="studio-tile-dql" onClick={(event) => event.stopPropagation()}>{(() => { const runTile = previewRun?.tiles.find((item) => item.tileId === tile.i); const evidence = runTile && tile.query && isCurrentDatasetTileEvidence(tile, runTile) ? presentDatasetTileEvidence(runTile) : undefined; return evidence ? <DatasetTileExecutionEvidence presentation={evidence} /> : <p>Run a preview to see the field query and the SQL it compiled to.</p>; })()}</div> : null}
                  {tile.text ? <div className={tile.viz.type === 'heading' ? 'tile-heading' : 'tile-text'}>{studioTextTileLines(tile.text.markdown).map((line, index) => line.heading ? <strong key={index} className="tile-text-title">{renderInlineMarkdown(line.text, themes[themeMode])}</strong> : <p key={index}>{renderInlineMarkdown(line.text, themes[themeMode])}</p>)}</div> : <div className="studio-tile-preview-interactions" onClick={(event) => event.stopPropagation()}><MemoStudioTilePreview tile={tile} run={previewRun?.tiles.find((item) => item.tileId === tile.i)} loading={previewing} themeMode={themeMode} chartHeight={placed ? tileBodyHeight(tile.h, rowPx) : undefined} crossFilterFields={datasetCrossFilterFields(activePage!, tile)} activeCrossFilters={previewCrossFilters} onSelectDatasetMark={(field, values) => tileHandlers().applyDatasetCrossFilter(tile, field, values)} onDrillDatasetMark={(candidate, row) => tileHandlers().exploreDatasetHierarchy(tile, candidate, row)} onDrillBack={() => tileHandlers().returnFromDatasetHierarchy(tile.i)} onNavigate={() => tileHandlers().navigateFromDatasetTile(tile)} hasNavigation={Boolean(activePage!.interactions?.navigate?.some((interaction) => interaction.fromTile === tile.i))} linkProposal={editing ? datasetLinkProposal(activePage!, tile) : undefined} sourceLabel={draft.sources.find((source) => source.id === tile.sourceId)?.capabilities?.dataset?.label} onLinkField={() => tileHandlers().linkDatasetTileField(tile)} onMark={(row, at, candidates) => tileHandlers().openMarkMenu(tile, tileHandlers().previewRun?.tiles.find((item) => item.tileId === tile.i), row, at, candidates)} /></div>}
                  {placed && canArrange ? <>
                    <span className="tile-resize-handle e" aria-hidden="true" onPointerDown={(event) => { event.stopPropagation(); startGesture(event, tile, 'resize-e'); }} />
                    <span className="tile-resize-handle s" aria-hidden="true" onPointerDown={(event) => { event.stopPropagation(); startGesture(event, tile, 'resize-s'); }} />
                    <span className="tile-resize-handle se" aria-hidden="true" title="Drag to resize. Shift + arrow keys resize the selected tile." onPointerDown={(event) => { event.stopPropagation(); startGesture(event, tile, 'resize'); }} />
                  </> : null}
                </article>
  );
  };


  return (
    <div className={`dql-studio-v2 ${projectedPages ? 'has-proposal' : ''} studio-${studioView} right-${rightPane}`}>
      <style>{APP_STUDIO_V2_STYLES}</style>
      <header className="studio-topbar">
        <div className="studio-brand"><button type="button" className="ghost-icon" onClick={goBack} aria-label="Back to Apps" title="Back to Apps"><ArrowLeft size={16} /></button><span className="mark"><LayoutDashboard size={15} /></span><div><input aria-label="App name" value={name || draft.name} onChange={(event) => setName(event.target.value)} onBlur={() => { if (name.trim() && name.trim() !== draft.name) void mutate([{ type: 'set_name', name: name.trim() }]); }} /><small>{savedMessage}</small></div></div>
        <nav className="page-nav" aria-label="App pages">
          {projectedPages ? projectedPages.map((page) => <button key={page.id} type="button" className={`${projectedPage?.id === page.id ? 'on' : ''} ${page.isNew ? 'proposed-page' : ''}`} aria-current={projectedPage?.id === page.id ? 'page' : undefined} onClick={() => { setProposalPageId(page.id); if (!page.isNew) setActivePageId(page.id); }}>{page.title}{page.changeCount ? <span className="change-dot" aria-label={`${page.changeCount} proposed ${page.changeCount === 1 ? 'change' : 'changes'}`} /> : null}</button>) : draft.pages.map((page) => <button key={page.id} type="button" className={activePage?.id === page.id ? 'on' : ''} aria-current={activePage?.id === page.id ? 'page' : undefined} onClick={() => { setActivePageId(page.id); setSelectedTileId(null); setTileMenuId(null); setDraftTile(null); }}>{page.metadata.title}</button>)}
          {editing && !projectedPages ? <button type="button" className="ghost-icon" onClick={() => void addPage()} aria-label="Add page" title="Add page"><Plus size={15} /></button> : null}
        </nav>
        <div className="studio-actions">
          {/* The App's one tile count (F04): the same answer as Publish, the Apps card and the reader. */}
          {studioTrust?.text ? <span className={`studio-trust-count ${studioTrust.allCertified ? 'certified' : 'partial'}`} role="status" title="How many of this App's tiles are certified. Each tile says Certified (by whom, and when) or Not certified yet."><ShieldCheck size={13} aria-hidden="true" />{studioTrust.text}</span> : null}
          {studioTrust?.warnings ? <span className="studio-trust-count studio-trust-warning" role="status" title="The old report was compared again after these tiles were certified, and it differs. Each tile says so next to Certified."><AlertTriangle size={13} aria-hidden="true" />{studioTrust.warningText}</span> : null}
          {editing ? <div className="history">
            <button type="button" className="ghost-icon" disabled={!undoStack.length || busy} onClick={() => void undo()} aria-label="Undo" title="Undo"><Undo2 size={15} /></button>
            <button type="button" className="ghost-icon" disabled={!redoStack.length || busy} onClick={() => void redo()} aria-label="Redo" title="Redo"><Redo2 size={15} /></button>
          </div> : null}
          <div className="mode-toggle" role="group" aria-label="Studio mode">
            <button type="button" className={editing ? 'on' : ''} aria-pressed={editing} onClick={() => setStudioView('edit')}>Edit</button>
            <button type="button" className={!editing ? 'on' : ''} aria-pressed={!editing} onClick={() => { setStudioView('view'); setSelectedTileId(null); setSettingsOpen(false); setTileMenuId(null); }} title="See the page exactly as readers will">Preview</button>
          </div>
          <button type="button" className="preview" onClick={() => void runPreview()} disabled={previewing || runWaitingForSaves} aria-busy={previewing || runWaitingForSaves} aria-label={previewing ? 'Running preview' : runWaitingForSaves ? 'Saving changes, then running preview' : 'Run preview'} title="Run every tile on this page again"><Play size={13} /><span>{previewing ? 'Running…' : runWaitingForSaves ? 'Saving…' : 'Run'}</span></button>
          <button type="button" className={`copilot ${copilotOpen ? 'on' : ''}`} onClick={() => { if (!copilotOpen) setAiScope(selectedDatasetTile && askVoice !== 'keywords' ? 'tile' : 'page'); setCopilotOpen((open) => !open); }} aria-pressed={copilotOpen} aria-label={askWords.toolbar} title={askVoice === 'keywords' ? 'Add a total, a trend or a top list from this App’s data' : undefined}>{askVoice === 'keywords' ? <LayoutGrid size={14} /> : <Sparkles size={14} />}<span>{askWords.toolbar}</span></button>
          <button type="button" className="publish" onClick={() => void publishFromToolbar()} disabled={publishPhase !== null} aria-busy={publishPhase !== null} aria-label={`Review and publish to Project${publishStepCount ? `, ${publishStepCount} ${publishStepCount === 1 ? 'fix' : 'fixes'} needed` : ''}`}><span>{publishPhase === 'saving' ? 'Saving changes…' : publishPhase === 'checking' ? 'Checking…' : 'Publish'}</span>{publishStepCount && !publishPhase ? <small>{publishStepCount} {publishStepCount === 1 ? 'fix' : 'fixes'}</small> : null}</button>
          <button type="button" className="ghost-icon overflow-button" aria-label="More draft actions" aria-expanded={actionsOpen} onClick={() => setActionsOpen((open) => !open)}><MoreHorizontal size={17} /></button>
          {actionsOpen ? <div className="studio-overflow-menu" role="menu">
            <small>Preview size</small>
            {deviceOptions.map(([id, label, Icon]) => <button key={id} type="button" role="menuitemradio" aria-checked={previewMode === id} className={previewMode === id ? 'on' : ''} onClick={() => { setPreviewMode(id); setActionsOpen(false); }}><Icon size={14} /> {label}{previewMode === id ? <Check size={13} className="menu-check" /> : null}</button>)}
            <hr />
            <button type="button" role="menuitem" disabled={!activePage?.layout.items.length || busy} onClick={() => { setActionsOpen(false); void arrangePage(); }}><LayoutDashboard size={14} /> Tidy page layout</button>
            <button type="button" role="menuitem" onClick={() => { setActionsOpen(false); setStudioView('edit'); setSelectedTileId(null); setCopilotOpen(false); setSettingsOpen(true); }}><Settings2 size={14} /> App settings</button>
            <AppHistoryMenuItem onOpen={() => { setActionsOpen(false); setHistoryOpen(true); }} />
            <hr />
            <button type="button" role="menuitem" className="danger" onClick={() => { setActionsOpen(false); setDeleteConfirmOpen(true); }}><Trash2 size={14} /> Delete draft</button>
          </div> : null}
        </div>
      </header>

      {editing ? <aside className="studio-left">
        <nav role="tablist" aria-label="Build panel">
          {([
            ['sources', 'Data'], ['pages', 'Pages'], ['filters', 'Filters'],
          ] as const).map(([id, label]) => <button key={id} type="button" role="tab" aria-selected={panel === id} className={panel === id && panelOpen ? 'on' : ''} onClick={() => { if (window.innerWidth <= 820 && panel === id) setPanelOpen((open) => !open); else { setPanel(id); setPanelOpen(true); } }}>{label}</button>)}
        </nav>
        <section className={`left-content ${panelOpen ? 'open' : ''}`}>
          <button type="button" className="mobile-drawer-close" onClick={() => setPanelOpen(false)} aria-label="Close Studio drawer"><X size={16} /></button>
          {panel === 'pages' ? <PagesPanel draft={draft} activePageId={activePage?.id} onOpen={setActivePageId} onAdd={() => void addPage()} template={draft.template} onApplyTemplate={(nextTemplate) => void applyTemplate(nextTemplate)} /> : null}
          {panel === 'sources' ? <DataPanel
            appData={appData}
            active={activeAppData}
            target={dataPanelTarget}
            disabled={busy || previewing}
            loading={catalogLoading}
            datasetTilesEnabled={datasetTilesEnabled}
            onChoose={chooseDataset}
            onPickField={pickField}
            onAddData={() => setAddDataOpen(true)}
            onAddSavedQuery={(item, kind) => void addComponent(kind, item)}
            onAddContent={(kind) => void addComponent(kind, null)}
            summaryAdded={summaryAdded}
            onToggleSummary={() => void toggleSummary(!summaryAdded)}
            {...(activeDatasetItem && datasetSourceAuthoringModel(activeDatasetItem) ? { onAuthorDataset: openDatasetAuthoring } : {})}
            {...(activeDatasetItem?.sourceId && draft.pages.some((page) => page.layout.items.some((tile) => tile.query && tile.sourceId === activeDatasetItem.sourceId)) ? { onRefreshBinding: (item: AppBlockRecommendation) => { if (item.sourceId) void refreshDatasetBinding(item.sourceId); } } : {})}
            {...(datasetTilesEnabled ? { onMakeRowLevel: setSavedQueryFields } : {})}
            onCertify={(item: AppBlockRecommendation) => setCertifyReview({ sourceId: item.sourceId ?? item.id, name: item.name })}
            onCertifyJoin={(item: AppBlockRecommendation, join: DatasetJoin) => openJoinCertify(item.sourceId ?? item.id, join, humanize(item.name))}
            {...(activeAppData && savedQueryFieldReads[activeAppData.sourceId ?? activeAppData.id] ? { fieldsStatus: savedQueryFieldReads[activeAppData.sourceId ?? activeAppData.id] } : {})}
            pickerRequest={dataPickerRequest}
          /> : null}
          {panel === 'filters' ? <FiltersPanel draft={draft} activePageId={activePage?.id} catalog={catalog} candidates={filterCandidates} runtimeFilterFields={runtimeFilterFields} previewRunsByPage={previewRunsByPage} previewing={previewing} disabled={busy || previewing} onRunPreview={() => void runPreview()} onSave={(configuration) => void saveFilter(configuration)} onRemove={(id) => void removeFilter(id)} /> : null}
        </section>
      </aside> : null}

      <main ref={workspaceRef} className="studio-workspace">
        {error ? <StudioErrorBanner error={error} floating onDismiss={dismissStudioError} onRefresh={() => void reloadLatestDraft()} {...(publishBlockedBy !== null && publishBlockedBy === error ? { lead: PUBLISH_SAVE_FAILED_LEAD, action: { label: 'Try again', onClick: () => void retrySaveThenPublish() } } : {})} {...(sourceSwitchProblem && sourceSwitchProblem.message === error ? { technical: sourceSwitchProblem.technical, actions: sourceSwitchActions(sourceSwitchProblem) } : {})} /> : null}
        <div className={`studio-canvas-frame ${breakpoint} preview-mode-${previewMode}`}>
          <section ref={canvasRef} className="studio-canvas" aria-label="App page" onClick={(event) => { if (event.target === event.currentTarget) { setSelectedTileId(null); setTileMenuId(null); } }}>
            <header className="studio-page-heading">
              <div><h1>{projectedPage?.title ?? activePage?.metadata.title ?? 'Overview'}</h1>{!projectedPage?.isNew && activePage?.metadata.description ? <p>{activePage.metadata.description}</p> : null}</div>
              {editing && !projectedPages && activePage ? <PageFormatPicker value={canvasMode ? 'canvas' : storyMode ? 'story' : 'dashboard'} disabled={busy} onChange={(format) => void setPresentation(format)} /> : null}
              {editing && !projectedPages && !storyMode && !canvasMode ? <button type="button" className="add-tile" onClick={openAddTile}><Plus size={14} /> Add tile</button> : null}
            </header>
            {(activePage?.filters ?? []).length ? <div className="studio-page-filterbar">{activePage!.filters!.map((filter) => <StudioFilterControl key={filter.id} filter={filter} availability={activeFilterOptions[filter.id]} searchSource={datasetOptionSource(filter as never, (activePage as { datasets?: never }).datasets)} value={previewVariables[filter.id] ?? filter.default} applying={previewing} onChange={(value) => applyFilterValue(filter, value)} />)}</div> : null}
            {previewCrossFilters.length ? <div className="studio-mark-filterbar" role="status" aria-label="Selected result marks"><span>Selected marks</span>{previewCrossFilters.map((filter) => <button key={`${filter.fromTileId}:${filter.field}`} type="button" onClick={() => removeDatasetCrossFilter(filter.fromTileId, filter.field)}>{humanize(filter.field)}: {filter.values.map(String).join(', ')} <X size={11} /></button>)}<button type="button" className="clear" onClick={clearDatasetCrossFilters}>Reset marks</button></div> : null}
            {/* What readers get above the tiles: Preview shows all of it, Edit only the Summary (D6). */}
            {activePage && !projectedPage && !canvasMode && !storyMode ? <ReaderPreviewParts
              parts={readerPageParts({ summary: summaryAdded, hasDataTiles: pageHasDataTiles(activePage), mayAsk: true }).filter((part) => editing ? part === 'summary' : true)}
              appName={name || draft.name}
              items={activePage.layout.items}
              run={previewRun}
              {...(editing ? { onRemoveSummary: () => void toggleSummary(false) } : {})}
              onAskInPreview={() => setSavedMessage('Readers ask about this page here once it is published. Questions are not sent from Preview.')}
              {...(aiConnected !== undefined ? { aiConnected } : {})}
            /> : null}
            {previewRun?.incomplete ? <div className="studio-preview-incomplete" role="status" aria-label="Incomplete preview">
              <strong>Preview incomplete · {previewRun.tiles.filter((tile) => tile.status === 'ok').length}/{previewRun.tiles.length} tiles ready</strong>
              <span>{previewRun.incomplete.message}</span>
            </div> : null}
            {autopilotTileSelectionRequested && !selectedDatasetTile ? <div className="studio-autopilot-selection-hint" role="status">
              <strong>Choose a tile to change with AI</strong>
              <span>{TILE_AI_HINT} Clicking a chart keeps its own behavior and does not select the tile.</span>
            </div> : null}
            {projectedPage ? <div className={`proposal-banner ${proposalSummaryText(projectedPage).removed ? 'warn' : ''}`} role="status"><Sparkles size={14} /><span><strong>{planWords.bannerLabel}</strong> · {proposalSummaryText(projectedPage).text}. Nothing is saved until you apply.</span></div> : null}
            {/* A report or custom layout shows the tile being built above it; Add to page puts it at the end. */}
            {(canvasMode || storyMode) && editing && draftTile && activeDescriptor ? <div className="studio-draft-slot"><DraftTileCard sourceId={activeDatasetItem?.sourceId ?? activeDatasetItem?.id} descriptor={activeDescriptor} draft={draftTile} themeMode={themeMode} onResult={setDraftResult} onRefusal={setDraftRefusal} /></div> : null}
            {canvasMode ? canvasArea : storyMode ? storyArea : <>
            {/* On the placed grid the tile being built sits above the page, where
                it is seen first, instead of taking an automatic cell below it. */}
            {placedGrid && editing && draftTile && activeDescriptor ? <div className="studio-draft-slot"><DraftTileCard sourceId={activeDatasetItem?.sourceId ?? activeDatasetItem?.id} descriptor={activeDescriptor} draft={draftTile} themeMode={themeMode} onResult={setDraftResult} onRefusal={setDraftRefusal} /></div> : null}
            <div
              ref={gridRef}
              className={`studio-page-grid ${placedGrid ? 'placed' : ''} ${gesture ? 'arranging' : ''}`}
              style={placedGrid ? { gridAutoRows: `${rowPx}px` } : undefined}
              aria-describedby={canArrange && visibleItems.length ? 'studio-canvas-keys' : undefined}
            >
              {!placedGrid && editing && draftTile && activeDescriptor ? <DraftTileCard sourceId={activeDatasetItem?.sourceId ?? activeDatasetItem?.id} descriptor={activeDescriptor} draft={draftTile} themeMode={themeMode} onResult={setDraftResult} onRefusal={setDraftRefusal} /> : null}
              {projectedPage ? projectedPage.items.map((item) => item.change === 'added' || item.change === 'updated'
                ? <ProposedTileCard
                  key={item.tile.i}
                  tile={item.tile}
                  change={item.change}
                  before={item.before}
                  descriptor={datasetItemForSource(item.tile.sourceId)?.capabilities?.dataset as DatasetDescriptor | undefined}
                  columns={gridColumns}
                  themeMode={themeMode}
                  kept={!skippedProposalTileIds.has(item.tile.i)}
                  onToggleKept={proposal?.proposedTileIds?.includes(item.tile.i)
                    ? () => setSkippedProposalTileIds((current) => {
                      const next = new Set(current);
                      if (next.has(item.tile.i)) next.delete(item.tile.i);
                      else next.add(item.tile.i);
                      return next;
                    })
                    : undefined}
                />
                : renderTile(
                  item.tile,
                  item.change === 'removed' ? 'proposal-removed' : projectedPage.linkedTileIds.has(item.tile.i) ? 'proposal-linked' : '',
                  item.change === 'removed' ? <span className="proposal-badge removed">WILL BE REMOVED</span> : projectedPage.linkedTileIds.has(item.tile.i) ? <span className="proposal-badge link">PROPOSED LINK</span> : null,
                ))
                : canvasItems.map((tile) => renderTile(tile, '', null, breakpoint === 'wide'))}
              {!visibleItems.length && !draftTile && !projectedPage ? <div className="empty-canvas"><span><Plus size={22} /></span><strong>This page is empty</strong><p>{editing ? `Choose your data in the Data panel, then click the numbers and fields you want to see. ${askVoice === 'keywords' ? 'Or add a total, a trend and a top list with Quick tiles.' : 'You can also ask AI to draft the page.'}` : 'Switch to Edit to add tiles to this page.'}</p>{editing ? <div className="empty-actions"><button type="button" className="primary" onClick={openAddTile}><Plus size={14} /> Add tile</button><button type="button" onClick={() => { setAiScope('page'); setCopilotOpen(true); }}>{askVoice === 'keywords' ? <LayoutGrid size={14} /> : <Sparkles size={14} />} {askWords.draftPage}</button></div> : null}</div> : null}
            </div>
            {canArrange && visibleItems.length ? <p id="studio-canvas-keys" className="studio-canvas-keys">Drag a tile by its header or resize it from its edges. With a tile selected: arrow keys move it, Shift + arrows resize, {modifierKeyLabel()}D duplicates, Delete removes, {modifierKeyLabel()}Z undoes.</p> : null}
            </>}
          </section>
        </div>
      </main>

      {rightPane === 'proposal' ? <aside className="studio-right studio-plan-pane" aria-label={planWords.reviewPaneLabel}>
        {aiActivity ? <AppStudioAiActivitySurface
          docked
          activity={aiActivity}
          label={planWords.activitySteps[aiActivityIndex] ?? planWords.activitySteps[0] ?? ''}
          voice={planVoice}
          onBack={goBack}
          onReturn={aiActivity.returnToProposal && proposal ? () => setAiActivity(null) : undefined}
          onRetry={() => retryAiActivity(aiActivity)}
        /> : proposal && proposalSummary ? <AiPlanReview
          proposal={proposal}
          summary={proposalSummary}
          selectedSourceIds={selectedProposalSourceIds}
          newSources={aiDataFlow ? [] : appStudioNewDataSources(proposalSummary, selectedProposalSourceIds, draft.sources)}
          skippedTileIds={skippedProposalTileIds}
          busy={busy}
          changeCount={proposalChangeCount}
          showPlanNotes={!aiDataFlow}
          voice={planVoice}
          {...(aiDataFlow ? { onBackToData: () => setStage('data') } : {})}
          onRevise={() => void requestAiProposal(draft, prompt, appStudioProposalRequiredSourceIds(selectedProposalSourceIds), true)}
          onApply={() => void applyProposal()}
          onDismiss={() => { if (projectedPage && !projectedPage.isNew) setActivePageId(projectedPage.id); setProposal(null); setProposalPageId(null); setAiDataFlow(false); }}
          onAnswerClarification={(questionId, answerId) => void reviseAiProposal({ [questionId]: answerId })}
          onGenerateGap={(requirementId) => void generateAiGap(requirementId)}
          onToggleTile={(tileId) => setSkippedProposalTileIds((current) => {
            const next = new Set(current);
            if (next.has(tileId)) next.delete(tileId); else next.add(tileId);
            return next;
          })}
        /> : null}
      </aside> : null}
      {rightPane === 'draft' && draftTile && activeDescriptor && activeDatasetItem ? <aside className="studio-right" aria-label="New tile">
        <header><div><small>NEW TILE</small><strong>Built from {humanize(activeDatasetItem.name)}</strong></div><button type="button" className="ghost-icon" onClick={() => setDraftTile(null)} aria-label="Cancel new tile"><X size={16} /></button></header>
        <DraftTileInspector descriptor={activeDescriptor} datasetLabel={humanize(activeDatasetItem.name)} draft={draftTile} disabled={busy} onChange={(next) => setDraftTile((current) => withDraftSortDefault(activeDescriptor, current, next))} onCancel={() => setDraftTile(null)} onAdd={() => void commitDraftTile()} result={draftResult} refusal={draftRefusal} />
      </aside> : null}
      {rightPane === 'inspector' || rightPane === 'settings' ? <aside className={`studio-right ${selectedTile ? 'has-selection' : ''}`} aria-label={selectedTile ? 'Tile settings' : 'App settings'}>
        <header><div><small>{selectedTile ? tileKindLabel(selectedTile) : 'APP'}</small><strong>{selectedTile ? 'Tile settings' : 'App settings'}</strong></div><button type="button" className="ghost-icon" onClick={() => { setSelectedTileId(null); setSettingsOpen(false); }} aria-label={selectedTile ? 'Close tile settings' : 'Close App settings'}><X size={16} /></button></header>
        {selectedTile && activePage ? (
          <ComponentInspector
            key={selectedTile.i}
            tile={selectedTile}
            run={previewRun?.tiles.find((item) => item.tileId === selectedTile.i)}
            {...(studioTrust ? (() => { const entry = appTileTrustFor(studioTrust, activePage.id, selectedTile.i); return entry ? { trust: entry.trust } : {}; })() : {})}
            pageId={activePage.id}
            page={activePage}
            pages={draft.pages}
            sources={draft.sources}
            dataset={selectedTile.sourceId ? draft.sources.find((source) => source.id === selectedTile.sourceId)?.capabilities?.dataset : undefined}
            disabled={busy || previewing}
            onOpenSources={() => { setPanel('sources'); setPanelOpen(true); setDataPickerRequest((count) => count + 1); }}
            onSaveDatasetTileAsBlock={() => void saveDatasetTileAsReusableBlock(activePage, selectedTile)}
            savingDatasetTileAsBlock={savingDatasetTileId === selectedTile.i}
            savedDatasetReviewDraft={savedDatasetReviewDrafts[`${activePage.id}:${selectedTile.i}`]}
            onReplaceDatasetTileWithBlock={() => void replaceDatasetTileWithSavedBlock(activePage, selectedTile)}
            replacingDatasetTileWithBlock={replacingDatasetTileId === selectedTile.i}
            onPreviewLegacySemanticConversion={() => void previewLegacySemanticConversion(activePage, selectedTile)}
            previewingLegacySemanticConversion={previewingSemanticConversionTileId === selectedTile.i}
            semanticTileConversionPreview={semanticTileConversionPreviews[`${activePage.id}:${selectedTile.i}`]}
            onAcceptLegacySemanticConversion={() => void acceptLegacySemanticConversion(activePage, selectedTile)}
            acceptingLegacySemanticConversion={acceptingSemanticConversionTileId === selectedTile.i}
            onRefreshDatasetTile={() => void runPreview(activePage.id, true)}
            onUpdate={(patch) => void mutate([{ type: 'update_tile', pageId: activePage.id, tileId: selectedTile.i, patch }])}
            onUpdateInteractions={(interactions) => void mutate([{ type: 'set_interactions', pageId: activePage.id, interactions }])}
            onDelete={() => void mutate([{ type: 'remove_tile', pageId: activePage.id, tileId: selectedTile.i }]).then(() => setSelectedTileId(null))}
          />
        ) : (
          <>
            <BuildFrameInspector draft={draft} prompt={prompt} previewRun={previewRun} askLabel={askWords.buildOrRevise} onPrompt={setPrompt} onAskAi={() => { setAiScope('page'); setCopilotOpen(true); }} onResolveTask={(task) => void resolveReviewTask(task)} onApproveSemantic={() => void approveSemanticPreview()} />
            {/* Who the published App is for (RFC 0010 HH-16). */}
            {draft.appId ? <div className="inspector-body"><PublishedAppAudience key={draft.appId} appId={draft.appId} /></div> : null}
          </>
        )}
      </aside> : null}

      {rightPane === 'ai' && askVoice === 'keywords' && aiScope === 'page' ? <QuickTilesPanel
        pageTitle={activePage?.metadata.title ?? 'this page'}
        data={quickChoiceData(appData, draftDomain)}
        busy={busy || previewing}
        error={quickError}
        onAdd={(choices) => void buildQuickTiles(choices, 'page')}
        onAddData={() => { setCopilotOpen(false); setAddDataOpen(true); }}
        onClose={() => { setCopilotOpen(false); setQuickError(null); }}
        {...(onConnectAi ? { onConnectAi } : {})}
      /> : null}
      {rightPane === 'ai' && !(askVoice === 'keywords' && aiScope === 'page') ? <AiSidePanel
        t={themes[themeMode]}
        title={askWords.panelTitle}
        subtitle={draft.name}
        dock="column"
        expanded={copilotExpanded}
        onToggleExpanded={() => setCopilotExpanded((expanded) => !expanded)}
        onNewChat={() => {
          copilotThread.resetThreadId();
          setAutopilotReview(null);
        }}
        onClose={() => setCopilotOpen(false)}
        running={copilotRunning}
        resizable
        minResizeWidth={360}
        maxResizeWidth={900}
        ariaLabel={askWords.toolbar}
        className="studio-copilot-panel"
      >
        <div className="studio-ai-scope" role="tablist" aria-label="What should AI work on?">
          <button type="button" role="tab" aria-selected={aiScope === 'page'} className={aiScope === 'page' ? 'on' : ''} onClick={() => setAiScope('page')}><FileText size={13} /> Page: {activePage?.metadata.title ?? 'Overview'}</button>
          <button type="button" role="tab" aria-selected={aiScope === 'tile'} className={aiScope === 'tile' ? 'on' : ''} onClick={() => setAiScope('tile')}><LayoutDashboard size={13} /> {selectedDatasetTile ? `Tile: ${selectedDatasetTile.title || humanize(selectedDatasetTile.i)}` : 'A tile'}</button>
        </div>
        {aiScope === 'page' ? <section className="studio-ai-page-scope">
          <label htmlFor="studio-ai-page-prompt">Describe the page or the change you want</label>
          <textarea id="studio-ai-page-prompt" value={prompt} rows={5} onChange={(event) => setPrompt(event.target.value)} placeholder="Revenue and order trends by region for the weekly business review" />
          <small>{askWords.pageHelp()}</small>
          <label htmlFor="studio-ai-replace-page" className="studio-ai-replace">
            <input id="studio-ai-replace-page" type="checkbox" checked={replacePageWithAi} onChange={(event) => setReplacePageWithAi(event.target.checked)} />
            Rebuild this page instead (replaces its current tiles)
          </label>
          <button type="button" className="primary" disabled={busy || previewing} onClick={() => { setAiDataFlow(false); void requestAiProposal(); }}><Sparkles size={13} /> {replacePageWithAi ? askWords.proposePage : askWords.proposeAdditions}</button>
        </section> : null}
        {aiScope === 'tile' && autopilotReview ? <AppAutopilotReviewCard
          proposal={autopilotReview}
          running={copilotRunning}
          onDiscard={() => {
            setAutopilotReview(null);
            setSavedMessage('AI tile change discarded · the draft is unchanged');
          }}
          onApply={() => void applyAutopilotChange()}
        /> : null}
        {aiScope === 'tile' && askVoice === 'keywords' ? <section className="studio-ai-connect" aria-label="Changing a tile needs AI">
          <strong>Changing a tile needs an AI provider</strong>
          <span>Quick tiles add new tiles to a page; reading or changing one tile needs AI. Connect an AI provider, or change the tile yourself in Tile settings.</span>
          {onConnectAi ? <button type="button" onClick={onConnectAi}>{CONNECT_AI_ACTION}</button> : null}
        </section> : null}
        {aiScope === 'tile' && askVoice !== 'keywords' ? <Suspense fallback={<div className="studio-copilot-loading">Loading…</div>}>
          <UnifiedAgentRunPanel
            themeMode={themeMode}
            title="Change a tile with AI"
            scopeHint={selectedDatasetTile
              ? `Draft · ${activePage?.metadata.title ?? 'Overview'} · ${selectedDatasetTile.title || humanize(selectedDatasetTile.i)}${autopilotRepairAvailability === 'healthy' ? ' · preview healthy' : autopilotRepairAvailability === 'failed_tile' ? ' · failed tile' : ''}`
              : `Draft · ${activePage?.metadata.title ?? 'Overview'} · select a tile`}
            composerPlaceholder="Explain, repair, or change the selected tile…"
            emptyHint={selectedDatasetTile
              ? `AI reads the saved draft and ${selectedDatasetTile.title || humanize(selectedDatasetTile.i)} before it answers, and proposes a change for you to review. ${appAutopilotRepairShortcutHint(autopilotRepairAvailability)}`
              : `Choose a tile first. ${TILE_AI_HINT}`}
            audience="analyst"
            initialMode="app"
            selectedObject={{ kind: 'app', id: draft.appId, title: draft.name }}
            workspaceContext={appAutopilotContext(draft, activePage, selectedDatasetTile, previewRun)}
            presentationContextKey={autopilotPresentationScope}
            threadId={copilotThread.threadId}
            onThreadIdChange={copilotThread.onThreadIdChange}
            onRunningChange={setCopilotRunning}
            onSelectAppAutopilotTile={() => {
              setAutopilotTileSelectionRequested(true);
              setSavedMessage('Choose “Change with AI” in a tile’s “…” menu to continue');
              workspaceRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
            }}
            onReviewAppAutopilotChange={(artifact, run) => {
              const proposal = appAutopilotProposalFromArtifact(artifact.payload);
              if (!proposal || proposal.id !== artifact.ref || proposal.artifactId !== artifact.id || proposal.runId !== run.id) {
                setError('AI returned a change that could not be reviewed. Ask it to prepare the change again.');
                return;
              }
              setAutopilotReview(proposal);
              setSavedMessage('AI tile change ready for review · the draft is unchanged');
            }}
            answerFirstCards
            examplePrompts={appAutopilotExamplePrompts(autopilotRepairAvailability)}
          />
        </Suspense> : null}
      </AiSidePanel> : null}
      {publishReviewOpen ? <PublishReadinessDialog
        draft={trustDraft ?? draft}
        {...(projectInGit !== undefined ? { inGitRepo: projectInGit } : {})}
        serverIssues={publishIssues}
        busy={busy || previewing}
        previewRun={previewRun}
        previewRunsByPage={previewRunsByPage}
        onClose={() => setPublishReviewOpen(false)}
        onRetry={() => void publish(true)}
        requireCertifiedToPublish={requireCertifiedToPublish}
        onOpenSavedQuery={(source) => setCertifyReview({ sourceId: source.id, name: appData.find((item) => (item.sourceId ?? item.id) === source.id)?.name ?? source.capabilities?.dataset?.label ?? source.sourceRef })}
        onRemoveRelatedFields={(item) => void removeReviewRelatedFields(item)}
        onCertifyJoin={(join, sourceId) => { if (join && sourceId) openJoinCertify(sourceId, join); }}
        onRunPreview={(pageId) => void runPreviewAndReview(pageId)}
        onRunAllPreviews={() => void runAllPreviewsAndReview()}
        onRemoveRequirement={(requirementId) => void removeRequirementFromPublishScope(requirementId)}
        onReviseRequirement={reviseRequirementWithAi}
        reviseLabel={askWords.revise}
        onAnswerQuestion={(questionId, answerId) => void answerBuildFrameQuestion(questionId, answerId)}
        onResolveTask={(task) => void resolveReviewTask(task)}
        onOpenSources={() => {
          // "Replace with saved data": the place to add it opens, and the next step is said (bug 9).
          setPublishReviewOpen(false);
          setPanel('sources');
          setPanelOpen(true);
          setAddDataOpen(true);
          setSavedMessage('Add the saved query or Metrics that answer it, build its tile, then remove the local analysis');
        }}
        onAddDataTiles={() => {
          // "No data tiles · Add data" (run 27, gap 4): what is added here gets a table tile on the open page.
          setPublishReviewOpen(false);
          setPanel('sources');
          setPanelOpen(true);
          addDataTilesPlacedRef.current = 0;
          setAddDataPlacesTiles(true);
          setAddDataOpen(true);
        }}
        onOpenFilters={() => { setPublishReviewOpen(false); setPanel('filters'); setPanelOpen(true); }}
        onRefreshSources={() => void refreshCertifiedSourceTrust()}
        onApproveSemantic={() => void approveSemanticPreview()}
        onRemoveLocalAnalysis={() => void removeLocalAnalysisForPublication()}
        onSaveLocalAnalysis={() => void saveLocalAnalysisAsSavedQueries()}
        localAnalysisProblems={localAnalysisProblems}
        onCertifySource={(source) => setCertifyReview({ sourceId: source.id, name: appData.find((item) => (item.sourceId ?? item.id) === source.id)?.name ?? source.capabilities?.dataset?.label ?? source.sourceRef })}
        sourceName={(source) => appData.find((item) => (item.sourceId ?? item.id) === source.id)?.name ?? source.capabilities?.dataset?.label ?? source.sourceRef}
      /> : null}
      {certifyReview ? <CertifyReviewDialog
        sourceId={certifyReview.sourceId}
        name={certifyReview.name}
        onClose={() => setCertifyReview(null)}
        onCertified={(sourceId) => void afterDataCertified(sourceId)}
        onOpenBlockStudio={openSavedQueryInBlockStudio}
      /> : null}
      {certifyJoin ? <CertifyJoinDialog
        sourceId={certifyJoin.sourceId}
        joinId={certifyJoin.joinId}
        name={certifyJoin.name}
        onClose={() => setCertifyJoin(null)}
        onCertified={(sourceId) => void afterJoinCertified(sourceId)}
      /> : null}
      {datasetAuthoringSource ? <DatasetSourceAuthoringDialog
        source={datasetAuthoringSource}
        disabled={busy || previewing}
        onClose={() => setDatasetAuthoringSource(null)}
        onPreview={(change) => void previewDatasetAuthoringChange(change)}
      /> : null}
      {datasetAuthoringProposal ? <ContextProposalReviewDrawer
        proposal={datasetAuthoringProposal}
        theme={themes[themeMode]}
        onClose={() => setDatasetAuthoringProposal(null)}
        onCommitted={finishDatasetAuthoringProposal}
      /> : null}
      {datasetRebindPrompt ? <DatasetSourceRebindReviewDialog
        title={datasetRebindPrompt.title}
        disabled={busy || previewing}
        onCancel={() => setDatasetRebindPrompt(null)}
        onConfirm={() => void refreshDatasetBinding(datasetRebindPrompt.sourceId, true)}
      /> : null}
      {markOverlays}
      {savedQueryFields ? <SavedQueryFieldsDialog
        sourceId={savedQueryFields.sourceId ?? savedQueryFields.id}
        name={savedQueryFields.name}
        onClose={() => setSavedQueryFields(null)}
        onAdded={(sourceId, status) => void savedQueryFieldsAdded(sourceId, status)}
      /> : null}
      {addDataOpen ? <AddDataDialog placesTiles={addDataPlacesTiles} onClose={closeAddData} error={error ? <StudioErrorBanner error={error} onRefresh={() => void reloadLatestDraft()} /> : null}>
        <AddDataBrowser {...addDataBrowserProps} draftId={draft.id} draft={draft} />
      </AddDataDialog> : null}
      {/* A restore from History writes this App's draft: the Studio reads it again. */}
      {historyOpen ? <AppHistoryDialog
        appId={draft.appId}
        name={draft.name}
        t={themes[themeMode]}
        onClose={() => setHistoryOpen(false)}
        onCompare={(from, to) => { setHistoryOpen(false); openHistory(dispatchNotebook, { page: 'compare', path: appHistoryPath(draft.appId), from, to, back: 'item' }); }}
        onRestored={() => { void reloadLatestDraft(); }}
      /> : null}
      {deleteConfirmOpen ? <div className="proposal-scrim" role="dialog" aria-modal="true" aria-label="Delete App draft"><section className="studio-delete-card"><span className="delete-mark"><Trash2 size={18} /></span><h2>Delete this draft?</h2><p><strong>{draft.name}</strong> {deleteDraftWords({ history: historyKept, builtApp: !appStudioAiDataResume(draft) })}</p><footer><button type="button" onClick={() => setDeleteConfirmOpen(false)} disabled={busy}>Cancel</button><button type="button" className="danger" onClick={() => void deleteLocalDraft()} disabled={busy}>{busy ? 'Deleting…' : 'Delete draft'}</button></footer></section></div> : null}
    </div>
  );
}

/**
 * The draft operations that point a certified saved query's copy in the App,
 * and the tiles that show it, at its certified revision: after Certify in
 * the publish check (T4) and "Accept current source".
 */
function certifiedBlockOperations(
  draft: AppStudioBuildDraft,
  blockSources: AppStudioBuildDraft['sources'],
  byId: ReadonlyMap<string, Awaited<ReturnType<typeof api.resolveAppSourceCandidates>>['items'][number]>,
): AppStudioDraftOperation[] {
  const operations: AppStudioDraftOperation[] = [];
  for (const source of blockSources) {
    const block = byId.get(source.id);
    if (block && block.lifecycle === 'certified' && (source.sourceRevision !== block.sourceRevision || source.trustState !== 'certified' || source.reviewStatus !== 'not_required')) {
      operations.push({
        type: 'upsert_source',
        source: {
          ...source,
          kind: 'block',
          sourceRef: block.path,
          sourcePath: block.path,
          executionRef: block.path,
          qualifiedIdentity: block.qualifiedIdentity,
          snapshotId: block.snapshotId,
          sourceRevision: block.sourceRevision,
          sourceFingerprint: block.sourceRevision,
          lifecycle: 'certified',
          capabilities: block.capabilities,
          trustState: 'certified',
          reviewStatus: 'not_required',
        },
      });
    }
  }
  for (const page of draft.pages) {
    for (const tile of page.layout.items) {
      if (!tile.sourceId) continue;
      const block = byId.get(tile.sourceId);
      if (!block || block.lifecycle !== 'certified') continue;
      if (tile.sourceRevision !== block.sourceRevision || tile.review?.sourceFingerprint !== block.sourceRevision || tile.review?.status !== 'not_required') {
        operations.push({
          type: 'update_tile',
          pageId: page.id,
          tileId: tile.i,
          patch: {
            sourceRevision: block.sourceRevision,
            block: { ref: block.path },
            sourceClass: 'certified_block',
            trustState: 'certified',
            reviewStatus: 'certified',
            review: { ...tile.review, status: 'not_required', sourceFingerprint: block.sourceRevision },
          },
        });
      }
    }
  }
  return operations;
}

/**
 * What Publish does, in words: it saves the App as files in the project.
 * Git is mentioned only when the folder is a git repository.
 */
export function publishSavesAsFilesSentence(inGitRepo: boolean | undefined): string {
  return inGitRepo
    ? 'Publishing saves the App as files in your project, ready to review in git. Nothing is committed for you.'
    : 'Publishing saves the App as files in your project folder.';
}

/** "No data tiles" in Review and publish. Its Add data places a table tile for what is added (run 27, gap 4). */
export function NoDataTilesWarning({ onAddData }: { onAddData: () => void }): JSX.Element {
  return <section className="readiness-item warning" role="note">
    <span className="step-mark"><AlertTriangle size={15} /></span>
    <div><strong>No data tiles</strong><p>{NO_DATA_TILES_WARNING}</p><div className="readiness-actions"><button type="button" className="primary" onClick={onAddData} aria-label="Add data and a tile for it"><Blocks size={13} /> Add data</button></div></div>
  </section>;
}

/**
 * The canvas "+ Add data" dialog. Opened from the "No data tiles" warning it says that each one added gets a table
 * tile (run 27, gap 4); from anywhere else it only adds data, as before.
 */
export function AddDataDialog({ placesTiles = false, error, onClose, children }: { placesTiles?: boolean; error?: ReactNode; onClose: () => void; children: ReactNode }): JSX.Element {
  return <div className="proposal-scrim" role="dialog" aria-modal="true" aria-labelledby="studio-add-data-title" onKeyDown={(event) => { if (event.key === 'Escape' && !(event.target as HTMLElement).closest('.table-dataset-card')) onClose(); }}>
    <section className="studio-add-data-card">
      <header><div><h2 id="studio-add-data-title">Add data</h2><p>Connect a table, Metrics or a saved query to this App.{placesTiles ? ` ${ADD_DATA_PLACES_TILES_NOTE}` : ''}</p></div><button type="button" className="icon" onClick={onClose} aria-label="Close"><X size={15} /></button></header>
      {error}
      {children}
      <footer><button type="button" className="primary" onClick={onClose}>Done</button></footer>
    </section>
  </div>;
}

export function PublishReadinessDialog({
  draft,
  serverIssues,
  busy,
  previewRun,
  onClose,
  onRetry,
  onRunPreview,
  onRunAllPreviews,
  onRemoveRequirement,
  onReviseRequirement,
  reviseLabel = 'Revise with AI',
  onAnswerQuestion,
  onResolveTask,
  onOpenSources,
  onAddDataTiles,
  onOpenFilters,
  onRefreshSources,
  onApproveSemantic,
  onRemoveLocalAnalysis,
  onSaveLocalAnalysis,
  localAnalysisProblems = [],
  previewRunsByPage = {},
  requireCertifiedToPublish = false,
  onRemoveRelatedFields = () => undefined,
  onCertifyJoin = () => undefined,
  onCertifySource = () => undefined,
  onOpenSavedQuery,
  sourceName,
  inGitRepo,
}: {
  draft: AppStudioBuildDraft;
  /** Open the short review before "I vouch for this — certify" for data not certified yet (design Q1). */
  onCertifySource?: (source: AppStudioBuildDraft['sources'][number]) => void;
  /**
   * A saved query not certified yet: open its short review, here (T4). Falls
   * back to `onCertifySource`, the same review.
   */
  onOpenSavedQuery?: (source: AppStudioBuildDraft['sources'][number]) => void;
  /** How the App's data names a source ("Orders"), when known. */
  sourceName?: (source: AppStudioBuildDraft['sources'][number]) => string;
  /** Whether the project folder is a git repository (undefined: not known yet). */
  inGitRepo?: boolean;
  serverIssues: string[];
  busy: boolean;
  previewRun: DashboardRunResponse | null;
  /** Each page's last settled run: current evidence of which joins a tile used. */
  previewRunsByPage?: Readonly<Record<string, DashboardRunResponse | undefined>>;
  /** The project setting `apps.requireCertifiedToPublish` (T3). Off: publishing is never blocked by trust. */
  requireCertifiedToPublish?: boolean;
  onClose: () => void;
  onRetry: () => void;
  /** Take a tile's related fields that are not certified off it. */
  onRemoveRelatedFields?: (item: AppTileNeedingJoinReview) => void;
  /** Open the join's short review, here (T4): the join and the Dataset it belongs to. */
  onCertifyJoin?: (join: DatasetJoin | undefined, sourceId?: string) => void;
  onRunPreview: (pageId: string) => void;
  onRunAllPreviews: () => void;
  onRemoveRequirement: (requirementId: string) => void;
  onReviseRequirement: (question: string) => void;
  /** "Suggest from keywords" when no AI provider is connected (design D4). */
  reviseLabel?: string;
  onAnswerQuestion: (questionId: string, answerId: string) => void;
  onResolveTask: (task: AppStudioBuildDraft['reviewTasks'][number]) => void;
  onOpenSources: () => void;
  /** "No data tiles · Add data": Add data that places a table tile for what is added (run 27, gap 4). Falls back to `onOpenSources`. */
  onAddDataTiles?: () => void;
  onOpenFilters: () => void;
  onRefreshSources: () => void;
  onApproveSemantic: () => void;
  onRemoveLocalAnalysis: () => void;
  /** Save each tile of local analysis as a saved query draft, and point the tile at it (run 26, F2). */
  onSaveLocalAnalysis?: () => void;
  /** Why a tile of local analysis could not be saved, in plain words. */
  localAnalysisProblems?: string[];
}): JSX.Element {
  // Under a host where certifying only proposes certification, the certify buttons say "propose" (what they do is unchanged).
  const certify = certifyWords(useHostUi()).publish;
  // One list for the button and this dialog (B6): the count is its length.
  const readiness = publicationReadiness(draft, serverIssues, previewRunsByPage, { requireCertifiedToPublish, ...(sourceName ? { sourceName } : {}) });
  const { requirements, clarifications, tasks, previewPages, semanticTiles, localOnlySources, notCertified, requireCertified, trust } = readiness;
  const remainingIssues = readiness.serverIssues;
  const unusedNote = unusedSourcesPublishNote(unusedAppDataSources(draft).length);
  const ready = readiness.ready;
  const blockerCount = readiness.fixCount;
  const countText = trust.text || 'No data tiles';
  const title = ready ? 'Ready to publish' : blockerCount > 0 ? `${blockerCount} ${blockerCount === 1 ? 'fix' : 'fixes'} before publishing` : 'Run the page once to check it';
  const notCertifiedTitle = tilesNotCertifiedText(notCertified.length);
  const savableLocalTiles = onSaveLocalAnalysis ? localAnalysisTiles(draft).length : 0;
  // No tile shows data (run 26): publishing stays the author's choice, with a warning first.
  const noDataTiles = publicationHasNoDataTiles(draft);

  return <div className="proposal-scrim" role="dialog" aria-modal="true" aria-labelledby="publish-readiness-title">
    <section className="studio-readiness-card">
      <header>
        <span className={ready ? 'ready' : ''}>{ready ? <Check size={19} /> : <ShieldCheck size={19} />}</span>
        <div><h2 id="publish-readiness-title">{title}</h2><p className="readiness-trust-count">{countText}</p></div>
        <button type="button" className="icon" onClick={onClose} aria-label="Close publish checklist"><X size={16} /></button>
      </header>
      <div className="readiness-body">
        {clarifications.map((question) => <section className="readiness-item" key={question.id}>
          <span className="step-mark"><Bot size={15} /></span>
          <div><strong>Choose what you mean</strong><p>{question.question}</p><div className="readiness-choices">{question.choices.map((choice) => <button key={choice.id} type="button" onClick={() => onAnswerQuestion(question.id, choice.id)} disabled={busy}>{choice.label}</button>)}</div></div>
        </section>)}
        {requirements.map((requirement) => <section className="readiness-item" key={requirement.id}>
          <span className="step-mark"><Sparkles size={15} /></span>
          <div><strong>Unanswered App question</strong><p>{requirement.question}</p><small>ZLens will not pretend that an unrelated tile covers this question.</small><div className="readiness-actions"><button type="button" className="primary" onClick={() => onReviseRequirement(requirement.question)} disabled={busy}><Bot size={13} /> {reviseLabel}</button><button type="button" onClick={() => onRemoveRequirement(requirement.id)} disabled={busy}>Remove from publish scope</button></div></div>
        </section>)}
        {tasks.map((task) => <section className="readiness-item" key={task.id}>
          <span className="step-mark"><FileText size={15} /></span>
          <div><strong>Check before publishing</strong><p>{plainReviewTaskMessage(task.message)}</p><div className="readiness-actions"><button type="button" className="primary" onClick={() => onResolveTask(task)} disabled={busy}><Check size={13} /> Mark resolved</button></div></div>
        </section>)}
        {previewPages.map((page) => <section className="readiness-item" key={page.id}>
          <span className="step-mark"><Play size={15} /></span>
          <div><strong>Run {page.metadata.title || page.id} once to check it</strong><p>ZLens runs the page with its current data and filters before publishing it.</p><div className="readiness-actions"><button type="button" className="primary" onClick={() => onRunPreview(page.id)} disabled={busy}><Play size={13} /> {busy ? 'Running…' : 'Run preview'}</button></div></div>
        </section>)}
        {semanticTiles.length ? <section className="readiness-item">
          <span className="step-mark"><ShieldCheck size={15} /></span>
          <div><strong>Approve Metrics results</strong><p>{semanticTiles.map(({ page, tile, source }) => `${page.metadata.title || page.id}/${tile.title || source?.sourceRef || tile.i}`).join(', ')}</p><small>Approval binds each tile to the settled snapshot and receipt you reviewed.</small><div className="readiness-actions">{previewRun ? <button type="button" className="primary" onClick={onApproveSemantic} disabled={busy}><ShieldCheck size={13} /> Approve settled result</button> : <button type="button" onClick={() => onRunPreview(draft.pages[0]?.id ?? '')} disabled={busy}><Play size={13} /> Run preview first</button>}<button type="button" onClick={onOpenSources}>Open Sources</button></div></div>
        </section> : null}
        {notCertified.length ? <NotCertifiedTilesSection
          title={notCertifiedTitle}
          tiles={notCertified}
          required={requireCertified}
          busy={busy}
          onCertifySource={onCertifySource}
          onOpenSavedQuery={onOpenSavedQuery ?? onCertifySource}
          onCertifyJoin={onCertifyJoin}
          onRemoveRelatedFields={onRemoveRelatedFields}
          onOpenFilters={onOpenFilters}
          words={certify}
        /> : null}
        {localOnlySources.length ? <section className="readiness-item warning">
          <span className="step-mark"><FileText size={15} /></span>
          <div><strong>Local analysis cannot publish</strong><p>{localAnalysisNames(localOnlySources, draft.pages).join(', ')}</p><small>{savableLocalTiles ? `It lives only on this machine. Save it as a saved query (a draft, not certified yet) and its tile reads that instead, as it is. Or replace it with saved data, or remove it from this draft.` : 'It lives only on this machine. Replace it with saved data, or remove it from this draft.'} Removal is saved locally and can be undone from the Studio toolbar.</small>
            {localAnalysisProblems.length ? <ul className="readiness-local-problems" role="status">{localAnalysisProblems.map((problem) => <li key={problem}>{problem}</li>)}</ul> : null}
            <div className="readiness-actions">{savableLocalTiles ? <button type="button" className="primary" onClick={onSaveLocalAnalysis} disabled={busy}><Check size={13} /> {savableLocalTiles === 1 ? 'Save as a saved query' : `Save ${savableLocalTiles} tiles as saved queries`}</button> : null}<button type="button" className={savableLocalTiles ? '' : 'primary'} onClick={onOpenSources}><Blocks size={13} /> Replace with saved data</button><button type="button" onClick={onRemoveLocalAnalysis} disabled={busy}><Trash2 size={13} /> Remove local analysis</button></div></div>
        </section> : null}
        {noDataTiles && ready ? <NoDataTilesWarning onAddData={onAddDataTiles ?? onOpenSources} /> : null}
        {remainingIssues.map((issue) => <section className="readiness-item" key={issue.id}>
          <span className="step-mark"><Settings2 size={15} /></span>
          <div><strong>{issue.title}</strong><p>{issue.detail}</p>{issue.technical ? <details className="readiness-technical"><summary>Technical details</summary><code>{issue.technical}</code></details> : null}<div className="readiness-actions">{issue.action === 'filters' ? <button type="button" className="primary" onClick={onOpenFilters}><Filter size={13} /> Open Filters</button> : issue.action === 'refresh_sources' ? <button type="button" className="primary" onClick={onRefreshSources} disabled={busy}><ShieldCheck size={13} /> Accept current source</button> : issue.action === 'preview' ? <button type="button" className="primary" onClick={onRunAllPreviews} disabled={busy}><Play size={13} /> {busy ? 'Refreshing previews…' : 'Refresh all page previews'}</button> : <button type="button" className="primary" onClick={onOpenSources}><Blocks size={13} /> Replace or remove source</button>}</div></div>
        </section>)}
        {unusedNote ? <p className="readiness-unused-note" role="note"><Blocks size={14} /> {unusedNote}</p> : null}
        {ready ? <div className={`readiness-ready ${!noDataTiles && (trust.allCertified || trust.total === 0) ? '' : 'with-review'}`}><Check size={18} /><div><strong>{noDataTiles ? 'Ready to publish · No data tiles' : trust.allCertified || trust.total === 0 ? 'All checks passed' : `Ready to publish · ${countText}`}</strong><span>{publishSavesAsFilesSentence(inGitRepo)}</span></div></div> : null}
      </div>
      <footer><button type="button" onClick={onClose} disabled={busy}>Back to editing</button>{ready
        ? <span className="readiness-publish">{trust.notCertified > 0 ? <small className="readiness-readers-note">{readersWillSeeText(trust.notCertified)}</small> : null}<button type="button" className="primary" onClick={onRetry} disabled={busy}>{busy ? 'Publishing…' : noDataTiles ? 'Publish without data' : 'Publish'}</button></span>
        : <span className="readiness-footer-hint">{requireCertified && notCertified.length && blockerCount === 1 ? 'Certify the tiles above to publish.' : 'Choose a fix above. This review updates as you work.'}</span>}</footer>
    </section>
  </div>;
}

/**
 * The tiles readers will see as "Not certified yet" (T3), each with what
 * certifies it — a table, a saved query or a join, each in its own short
 * review here (T4). Recommended, never required — unless the project
 * requires certified data (`apps.requireCertifiedToPublish`), when one plain
 * sentence says so and Publish waits.
 */
export function NotCertifiedTilesSection({
  title,
  tiles,
  required,
  busy,
  onCertifySource,
  onOpenSavedQuery,
  onCertifyJoin,
  onRemoveRelatedFields,
  onOpenFilters,
  words: certifyWordsProp,
}: {
  title: string;
  tiles: NotCertifiedPublicationTile[];
  required: boolean;
  busy: boolean;
  onCertifySource: (source: AppStudioBuildDraft['sources'][number]) => void;
  onOpenSavedQuery: (source: AppStudioBuildDraft['sources'][number]) => void;
  onCertifyJoin: (join: DatasetJoin | undefined, sourceId?: string) => void;
  onRemoveRelatedFields: (item: AppTileNeedingJoinReview) => void;
  onOpenFilters: () => void;
  /** The certify words for this host: "propose" where certifying only proposes certification (what the buttons do is unchanged). */
  words?: CertifyWords['publish'];
}): JSX.Element {
  const words = certifyWordsProp ?? certifyWords({ host: false }).publish;
  return <section className={`readiness-item ${required ? 'warning' : 'recommended'}`} aria-label={title}>
    <span className="step-mark"><ShieldCheck size={15} /></span>
    <div><strong>{title}</strong>
      <small>{required ? REQUIRE_CERTIFIED_SENTENCE : words.recommended}</small>
      <ul className="readiness-uncertified-list">{tiles.map((tile) => {
        const name = tile.sourceName ? humanize(tile.sourceName) : tile.title;
        const action = tile.action;
        return <li key={`${tile.pageId}/${tile.tileId}`} aria-label={`Not certified yet: ${tile.title}`}>
          <span><strong>{tile.title}{tile.pageTitle ? <em> · {tile.pageTitle}</em> : null}</strong><small>{tile.detail}{tile.sourceName && action.kind !== 'join' ? ` Data: ${name}.` : ''}</small></span>
          <span className="readiness-uncertified-actions">
            {action.kind === 'source' ? <button type="button" className="primary" onClick={() => onCertifySource(action.source)} disabled={busy} aria-label={words.nowAria(name)}>{words.now}</button> : null}
            {action.kind === 'saved_query' ? <button type="button" className="primary" onClick={() => onOpenSavedQuery(action.source)} disabled={busy} aria-label={words.nowAria(name)}>{words.now}</button> : null}
            {action.kind === 'join' ? <>
              <button type="button" className="primary" onClick={() => onCertifyJoin(action.joins[0], action.review.sourceId)} disabled={busy} aria-label={words.joinAria(tile.title)}>{words.join}</button>
              {action.review.relatedFields.length ? <button type="button" onClick={() => onRemoveRelatedFields(action.review)} disabled={busy}><Trash2 size={13} /> {action.review.relatedFields.length === 1 ? 'Remove the related field' : 'Remove the related fields'}</button> : null}
              {action.review.filterIds.length && !action.review.relatedFields.length ? <button type="button" onClick={onOpenFilters} disabled={busy}><Filter size={13} /> Open Filters</button> : null}
            </> : null}
          </span>
        </li>;
      })}</ul>
    </div>
  </section>;
}

/**
 * The canvas AI review (design D3): the proposed tiles, kept or skipped one by
 * one, then Apply. The data a proposal uses is checked in the Data step for a
 * new AI App; a canvas proposal (Ask AI, Draft with AI, App settings) lists
 * only the data it would add to the App.
 */
export function AiPlanReview({
  proposal,
  summary,
  selectedSourceIds,
  newSources = [],
  skippedTileIds = new Set<string>(),
  busy,
  changeCount = 0,
  showPlanNotes = true,
  voice = 'ai',
  onBackToData,
  onApply,
  onDismiss,
  onToggleTile,
  onRevise,
  onAnswerClarification,
  onGenerateGap,
}: {
  proposal: AppStudioAiProposal;
  summary: AppStudioAiPlanSummary;
  /** @deprecated Ignored: there is no per-App data rule (T3). */
  sourcePolicy?: AppStudioBuildDraft['sourcePolicy'];
  selectedSourceIds: ReadonlySet<string>;
  /** Selected proposal sources the App does not have yet. */
  newSources?: AppStudioAiPlanSummary['sources'];
  skippedTileIds?: ReadonlySet<string>;
  busy: boolean;
  /** Tile, page, and link changes the canvas shows for the kept tiles. */
  changeCount?: number;
  /** Planner notes, gaps and questions; the Data step already showed them for a new AI App. */
  showPlanNotes?: boolean;
  /** Keyword suggestions are labelled as such, never as AI (design D4). */
  voice?: AppStudioPlannerVoice;
  /** Back to the AI Data step, while the tiles are not applied yet. */
  onBackToData?: () => void;
  onApply: () => void;
  onDismiss: () => void;
  onToggleTile: (tileId: string) => void;
  onRevise: () => void;
  onAnswerClarification: (questionId: string, answerId: string) => void;
  onGenerateGap: (requirementId: string) => void;
}): JSX.Element {
  // Read, not subscribed: this review is also rendered by calling it (tests flatten it), where no hook may run.
  const snowflakeApp = isSnowflakeApp();
  const unresolved = appStudioUnresolvedClarifications(proposal);
  const uncoveredRequirements = appStudioUncoveredRequirements(proposal);
  const selectedSources = summary.sources.filter((source) => selectedSourceIds.has(source.id));
  // Page text from a starting layout is drawn on the canvas but is not a tile to keep or skip.
  const tiles = summary.components.filter((component) => component.source !== 'Page content'
    && (!component.sourceId || selectedSourceIds.has(component.sourceId)));
  const keptTiles = tiles.filter((tile) => !skippedTileIds.has(tile.id));
  const plannerProvenanceLabel = appStudioPlannerProvenanceLabel(proposal);
  const sourceLabel = (sourceId?: string) => summary.sources.find((source) => source.id === sourceId)?.label;
  const applyLabel = busy ? 'Applying…' : changeCount > 0 ? `Apply ${changeCount} ${changeCount === 1 ? 'change' : 'changes'}` : 'Apply';
  const words = appStudioPlannerWords(voice);

  return <section className="studio-ai-plan proposal-tile-review" aria-labelledby="proposal-tile-review-title">
    <header>
      <span><Sparkles size={18} /></span>
      <div>
        <small>{words.reviewEyebrow}</small>
        <h1 id="proposal-tile-review-title">Review the tiles</h1>
        <p>{words.understood}: <strong>{summary.frame?.goal ?? 'Build an analytics App'}</strong>. Proposed tiles are on the page. Keep or skip each one; nothing is saved until you apply.</p>
        {plannerProvenanceLabel ? <small className="proposal-planner-provenance">{plannerProvenanceLabel}</small> : null}
        {showPlanNotes && proposal.warnings?.length ? <ul className="proposal-warnings" aria-label={words.notesLabel}>{proposal.warnings.map((warning, index) => <li key={`${index}-${warning}`}>{warning}</li>)}</ul> : null}
      </div>
      <button type="button" onClick={onDismiss} aria-label={words.discardLabel}><X size={16} /></button>
    </header>

    {onBackToData ? <button type="button" className="proposal-back-to-data" onClick={onBackToData} disabled={busy}><ArrowLeft size={13} /> Back to data</button> : null}

    <div className="proposal-source-summary" aria-label={`${words.reviewPaneLabel} summary`}>
      <span><strong>{keptTiles.length}</strong> of {tiles.length} {tiles.length === 1 ? 'tile' : 'tiles'} kept</span>
    </div>

    <div className="proposal-source-body">
      {newSources.length ? <section className="proposal-source-group" aria-labelledby="proposal-new-data">
        <div className="proposal-source-heading"><div><h2 id="proposal-new-data">New data for this App</h2><p>Applying adds this data to the App's data.</p></div><strong>{newSources.length}</strong></div>
        <div className="proposal-source-list">{newSources.map((source) => <article key={source.id} className="proposal-source-row new-data">
          <span className={`proposal-source-trust ${source.trustState}`}>{source.trustState === 'certified' ? <ShieldCheck size={15} /> : <FileText size={15} />}</span>
          <div><strong>New data for this App: {source.label}</strong><small>{sourceKindLabel(source.kind, source.capabilities)} · {trustLabel(source.trustState)}</small>{source.rationale ? <p className="proposal-source-why">Why: {source.rationale}</p> : null}</div>
        </article>)}</div>
      </section> : null}

      <section className="proposal-source-group" aria-labelledby="proposal-tiles">
        <div className="proposal-source-heading"><div><h2 id="proposal-tiles">Proposed tiles</h2><p>Skip any tile you do not want. You can also keep or skip it on the page.</p></div><strong>{keptTiles.length}</strong></div>
        <div className="proposal-source-list">
          {tiles.map((tile) => {
            const skipped = skippedTileIds.has(tile.id);
            const toggleable = proposal.proposedTileIds?.includes(tile.id) ?? false;
            return <article key={tile.id} className={`proposal-source-row proposal-tile-row ${skipped ? '' : 'selected'}`}>
              <span className="proposal-source-trust certified"><LayoutDashboard size={15} /></span>
              <div><strong>{tile.title}</strong><small>{[tile.visualization, sourceLabel(tile.sourceId)].filter(Boolean).join(' · ')}</small></div>
              {toggleable ? <button type="button" className={skipped ? 'add' : 'remove'} disabled={busy} onClick={() => onToggleTile(tile.id)} aria-label={`${skipped ? 'Keep' : 'Skip'} ${tile.title}`}>{skipped ? <><Plus size={13} /> Keep</> : <><X size={13} /> Skip</>}</button> : null}
            </article>;
          })}
          {!tiles.length ? <p className="studio-ai-plan-empty">This proposal adds no tiles.</p> : null}
        </div>
      </section>

      {showPlanNotes && uncoveredRequirements.length ? <section className="studio-ai-questions" aria-label="Not covered yet"><header><strong>Not covered yet</strong><small>{uncoveredRequirements.length} {voice === 'keywords' ? (uncoveredRequirements.length === 1 ? 'note' : 'notes') : (uncoveredRequirements.length === 1 ? 'gap' : 'gaps')}</small></header>{voice === 'keywords' ? <p>No suggested source matched these. They are notes, not publish blockers.</p> : null}{uncoveredRequirements.map((requirement) => <div key={requirement.id}><p>{requirement.question}</p><button type="button" onClick={() => onGenerateGap(requirement.id)} disabled={busy}>{generateGapLabel(snowflakeApp)}</button></div>)}</section> : null}
      {showPlanNotes && unresolved.length ? <section className="studio-ai-questions"><header><strong>AI needs one more decision</strong><small>{unresolved.length} required</small></header>{unresolved.map((item) => <fieldset key={item.id}><legend>{item.question}</legend>{item.choices.map((choice) => <button key={choice.id} type="button" onClick={() => onAnswerClarification(item.id, choice.id)} disabled={busy}><strong>{choice.label}</strong>{choice.description ? <small>{choice.description}</small> : null}</button>)}</fieldset>)}<button type="button" onClick={onRevise} disabled={busy}>{busy ? 'Updating…' : 'Re-run proposal'}</button></section> : null}
    </div>

    <footer><span>{keptTiles.length} {keptTiles.length === 1 ? 'tile' : 'tiles'} to add</span><button type="button" onClick={onDismiss}>Discard</button><button type="button" className="primary" onClick={onApply} disabled={busy || unresolved.length > 0 || selectedSources.length === 0}><Sparkles size={14} /> {applyLabel}</button></footer>
  </section>;
}

/**
 * The browser sends opaque App identity only. App Autopilot reconstructs the
 * current persisted draft, page, tile, Dataset contract, and any eligible
 * preview reference on the server before a provider sees the request.
 */
export function appAutopilotPresentationContextKey(input: {
  draftId?: string;
  pageId?: string;
  tileId?: string;
  previewRunId?: string;
}): string {
  return `${input.draftId ?? 'new'}:${input.pageId || 'no-page'}:${input.tileId ?? 'no-tile'}:${input.previewRunId ?? 'no-preview'}`;
}

export function appAutopilotContext(
  draft: AppStudioBuildDraft,
  page: AppStudioBuildDraft['pages'][number] | null,
  selectedTile: AppStudioBuildDraft['pages'][number]['layout']['items'][number] | null,
  previewRun: DashboardRunResponse | null,
): Record<string, unknown> {
  return {
    surface: 'app_autopilot',
    appBuildId: draft.id,
    appId: draft.appId,
    ...(page ? { pageId: page.id } : {}),
    ...(selectedTile ? { tileId: selectedTile.i } : {}),
    ...(previewRun ? { previewRunId: previewRun.runId } : {}),
  };
}

function appAutopilotProposalFromArtifact(value: unknown): AppAutopilotChangeProposal | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const proposal = value as Partial<AppAutopilotChangeProposal>;
  if (proposal.version !== 1
    || typeof proposal.id !== 'string'
    || typeof proposal.runId !== 'string'
    || typeof proposal.artifactId !== 'string'
    || typeof proposal.draftId !== 'string'
    || typeof proposal.pageId !== 'string'
    || typeof proposal.tileId !== 'string'
    || !proposal.intent
    || typeof proposal.intent.action !== 'string'
    || typeof proposal.intent.request !== 'string'
    || typeof proposal.proposalHash !== 'string'
    || proposal.planningMode !== 'universal_agent'
    || !Array.isArray(proposal.operations)
    || !Array.isArray(proposal.diagnostics)) return null;
  return proposal as AppAutopilotChangeProposal;
}

/** Review card for a universal AgentRun artifact, not a second App chat lane. */
export function AppAutopilotReviewCard({
  proposal,
  running,
  onDiscard,
  onApply,
}: {
  proposal: AppAutopilotChangeProposal;
  running: boolean;
  onDiscard: () => void;
  onApply: () => void;
}): JSX.Element {
  const update = proposal.operations[0];
  const query = update?.type === 'update_tile' ? update.patch.query : undefined;
  const grouping = query?.dimensions.map((dimension) => humanize(dimension.alias ?? dimension.field)).join(', ');
  const action = humanize(proposal.intent.action);
  return <section className="studio-copilot-change" aria-label="Typed App change">
    <header><div><small>AI TILE CHANGE</small><strong>Review before it changes the draft</strong></div><span>Draft only</span></header>
    <div className="studio-copilot-change-summary">
      <strong>{humanize(proposal.tileId)}</strong>
      <span>{grouping ? `Proposed grouping: ${grouping}` : `${action}: ${proposal.operations.length} typed App operation${proposal.operations.length === 1 ? '' : 's'} prepared`}</span>
      <small>Prepared through the shared Agent Run and current governed App and data contracts. This has not changed the draft or its source.</small>
    </div>
    {proposal.diagnostics.map((diagnostic) => <p className={`studio-copilot-diagnostic ${diagnostic.severity}`} key={diagnostic.code}>{diagnostic.message}</p>)}
    <footer><button type="button" onClick={onDiscard} disabled={running}>Discard</button><button type="button" className="primary" onClick={onApply} disabled={running}>{running ? 'Applying…' : 'Apply change'}</button></footer>
  </section>;
}

function PagesPanel({ draft, activePageId, onOpen, onAdd, template, onApplyTemplate }: { draft: AppStudioBuildDraft; activePageId?: string; onOpen: (id: string) => void; onAdd: () => void; template: StudioTemplate; onApplyTemplate: (id: StudioTemplate) => void }): JSX.Element {
  return <>
    <div className="studio-list">{draft.pages.map((page) => <button key={page.id} type="button" className={page.id === activePageId ? 'on' : ''} aria-current={page.id === activePageId ? 'page' : undefined} onClick={() => onOpen(page.id)}><div><strong>{page.metadata.title}</strong><small>{page.layout.items.length} {page.layout.items.length === 1 ? 'tile' : 'tiles'}{(page.filters?.length ?? 0) > 0 ? ` · ${page.filters!.length} ${page.filters!.length === 1 ? 'filter' : 'filters'}` : ''}</small></div></button>)}</div>
    <button type="button" className="panel-add" onClick={onAdd}><Plus size={14} /> New page</button>
    <div className="panel-section-label"><span>Page layout</span><small>Applies to this page</small></div>
    <div className="template-list">{TEMPLATE_OPTIONS.map((item) => <button key={item.id} type="button" className={template === item.id ? 'on' : ''} onClick={() => onApplyTemplate(item.id)}><span>{templateIcon(item.id)}</span><div><strong>{item.title}</strong><small>{item.description}</small></div></button>)}</div>
  </>;
}

function BuildFrameInspector({ draft, prompt, previewRun, askLabel = 'Ask AI to build or revise this page', onPrompt, onAskAi, onResolveTask, onApproveSemantic }: { draft: AppStudioBuildDraft; prompt: string; previewRun: DashboardRunResponse | null; askLabel?: string; onPrompt: (value: string) => void; onAskAi: () => void; onResolveTask: (task: AppStudioBuildDraft['reviewTasks'][number]) => void; onApproveSemantic: () => void }): JSX.Element {
  const openTasks = blockingPublicationReviewTasks(draft);
  const semanticNeedsApproval = legacySemanticTilesNeedingApproval(draft).length > 0;
  return <div className="inspector-body"><section><label>Business decision</label><textarea value={prompt} onChange={(event) => onPrompt(event.target.value)} rows={5} /></section><section className="frame-facts"><label>Build Frame</label><div><span>Audience</span><strong>{draft.frame.audience || 'Stakeholders'}</strong></div><div><span>Metrics</span><strong>{draft.frame.metrics.join(', ') || 'Needs clarification'}</strong></div><div><span>Dimensions</span><strong>{draft.frame.dimensions.join(', ') || 'Automatic'}</strong></div></section>{semanticNeedsApproval ? <section><label>Semantic review</label><button type="button" className="review-action" onClick={onApproveSemantic} disabled={!previewRun}><ShieldCheck size={14} /> {previewRun ? 'Approve this settled result' : 'Run preview to approve'}</button></section> : null}{openTasks.length ? <section className="review-task-list"><label>Review tasks</label>{openTasks.map((task) => <div key={task.id}><span>{task.message}</span><button type="button" onClick={() => onResolveTask(task)}><Check size={12} /> Resolve</button></div>)}</section> : null}<button type="button" className="ask-ai" onClick={onAskAi}><Bot size={16} /> {askLabel}</button><section className="trust-summary"><ShieldCheck size={17} /><div><strong>Nothing publishes silently</strong><p>AI changes are typed diffs. Project publication revalidates live source trust and filter bindings.</p></div></section></div>;
}

export function ComponentInspector({ initialTab = 'data', tile, run, trust, pageId, page, pages, sources, dataset, disabled, onOpenSources, onSaveDatasetTileAsBlock, savingDatasetTileAsBlock, savedDatasetReviewDraft, onReplaceDatasetTileWithBlock = () => undefined, replacingDatasetTileWithBlock = false, onPreviewLegacySemanticConversion = () => undefined, previewingLegacySemanticConversion = false, semanticTileConversionPreview, onAcceptLegacySemanticConversion = () => undefined, acceptingLegacySemanticConversion = false, onRefreshDatasetTile, onUpdate, onUpdateInteractions, onDelete }: { initialTab?: 'data' | 'visual' | 'interactions'; tile: AppStudioBuildDraft['pages'][number]['layout']['items'][number]; run?: DashboardRunResponse['tiles'][number]; /** The tile's trust from the App's one trust answer (B6). */ trust?: ReaderTrust; pageId: string; page: AppStudioBuildDraft['pages'][number]; pages: AppStudioBuildDraft['pages']; sources: AppStudioBuildDraft['sources']; dataset?: DatasetDescriptor; disabled: boolean; onOpenSources: () => void; onSaveDatasetTileAsBlock: () => void; savingDatasetTileAsBlock: boolean; savedDatasetReviewDraft?: Extract<DatasetTileSaveAsBlockResponse, { ok: true }>; onReplaceDatasetTileWithBlock?: () => void; replacingDatasetTileWithBlock?: boolean; onPreviewLegacySemanticConversion?: () => void; previewingLegacySemanticConversion?: boolean; semanticTileConversionPreview?: Extract<SemanticTileConversionPreviewResponse, { ok: true }>; onAcceptLegacySemanticConversion?: () => void; acceptingLegacySemanticConversion?: boolean; onRefreshDatasetTile: () => void; onUpdate: (patch: Partial<typeof tile>) => void; onUpdateInteractions: (interactions: AppStudioBuildDraft['pages'][number]['interactions']) => void; onDelete: () => void }): JSX.Element {
  const [title, setTitle] = useState(tile.title ?? '');
  const [markdown, setMarkdown] = useState(tile.text?.markdown ?? '');
  const [description, setDescription] = useState(tile.description ?? '');
  const [owner, setOwner] = useState(tile.owner ?? '');
  const [visualizationFeedback, setVisualizationFeedback] = useState<string | null>(null);
  const [tab, setTab] = useState<'data' | 'visual' | 'interactions'>(initialTab);
  useEffect(() => setTitle(tile.title ?? ''), [tile.i, tile.title]);
  useEffect(() => setMarkdown(tile.text?.markdown ?? ''), [tile.i, tile.text?.markdown]);
  useEffect(() => setDescription(tile.description ?? ''), [tile.i, tile.description]);
  useEffect(() => setOwner(tile.owner ?? ''), [tile.i, tile.owner]);
  useEffect(() => setVisualizationFeedback(null), [tile.i]);
  const options = tile.viz.options ?? {};
  const columns = run?.result?.columns ?? [];
  const grainKeyCheck = formatDatasetGrainEvidenceKeyCheck(run?.dataset?.grainRuntimeEvidence);
  // A calculation over certified measures reads as Governed, as it does for readers.
  // A calculation is certified when its inputs are (T2): no separate word for it.
  const calculatedTrust = tile.trustState === 'certified' && Boolean(tile.query?.calculations?.length);
  const currentDatasetEvidence = run && tile.query && isCurrentDatasetTileEvidence(tile, run)
    ? presentDatasetTileEvidence(run)
    : undefined;
  const setOption = (key: string, value: unknown) => onUpdate({ viz: { ...tile.viz, options: { ...options, [key]: value || undefined } } });
  const updateDatasetQuery = (query: TileQuery, recovery?: { visualization: 'table'; message: string }) => {
    if (recovery) {
      setVisualizationFeedback(`${recovery.message} The tile was changed to Table; selected fields were kept.`);
      onUpdate({ query, viz: { ...tile.viz, type: recovery.visualization } });
      return;
    }
    setVisualizationFeedback(null);
    onUpdate({ query });
  };
  // Shelves (RFC 0009): the query follows them, the contract checks it, and
  // the chart type follows what the shelves draw.
  const tileEncoding = tile.query ? (tile.viz.encoding ?? encodingFromQuery(tile.query, tile.viz.type)) : undefined;
  // Numbers a table or pivot can format: the result's number columns, by the names readers see.
  const numberColumns = (run?.status === 'ok' ? run.result?.columnsMeta ?? [] : [])
    .filter((meta) => ['currency', 'percent', 'number', 'count'].includes(meta.kind))
    .map((meta) => ({ name: meta.name, label: tileEncoding?.fields?.[`measure:${meta.name}`]?.label ?? meta.label ?? humanize(meta.name) }));
  const updateShelves = ({ encoding, query: shelfQuery, visualization }: ShelfChange, style = tile.viz.style): string | void => {
    if (!dataset) return 'This tile has no data.';
    if (!shelfQuery.measures.length && !shelfQuery.calculations?.some((calculation) => calculation.expr)) return 'A tile needs at least one measure. Add another before removing this one.';
    // A Show Me pick names its chart; a moved field keeps the chart when the shelves still read that way.
    const type = visualization ?? vizTypeForEncoding(encoding, descriptorTimeField(dataset), tile.viz.type);
    // A pivot asks the warehouse for its totals and shows every group.
    const pivot = type === 'pivot';
    const query = pivot ? withPivotRollups(withoutRowLimit(shelfQuery), encoding, style?.totals) : withoutRollups(shelfQuery);
    const validation = validateTileQuery(dataset, query);
    if (!tileQueryValidationRuns(validation)) return validation.diagnostics[0]?.message ?? 'The data does not cover that field combination.';
    const compatibility = datasetTileVisualizationCompatibility(query, type);
    setVisualizationFeedback(compatibility.compatible ? null : `${compatibility.message} Shown as a Table.`);
    const { style: _style, ...viz } = tile.viz;
    onUpdate({ query, viz: { ...viz, ...(style ? { style } : {}), type: (compatibility.compatible ? type : 'table') as typeof tile.viz.type, encoding } });
  };
  const updateVisualization = (type: typeof tile.viz.type) => {
    if (tile.query && dataset) {
      const visualization = datasetTileVisualizationCompatibility(tile.query, type);
      if (!visualization.compatible) {
        setVisualizationFeedback(`${visualization.message} Choose Table or change the field selection first.`);
        return;
      }
    }
    setVisualizationFeedback(null);
    onUpdate({ viz: { ...tile.viz, type }, ...kpiTileHeightPatch(tile, type) });
  };
  const savedDatasetVisualization = tile.query && dataset
    ? datasetTileVisualizationCompatibility(tile.query, tile.viz.type)
    : undefined;
  const driverTile = Boolean(tile.driver);
  // A forecast tile (advanced analytics) has its own settings, like a driver tile.
  const forecastTile = Boolean(tile.forecast);
  const advancedAnalytics = useAdvancedAnalytics();
  const dataTile = !tile.text && !driverTile && !forecastTile;
  const rowCount = run?.status === 'ok' ? run.result?.rowCount ?? run.result?.rows.length ?? 0 : undefined;
  return <div className="inspector-body">
    <section className="inspector-title"><label htmlFor={`tile-title-${tile.i}`}>Title</label><input id={`tile-title-${tile.i}`} value={title} onChange={(event) => setTitle(event.target.value)} onBlur={() => { if (title.trim() !== (tile.title ?? '')) onUpdate({ title: title.trim() }); }} /></section>
    {dataTile || driverTile || forecastTile ? <section className="inspector-docs">
      <label htmlFor={`tile-description-${tile.i}`}>Description</label>
      {/* An empty string clears the field: a missing key would leave the old text in the draft. */}
      <textarea id={`tile-description-${tile.i}`} rows={2} maxLength={2000} placeholder="What this shows and how to read it" value={description} onChange={(event) => setDescription(event.target.value)} onBlur={() => { if (description.trim() !== (tile.description ?? '')) onUpdate({ description: description.trim() }); }} />
      <label htmlFor={`tile-owner-${tile.i}`}>Owner</label>
      <input id={`tile-owner-${tile.i}`} maxLength={120} placeholder="Who answers for these numbers" value={owner} onChange={(event) => setOwner(event.target.value)} onBlur={() => { if (owner.trim() !== (tile.owner ?? '')) onUpdate({ owner: owner.trim() }); }} />
      <small className="field-help">Readers see the description under the title and the owner in the tile’s receipt.</small>
    </section> : null}
    {dataTile ? <div className="inspector-tabs" role="tablist" aria-label="Tile settings">{([['data', 'Data'], ['visual', 'Visual'], ['interactions', 'Interactions']] as const).map(([id, label]) => <button key={id} type="button" role="tab" aria-selected={tab === id} className={tab === id ? 'on' : ''} onClick={() => setTab(id)}>{label}</button>)}</div> : null}
    {driverTile && tile.driver ? <DriverTileSettings driver={tile.driver} disabled={disabled} onChange={(driver) => onUpdate({ driver })} /> : null}
    {forecastTile && tile.forecast ? <ForecastTileSettings forecast={tile.forecast} available={advancedAnalytics} disabled={disabled} onChange={(forecast) => onUpdate({ forecast })} /> : null}
    {!dataTile && !driverTile && !forecastTile ? <>
    {tile.text ? <section><label>Content</label><textarea rows={7} value={markdown} onChange={(event) => setMarkdown(event.target.value)} onBlur={() => { if (markdown !== tile.text?.markdown) onUpdate({ text: { markdown } }); }} /><small className="field-help">Safe Markdown only. Executable HTML and JavaScript are not supported.</small></section> : null}
    <section><label>Responsive size</label><div className="size-buttons">{[['Compact', 3, 2], ['Standard', 6, 4], ['Wide', 12, 4], ['Tall', 6, 7]].map(([label, w, h]) => <button key={label} type="button" onClick={() => onUpdate({ w: Number(w), h: Number(h) })}>{label}</button>)}</div></section>
    </> : null}
    {dataTile && tab === 'data' ? <>
    {tile.query && dataset && tileEncoding ? <DatasetTileQueryInspector descriptor={dataset} query={tile.query} visualization={tile.viz.type} encoding={tileEncoding} disabled={disabled} onChange={updateDatasetQuery} onShelves={updateShelves} onOpenSources={onOpenSources} result={run?.status === 'ok' ? run.result : undefined} /> : null}
    <section className="data-trust"><label>Data & trust</label>{trust ? <div><span className={`trust-dot ${trust.state === 'certified' ? 'certified' : 'review_required'}`} /><strong>{trust.state === 'certified' ? (run?.certification ? certifiedByLabel(run.certification) : trust.byline ?? trust.label) : trust.label}</strong></div> : <div><span className={`trust-dot ${tile.trustState === 'certified' ? 'certified' : 'review_required'}`} /><strong>{tile.trustState === 'certified' && run?.certification ? certifiedByLabel(run.certification) : trustLabel(tile.trustState)}</strong></div>}{trust && trust.state !== 'certified' ? <small>{trust.detail}</small> : null}{trust?.warning ? <small style={{ color: 'var(--status-warning)' }}>{trust.warning}{trust.warningDetail ? `: ${trust.warningDetail}` : ''}.</small> : null}{tile.trustState === 'certified' && plainCertificationChecks(run?.certification?.checks).length ? <small>Checks passed: {plainCertificationChecks(run?.certification?.checks).join(' · ')}</small> : null}{calculatedTrust ? <small>Calculated from certified data: every input is certified.</small> : null}<p>{tile.query && dataset ? `${dataset.kind === 'semantic' ? 'Metrics' : 'Data'}: ${dataset.label}` : tile.block ? `Saved query · ${trust ? (trust.state === 'certified' ? (run?.certification ? certifiedByLabel(run.certification) : trust.byline ?? trust.label) : trust.label) : trustLabel(tile.trustState)}: ${sourceDisplayName('blockId' in tile.block ? tile.block.blockId : tile.block.ref)}` : tile.semantic ? `Metrics: ${sourceDisplayName(tile.semantic.id)}` : tile.draftAnalysis ? `Draft DQL · Not certified yet: ${tile.title?.trim() || fileDisplayName(tile.draftAnalysis.ref) || DRAFT_FROM_ASK}` : 'Page content'}</p>{tile.sourceEvidence?.slice(0, 2).map((evidence, index) => <small key={`${evidence.source}-${index}`}>{evidence.reason}</small>)}{run ? <small>{run.status === 'ok' ? rowCountWords(run.result?.rowCount ?? run.result?.rows.length ?? 0) : run.error}</small> : null}{grainKeyCheck ? <small>Full-source key check: {grainKeyCheck}</small> : null}{run?.dataset?.cacheDelivery ? <div className="dataset-cache-delivery"><small>Cached {new Date(run.dataset.cacheDelivery.cachedAt).toLocaleString()} · this is not fresh publication or reusable-block evidence.</small><button type="button" disabled={disabled} onClick={onRefreshDatasetTile}>Refresh live data</button></div> : null}{tile.query ? <details className="dataset-dql-receipt"><summary>View execution evidence</summary>{currentDatasetEvidence ? <DatasetTileExecutionEvidence presentation={currentDatasetEvidence} /> : <p>{run ? 'This execution evidence no longer matches the selected Dataset source or query. Run a governed preview to inspect the current Dataset query, executed SQL, binding evidence, and provenance.' : 'Run a governed preview to inspect the current Dataset query, executed SQL, binding evidence, and provenance.'}</p>}</details> : null}{tile.query ? <div className="dataset-reusable-block"><strong>Reusable saved query</strong><p>Save this settled result as a separate review draft. This App tile stays unchanged and the new saved query is not certified.</p><button type="button" disabled={disabled || savingDatasetTileAsBlock || replacingDatasetTileWithBlock || !currentDatasetEvidence || Boolean(run?.dataset?.cacheDelivery)} onClick={onSaveDatasetTileAsBlock}>{savingDatasetTileAsBlock ? 'Saving review draft…' : 'Save as reusable review draft'}</button>{savedDatasetReviewDraft ? <div className="dataset-review-replacement"><small>Saved review draft{fileDisplayName(savedDatasetReviewDraft.path) ? `: ${fileDisplayName(savedDatasetReviewDraft.path)}` : ''}</small>{savedDatasetReviewDraft.replacementEligible ? <button type="button" disabled={disabled || savingDatasetTileAsBlock || replacingDatasetTileWithBlock || !currentDatasetEvidence || Boolean(run?.dataset?.cacheDelivery)} onClick={onReplaceDatasetTileWithBlock}>{replacingDatasetTileWithBlock ? 'Proving equivalence…' : 'Replace with this review draft'}</button> : <small>{savedDatasetReviewDraft.replacementMessage ?? 'This saved draft is fixed-value only and cannot replace the interactive Dataset tile.'}</small>}</div> : null}{!currentDatasetEvidence ? <small>Run the current Dataset tile before saving it.</small> : null}{run?.dataset?.cacheDelivery ? <small>Refresh live data before saving or replacing this tile.</small> : null}</div> : null}</section>
    {tile.semantic && !tile.query ? <section className="dataset-reusable-block"><strong>Convert to a field query</strong><p>Preview an exact field-query mapping for this legacy semantic tile. ZLens runs both paths in one fresh read scope before it can apply the change. The original semantic payload is retained as provenance; this does not certify the source.</p><button type="button" disabled={disabled || previewingLegacySemanticConversion || acceptingLegacySemanticConversion} onClick={onPreviewLegacySemanticConversion}>{previewingLegacySemanticConversion ? 'Proving conversion…' : 'Preview Dataset conversion'}</button>{semanticTileConversionPreview ? <div className="dataset-review-replacement"><small>Mapped source: {semanticTileConversionPreview.candidate.sourceId}</small><small>Mapped query: {semanticTileConversionPreview.candidate.query.measures.map((measure) => measure.measure).join(', ')}{semanticTileConversionPreview.candidate.query.dimensions.length ? ` by ${semanticTileConversionPreview.candidate.query.dimensions.map((dimension) => dimension.field).join(', ')}` : ''}</small><button type="button" disabled={disabled || previewingLegacySemanticConversion || acceptingLegacySemanticConversion} onClick={onAcceptLegacySemanticConversion}>{acceptingLegacySemanticConversion ? 'Rechecking and applying…' : 'Apply Dataset conversion'}</button></div> : <small>Preview first. Unsupported bindings, source drift, or an incomplete comparison stay with the original semantic tile.</small>}</section> : null}
    </> : null}
    {dataTile && tab === 'visual' ? <>
    {advancedAnalytics && canMarkUnusual(tile) ? <UnusualMarkerSetting marker={tile.unusual} disabled={disabled} onChange={(marker) => onUpdate({ unusual: marker } as unknown as Partial<typeof tile>)} /> : null}
    {tile.query && dataset && tileEncoding ? <section><ShowMePanel suggestions={tileShowMe(dataset, tileEncoding, tile.query, run?.status === 'ok' ? run.result : undefined)} current={currentShowMeChart(tile.viz.type, tileEncoding, descriptorTimeField(dataset))} disabled={disabled} onPick={(suggestion) => { const encoding = applyShowMe(tileEncoding, suggestion); const message = updateShelves({ encoding, query: queryFromEncoding(encoding, tile.query!, descriptorTimeGrain(dataset)), visualization: suggestion.viz }); if (message) setVisualizationFeedback(message); }} />{visualizationFeedback ? <small className="dataset-interaction-message" role="status">{visualizationFeedback}</small> : null}</section> : <section><label>Chart</label><div className="chart-type-grid" role="radiogroup" aria-label="Chart type">{CHART_TYPE_OPTIONS.map(([type, label]) => { const active = tile.viz.type === type || (type === 'single_value' && tile.viz.type === 'kpi'); return <button key={type} type="button" role="radio" aria-checked={active} className={active ? 'on' : ''} disabled={disabled} onClick={() => { if (!active) updateVisualization(type); }}>{chartTypeIcon(type)}<span>{label}</span></button>; })}</div>{savedDatasetVisualization && !savedDatasetVisualization.compatible ? <small className="dataset-builder-error" role="alert">{savedDatasetVisualization.message} Choose Table to keep all selected fields visible.</small> : null}{visualizationFeedback ? <small className="dataset-interaction-message" role="status">{visualizationFeedback}</small> : null}</section>}
    {!tile.text && !(tile.query && tileEncoding) ? <section className="field-mapping"><label>Field mapping</label><div><span>X / category</span><select value={String(options.x ?? '')} onChange={(event) => setOption('x', event.target.value)}><option value="">Auto</option>{columns.map((column) => <option key={column} value={column}>{humanize(column)}</option>)}</select></div><div><span>Y / value</span><select value={String(options.y ?? '')} onChange={(event) => setOption('y', event.target.value)}><option value="">Auto</option>{columns.map((column) => <option key={column} value={column}>{humanize(column)}</option>)}</select></div><small className="field-help">Run preview to load the exact result fields.</small></section> : null}
    {!tile.text ? <ChartStylePanel
      key={tile.i}
      vizType={tile.viz.type}
      style={tile.viz.style}
      legacyFormat={typeof options.format === 'string' ? options.format : undefined}
      measureColumns={numberColumns}
      {...(numberColumns[0] ? { kpiUnit: (run?.status === 'ok' ? run.result?.columnsMeta?.find((meta) => meta.name === numberColumns[0]!.name)?.kind : undefined) } : {})}
      {...(tile.query && tileEncoding && tile.viz.type === 'pivot' ? {
        onTotals: (totals: PivotTotals) => {
          const message = updateShelves({ encoding: tileEncoding, query: tile.query!, visualization: 'pivot' }, compactVizStyle({ ...(tile.viz.style ?? {}), totals }));
          if (message) setVisualizationFeedback(message);
        },
      } : {})}
      disabled={disabled}
      onChange={(style) => {
        const { style: _previous, ...viz } = tile.viz;
        onUpdate({ viz: style ? { ...viz, style } : viz });
      }}
    /> : null}
    <section><label>Responsive size</label><div className="size-buttons">{[['Compact', 3, 2], ['Standard', 6, 4], ['Wide', 12, 4], ['Tall', 6, 7]].map(([label, w, h]) => <button key={label} type="button" onClick={() => onUpdate({ w: Number(w), h: Number(h) })}>{label}</button>)}</div></section>
    </> : null}
    {dataTile && tab === 'interactions' ? (tile.query && dataset
      ? <DatasetInteractionInspector tile={tile} page={page} pages={pages} sources={sources} descriptor={dataset} disabled={disabled} onChange={onUpdateInteractions} />
      : <p className="field-help">Click actions, cross-filters and drill-downs are available for tiles built from fields.</p>) : null}
    <footer className="inspector-footer">
      {(() => {
        const state = inspectorRunState(tile, run, rowCount);
        return state ? <span className={`run-state ${run?.status === 'ok' ? 'ok' : run ? 'error' : ''}`}>{state}</span> : <span />;
      })()}
      <button type="button" className="delete-component" onClick={onDelete}><Trash2 size={14} /> Remove</button>
    </footer>
  </div>;
}

function DatasetEvidenceRows({ rows }: { rows: DatasetEvidenceRow[] }): JSX.Element | null {
  if (rows.length === 0) return null;
  return <dl className="dataset-evidence-rows">{rows.map((row) => <div key={`${row.label}:${row.value}`}><dt>{row.label}</dt><dd>{row.value}</dd></div>)}</dl>;
}

function DatasetTileExecutionEvidence({ presentation }: { presentation: DatasetTileEvidencePresentation }): JSX.Element {
  return <div className="dataset-execution-evidence">
    <small>Authored field query specification (declarative; not DQL)</small>
    <pre>{presentation.authoredQuerySpec ?? presentation.authoredQuerySpecUnavailable}</pre>
    <small>Executed SQL (server returned)</small>
    <pre>{presentation.executedSql ?? presentation.executedSqlUnavailable}</pre>
    <small>Bound parameter evidence (values redacted)</small>
    <DatasetEvidenceRows rows={presentation.parameterEvidence} />
    <small>Execution provenance</small>
    <DatasetEvidenceRows rows={presentation.provenance} />
    <small>{presentation.receipt.kind === 'semantic_provider_receipt' ? 'Semantic provider execution receipt' : 'Provider execution receipt'}</small>
    {presentation.receipt.rows.length ? <DatasetEvidenceRows rows={presentation.receipt.rows} /> : null}
    {presentation.receipt.notice ? <p>{presentation.receipt.notice}</p> : null}
  </div>;
}

function StaticComponentPreview({ loading, view }: { loading: boolean; view?: string }): JSX.Element {
  if (loading) {
    // The skeleton takes the tile's final shape, so the page does not jump
    // when results arrive.
    const shape = view === 'single_value' || view === 'kpi' ? 'kpi' : view === 'table' || view === 'pivot' ? 'table' : view === 'line' || view === 'area' ? 'line' : 'bars';
    return <div className={`preview-skeleton ${shape}`} role="status" aria-busy="true">
      <span className="visually-hidden">Running preview…</span>
      {shape === 'kpi' ? <><i className="sk-value" /><i className="sk-caption" /></> : null}
      {shape === 'table' ? Array.from({ length: 5 }, (_, index) => <i key={index} className="sk-row" />) : null}
      {shape === 'bars' ? <div className="sk-bars">{[62, 84, 48, 72, 36, 58].map((height, index) => <i key={index} style={{ height: `${height}%` }} />)}</div> : null}
      {shape === 'line' ? <svg className="sk-line" viewBox="0 0 200 80" preserveAspectRatio="none" aria-hidden="true"><path d="M0 60 L30 48 L60 54 L90 30 L120 38 L150 20 L200 26" /></svg> : null}
    </div>;
  }
  return <div className="preview-state idle"><span className="preview-idle-mark"><Play size={15} /></span><strong>Preview is not loaded</strong><span>App Studio runs this automatically when the data tile is added. Use Run preview to refresh an older draft.</span></div>;
}

function StudioFilterControl({
  filter,
  availability,
  searchSource,
  value,
  applying,
  onChange,
}: {
  filter: NonNullable<AppStudioBuildDraft['pages'][number]['filters']>[number];
  availability?: StudioFilterAvailability;
  /** The Dataset field behind the values, so a capped list can search every value. */
  searchSource?: FilterValueSource;
  value: unknown;
  applying: boolean;
  onChange: (value: unknown) => void;
}): JSX.Element {
  const label = filter.label ?? humanize(filter.id);
  const optionValues = Array.from(new Set([...(filter.options ?? []), ...(availability?.values ?? [])]));
  const [query, setQuery] = useState(String(value ?? ''));
  useEffect(() => setQuery(String(value ?? '')), [value]);
  if (filter.type === 'daterange') {
    const range = value && typeof value === 'object' && !Array.isArray(value) ? value as { start?: string; end?: string } : {};
    const hint = studioDateControlHint({ type: 'daterange', value, availability });
    // No min/max: a reader may pick any day, and the run's own dates are only a hint.
    // A one-sided range says so on the control itself ("From 1 Mar 2025").
    const oneSided = Boolean(range.start) !== Boolean(range.end);
    return <label className={`studio-filter range ${hint.empty ? 'empty' : ''} ${oneSided ? 'one-sided' : ''}`} aria-busy={applying}><span>{label}</span><DateRangePresetSelect label={label} value={value} timezone={filterTimezone(filter)} onChange={(next) => onChange(next ?? {})} /><input type="date" aria-label={`${label} start`} value={range.start ?? ''} onChange={(event) => onChange({ ...range, start: event.target.value })} /><i>–</i><input type="date" aria-label={`${label} end`} value={range.end ?? ''} onChange={(event) => onChange({ ...range, end: event.target.value })} /><small><span>{hint.text}</span>{applying ? <em> · applying…</em> : null}</small></label>;
  }
  if (filter.type === 'boolean') {
    return <label className="studio-filter boolean" aria-busy={applying}><input type="checkbox" checked={Boolean(value)} onChange={(event) => onChange(event.target.checked)} /><span>{label}</span></label>;
  }
  if (filter.type === 'date') {
    const hint = studioDateControlHint({ type: 'date', value, availability });
    return <label className={`studio-filter ${hint.empty ? 'empty' : ''}`} aria-busy={applying}><span>{label}</span><input type="date" aria-label={label} value={String(value ?? '')} onChange={(event) => onChange(event.target.value)} /><small><span>{hint.text}</span>{applying ? <em> · applying…</em> : null}</small></label>;
  }
  if (optionValues.length > 0 && (filter.type === 'select' || filter.type === 'multiselect')) {
    return <StudioFilterDropdown label={label} values={optionValues} value={value} multiple={filter.type === 'multiselect'} applying={applying} truncated={availability?.truncated ?? false} {...(availability?.valueCount !== undefined ? { valueCount: availability.valueCount } : {})} {...(availability?.valueCountCapped ? { valueCountCapped: true } : {})} {...(searchSource ? { searchSource } : {})} onChange={onChange} />;
  }
  if (optionValues.length > 0 && filter.type === 'search') {
    const listId = `studio-filter-${filter.id.replace(/[^a-z0-9_-]/gi, '-')}-options`;
    return <div className="studio-filter searchable" aria-busy={applying}>
      <label htmlFor={`${listId}-input`}>{label}</label>
      <span className="studio-filter-combobox"><Search size={12} aria-hidden="true" /><input id={`${listId}-input`} type="search" list={listId} value={query} placeholder="All values" autoComplete="off" onChange={(event) => {
        const nextQuery = event.target.value;
        setQuery(nextQuery);
        onChange(nextQuery);
      }} /><ChevronDown size={12} aria-hidden="true" /></span>
      <datalist id={listId}>{optionValues.map((option) => <option key={option} value={option} />)}</datalist>
      <small>{applying ? 'Applying…' : `${optionValues.length}${availability?.truncated ? '+' : ''} ${optionValues.length === 1 && !availability?.truncated ? 'value' : 'values'} · type or choose`}</small>
    </div>;
  }
  return <label className="studio-filter" aria-busy={applying}><span>{label}</span><input type={filter.type === 'number' ? 'number' : 'search'} value={String(value ?? '')} placeholder="All values" onChange={(event) => onChange(filter.type === 'number' && event.target.value !== '' ? Number(event.target.value) : event.target.value)} /><small>{applying ? 'Applying…' : 'Updates automatically'}</small></label>;
}

/**
 * "Rolled up from a saved query" (and other grain adaptations) as an info
 * icon in the tile header, with the explanation in its tooltip. As a block
 * above the result it covered a KPI's number at the default tile size.
 */
export function TileAdaptedNote({ run }: { run?: DashboardRunResponse['tiles'][number] }): JSX.Element | null {
  const adapted = datasetTileNotices(run).filter((notice) => notice.kind === 'adapted');
  if (!adapted.length) return null;
  return <span className="tile-adapted-note" role="note" tabIndex={0} aria-label={adapted.map((notice) => `${notice.label}: ${notice.detail}`).join(' ')} title={adapted.map((notice) => `${notice.label}. ${notice.detail}`).join('\n')}><Info size={12} aria-hidden="true" /></span>;
}

export function StudioFilterDropdown({
  label,
  values,
  value,
  multiple,
  applying,
  truncated,
  valueCount,
  valueCountCapped,
  searchSource,
  onChange,
}: {
  label: string;
  values: string[];
  value: unknown;
  multiple: boolean;
  applying: boolean;
  truncated: boolean;
  /** How many values the field has, when the server counted them. */
  valueCount?: number;
  valueCountCapped?: boolean;
  /** Where to search every value when the list is capped. */
  searchSource?: FilterValueSource;
  onChange: (value: unknown) => void;
}): JSX.Element {
  const [query, setQuery] = useState('');
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const selected = multiple
    ? new Set(Array.isArray(value) ? value.map(String) : value === undefined || value === null || value === '' ? [] : [String(value)])
    : new Set(value === undefined || value === null || value === '' ? [] : [String(value)]);
  const list: FilterValueList = { values, truncated, ...(valueCount !== undefined ? { valueCount } : {}), ...(valueCountCapped ? { valueCountCapped: true } : {}) };
  const search = useFilterValueSearch(searchSource, list, query);
  const visible = search.values;
  const capHint = filterValueCapHint(list);
  const summary = selected.size === 0
    ? 'All values'
    : multiple
      ? `${selected.size} selected`
      : [...selected][0];
  const selectValue = (option: string) => {
    if (!multiple) {
      onChange(option);
      if (detailsRef.current) detailsRef.current.open = false;
      setQuery('');
      return;
    }
    const next = new Set(selected);
    if (next.has(option)) next.delete(option); else next.add(option);
    onChange([...next]);
  };
  return <details ref={detailsRef} className="studio-filter dropdown" aria-busy={applying}>
    <summary><span><small>{label}</small><strong>{summary}</strong></span><ChevronDown size={12} /></summary>
    <div className="studio-filter-menu">
      <label><Search size={12} /><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search values" autoComplete="off" /></label>
      <button type="button" className="filter-option-clear" onClick={() => { onChange(multiple ? [] : ''); if (!multiple && detailsRef.current) detailsRef.current.open = false; }}>All values</button>
      <div>{visible.map((option) => <button key={option} type="button" className={selected.has(option) ? 'on' : ''} onClick={() => selectValue(option)}>{multiple ? <span className="filter-option-check">{selected.has(option) ? <Check size={11} /> : null}</span> : null}<span>{option}</span>{!multiple && selected.has(option) ? <Check size={12} /> : null}</button>)}</div>
      {visible.length === 0 ? <small>{search.searching ? 'Searching all values…' : 'No matching values'}</small> : null}
      <footer>{applying ? 'Applying…' : query.trim() && search.searching ? 'Searching all values…' : query.trim() && search.truncated ? `First ${visible.length} matches · type more to narrow` : query.trim() ? `${visible.length} ${visible.length === 1 ? 'match' : 'matches'}` : capHint ?? `${values.length}${truncated ? '+' : ''} available values`}</footer>
    </div>
  </details>;
}

type StudioTile = AppStudioBuildDraft['pages'][number]['layout']['items'][number];

/** What a tile preview's actions call: always the Studio's newest handlers (see tileHandlersRef). */
type StudioTileHandlers = {
  applyDatasetCrossFilter: (tile: StudioTile, field: string, values: unknown[]) => void;
  exploreDatasetHierarchy: (tile: StudioTile, candidate: RuntimeDatasetHierarchyDrillCandidate, row: Record<string, unknown>) => void;
  returnFromDatasetHierarchy: (tileId: string) => void;
  navigateFromDatasetTile: (tile: StudioTile) => void;
  linkDatasetTileField: (tile: StudioTile) => void;
  openMarkMenu: (tile: StudioTile, run: DashboardRunResponse['tiles'][number] | undefined, row: Record<string, unknown>, at: MarkPointer | undefined, candidates: RuntimeDatasetHierarchyDrillCandidate[]) => void;
  previewRun: DashboardRunResponse | null;
};

const VALUE_COMPARED_PREVIEW_PROPS = new Set(['crossFilterFields', 'activeCrossFilters', 'linkProposal']);

/**
 * Whether a tile preview would draw the same: its data props are the same (by
 * value for the small lists built each render); its action props are not
 * compared, because they call the newest handlers through a ref. A field
 * click on one tile no longer draws every chart on the page again.
 */
export function sameTilePreviewProps(previous: Record<string, unknown>, next: Record<string, unknown>): boolean {
  for (const key of new Set([...Object.keys(previous), ...Object.keys(next)])) {
    const left = previous[key];
    const right = next[key];
    if (typeof left === 'function' && typeof right === 'function') continue;
    if (Object.is(left, right)) continue;
    if (VALUE_COMPARED_PREVIEW_PROPS.has(key) && JSON.stringify(left) === JSON.stringify(right)) continue;
    return false;
  }
  return true;
}


/**
 * What one field click does to a saved Dataset tile: on a shelf tile it puts
 * the field on the shelf a Tableau author expects, or takes it off every
 * shelf when it is already there (RFC 0009); on a detail tile it toggles the
 * column. A title DQL generated from the fields follows them; a title the
 * author wrote is never touched.
 */
export function tileFieldClickPatch(
  tile: StudioTile,
  field: DatasetField,
  descriptor: DatasetDescriptor,
): { patch: Partial<StudioTile> } | { message: string } | { error: string } {
  if (!tile.query) return { message: 'This tile has no fields to change' };
  if (!tile.query.detail) {
    const ref = field.kind === 'measure' ? { measure: field.name } : { dimension: field.name };
    const current = tile.viz.encoding ?? encodingFromQuery(tile.query, tile.viz.type);
    const encoding = encodingHas(current, ref) ? removeField(current, ref) : addFieldByClick(current, ref, isTimeField(field));
    const query = queryFromEncoding(encoding, tile.query, descriptorTimeGrain(descriptor));
    if (!query.measures.length) return { message: 'A tile needs at least one measure' };
    const validation = validateTileQuery(descriptor, query);
    if (!tileQueryValidationRuns(validation)) return { error: validation.diagnostics[0]?.message ?? 'The data does not cover that field combination.' };
    const type = vizTypeForEncoding(encoding, descriptorTimeField(descriptor), tile.viz.type);
    const viz = datasetTileVisualizationCompatibility(query, type).compatible ? type : 'table';
    const generatedTitle = (tile.title ?? '').trim().toLowerCase() === defaultTileTitle(tile.query, humanize).toLowerCase();
    return { patch: {
      query,
      viz: { ...tile.viz, type: viz as typeof tile.viz.type, encoding },
      ...(generatedTitle ? { title: defaultTileTitle(query, humanize) } : {}),
    } };
  }
  const query = toggleFieldInQuery(tile.query, field);
  if (!query.measures.length && !query.detail) return { message: 'A tile needs at least one measure' };
  const validation = validateTileQuery(descriptor, query);
  if (!tileQueryValidationRuns(validation)) return { error: validation.diagnostics[0]?.message ?? 'The data does not cover that field combination.' };
  return { patch: { query } };
}

export function StudioTilePreview({
  tile,
  run,
  loading,
  themeMode,
  crossFilterFields = [],
  activeCrossFilters = [],
  onSelectDatasetMark,
  onDrillDatasetMark,
  onDrillBack,
  onNavigate,
  hasNavigation = false,
  linkProposal,
  onLinkField,
  sourceLabel,
  chartHeight: placedChartHeight,
  onMark,
}: {
  /** The tile's data, in words, for the click-to-filter hint. */
  sourceLabel?: string;
  /** A clicked mark opens the click menu (RFC 0009 step 6a). */
  onMark?: (row: Record<string, unknown>, at: MarkPointer | undefined, hierarchyCandidates: RuntimeDatasetHierarchyDrillCandidate[]) => void;
  tile: AppStudioBuildDraft['pages'][number]['layout']['items'][number];
  run?: DashboardRunResponse['tiles'][number];
  loading: boolean;
  themeMode: ThemeMode;
  /** Chart height from the tile's grid rows on the placed canvas. */
  chartHeight?: number;
  crossFilterFields?: string[];
  activeCrossFilters?: StudioDatasetCrossFilter[];
  onSelectDatasetMark?: (field: string, values: unknown[]) => void;
  onDrillDatasetMark?: (candidate: RuntimeDatasetHierarchyDrillCandidate, row: Record<string, unknown>) => void;
  onDrillBack?: () => void;
  onNavigate?: () => void;
  hasNavigation?: boolean;
  /** Same-name, same-type fields on page Datasets this tile could filter. */
  linkProposal?: DatasetCrossFilterLinkProposal;
  onLinkField?: () => void;
}): JSX.Element {
  const frameRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(560);
  const [height, setHeight] = useState(190);
  // The card's height comes from its grid rows (see studio-component-card),
  // while this frame's measured height follows its own content. Sizing the
  // chart from the rows keeps it stable: it can neither grow nor shrink the
  // frame it sits in.
  // On the placed canvas the grid rows fix the card, and the chart area is
  // whatever the notices and controls leave (a flex item with a zero basis).
  // Its size never depends on the chart, so measuring it is safe there.
  const bodyRef = useRef<HTMLDivElement>(null);
  const [bodyHeight, setBodyHeight] = useState<number | null>(null);
  const placed = placedChartHeight !== undefined;
  const chartHeight = placed
    ? Math.max(96, bodyHeight ?? placedChartHeight)
    : Math.max(120, tile.h * 68 - 56);
  useEffect(() => {
    const node = bodyRef.current;
    if (!placed || !node || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => setBodyHeight(Math.floor(entry.contentRect.height)));
    observer.observe(node);
    return () => observer.disconnect();
  }, [placed, run]);
  const [markActionId, setMarkActionId] = useState<string>('filter');
  const [barShowAll, setBarShowAll] = useState(false);
  useEffect(() => {
    const node = frameRef.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      setWidth(Math.max(220, Math.floor(entry.contentRect.width)));
      setHeight(Math.max(120, Math.floor(entry.contentRect.height)));
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [run]);
  if (!run) return <StaticComponentPreview loading={loading} view={tile.viz.type} />;
  if (run.status === 'ok' && run.tileType === 'driver' && run.driver) {
    return <div className="live-component-preview driver"><DriverView analysis={run.driver} compact={tile.h <= 4} /></div>;
  }
  if (run.status === 'ok' && run.tileType === 'forecast' && run.forecast) {
    return <div className="live-component-preview driver"><ForecastView forecast={run.forecast} compact={tile.h <= 4} /></div>;
  }
  if (run.status !== 'ok' && run.error?.startsWith('APP_DATASETS_FEATURE_DISABLED')) {
    return <div className="preview-state error"><strong>Field-based tiles are off</strong><span>{FIELD_TILES_OFF_MESSAGE}</span></div>;
  }
  if (run.status !== 'ok' || !run.result) return <div className="preview-state error"><strong>{humanize(run.status)}</strong><span>{run.error ?? 'This tile could not run with the current source and filters.'}</span></div>;
  const visualization = tile.query
    ? datasetTileVisualizationCompatibility(tile.query, tile.viz.type)
    : undefined;
  if (visualization && !visualization.compatible) {
    return <div className="preview-state error"><strong>Chart needs attention</strong><span>{visualization.message} Choose Table or change the field selection before running this tile.</span></div>;
  }
  const encodedTable = encodedChartConfig(tile).chart === 'table';
  const chart = encodedTable ? 'table' : tile.viz.type === 'single_value' ? 'kpi' : tile.viz.type;
  const chartConfig = {
    ...(run.chartConfig ?? {}),
    ...(tile.viz.options ?? {}),
    chart,
    // The draft's own style wins: the author sees the change before any rerun.
    ...(tile.viz.style ? { style: tile.viz.style, ...(tile.viz.style.palette ? { colorPalette: tile.viz.style.palette } : {}) } : {}),
    // So do its shelves (RFC 0009): axes, series, labels and tooltip.
    ...encodedChartConfig(tile),
    // Values on the bars when there are few, as the reader shows them (V12).
    valueLabels: 'auto',
  } as CellChartConfig;
  // The "unusual" marker (advanced analytics), as readers see it.
  const markedChartConfig = tile.unusual && run.unusual ? withUnusualMarker(chartConfig, run.unusual) : chartConfig;
  const shownResult = encodedTileResult(tile, run.result);
  // Above 50 categories a bar chart draws the top 25 until the author asks for all.
  const barCap = chart === 'table' || chart === 'kpi' || chart === 'pivot'
    ? null
    : barCategoryCap(shownResult, { chart, category: chartConfig.x, value: chartConfig.y, query: tile.query, showAll: barShowAll });
  const hierarchy = run.dataset?.hierarchy;
  const hierarchyCandidates = (hierarchy?.candidates ?? []).filter((candidate) => (
    run.result!.rows.some((row) => row[candidate.fromAlias] !== undefined && row[candidate.fromAlias] !== null)
  ));
  const selectableFields = crossFilterFields.filter((field) => run.result!.columns.includes(field));
  const selectedForTile = activeCrossFilters.filter((filter) => filter.fromTileId === tile.i);
  const markActions = onMark ? [] : datasetMarkActions(selectableFields, hierarchyCandidates);
  const selectedMarkAction = markActions.find((action) => action.id === markActionId) ?? markActions[0];
  const onRowSelect = onMark && tile.query && !tile.query.detail
    ? (row: Record<string, unknown>, at?: MarkPointer) => onMark(row, at, hierarchyCandidates)
    : selectedMarkAction
    ? (row: Record<string, unknown>) => {
      if (selectedMarkAction.kind === 'drill') {
        const candidate = selectedMarkAction.candidate;
        if (onDrillDatasetMark && row[candidate.fromAlias] !== undefined && row[candidate.fromAlias] !== null) {
          onDrillDatasetMark(candidate, row);
        }
        return;
      }
      const selection = datasetMarkSelectionForRow(selectableFields, row);
      if (selection) onSelectDatasetMark?.(selection.field, selection.values);
    }
    : undefined;
  return (
    <div ref={frameRef} className="live-component-preview" onClick={(event) => event.stopPropagation()}>
      <div ref={bodyRef} className="live-component-body">
        {chart === 'kpi' && tile.query && usesKpiCard(tile.query, tile.viz.style)
          ? <KpiCard result={shownResult} query={tile.query} style={tile.viz.style} label={tile.title ?? 'This KPI'} />
          : chart === 'pivot' && tile.query && !tile.query.detail
          ? <PivotTable result={shownResult} layout={pivotLayout(tile.viz.encoding ?? encodingFromQuery(tile.query, 'pivot'), tile.query)} themeMode={themeMode} conditionalFormats={tile.viz.style?.conditional} maxHeight={placed ? chartHeight : height} {...(onRowSelect ? { onCellClick: onRowSelect } : {})} />
          // On the placed canvas the table fills the tile's body, as readers see it: its rows scroll
          // down and sideways inside the tile, and the pager stays in view. Rows as tall as the body,
          // under the table's toolbar, ran past the body's bottom, which cut off the sideways scrollbar,
          // so a narrow tile in Edit showed "1,362,123,45" with no way to see the rest (new-user test V18 p10).
          : chart === 'table' || chart === 'pivot'
          ? <TableOutput result={shownResult} themeMode={themeMode} fill={placed} maxHeight={placed ? chartHeight : height} key={`rows-${tile.viz.style?.rowsPerPage ?? 'auto'}`} initialPageSize={tableRowsPerPage(tile.viz.style, shownResult.rows.length)} onRowClick={onRowSelect} conditionalFormats={tile.viz.style?.conditional} />
          : <>
            <BarCapNote cap={barCap} showAll={barShowAll} onShowAll={setBarShowAll} />
            <ChartOutput result={barCap?.result ?? shownResult} themeMode={themeMode} chartConfig={withBarCategoryLimit({ ...markedChartConfig, title: undefined }, barCap)} availableHeight={barCap?.cappable ? Math.max(96, chartHeight - 24) : chartHeight} availableWidth={width} onMarkSelect={onRowSelect} />
          </>}
      </div>
      {tile.unusual && run.unusual?.status === 'checked' ? <UnusualMarkerNote check={run.unusual} /> : null}
      {selectableFields.length ? <div className={`dataset-mark-controls marks ${selectedForTile.length ? 'has-selection' : ''}`} aria-label="Cross-filter selection">
        <span>Select a result mark</span>
        {selectableFields.flatMap((field) => uniquePreviewValues(run.result!.rows, field).slice(0, 6).map((value) => ({ field, value }))).map(({ field, value }) => <button key={`${field}:${String(value)}`} type="button" className={selectedForTile.some((filter) => filter.field === field && filter.values.some((candidate) => JSON.stringify(candidate) === JSON.stringify(value))) ? 'on' : ''} onClick={() => onSelectDatasetMark?.(field, [value])}>{humanize(field)}: {String(value)}</button>)}
        <small>{chart === 'table' ? 'You can also click a table row.' : 'Values come from this settled result.'}</small>
      </div> : null}
      {hierarchy && (hierarchyCandidates.length > 0 || hierarchy.activeSteps.length > 0) ? <div className="dataset-mark-controls hierarchy" aria-label="Hierarchy exploration">
        <span>Explore hierarchy · unsaved</span>
        {markActions.length > 1 ? <label>Click action <select value={selectedMarkAction?.id ?? ''} onChange={(event) => setMarkActionId(event.target.value)}>
          {markActions.map((action) => <option key={action.id} value={action.id}>{action.kind === 'filter' ? 'Filter linked tiles' : `Drill to ${humanize(action.candidate.toField)}`}</option>)}
        </select></label> : null}
        {selectedMarkAction?.kind === 'drill' ? <small>{markActions.length > 1 ? 'Choose the drill action, then ' : ''}Click a {humanize(selectedMarkAction.candidate.fromField)} mark to drill to {humanize(selectedMarkAction.candidate.toField)}.</small> : null}
        {hierarchy.activeSteps.length > 0 ? <small>All › {hierarchy.activeSteps.map((step) => step.values.map(String).join(', ')).join(' › ')}</small> : null}
        {hierarchy.activeSteps.length > 0 && onDrillBack ? <button type="button" onClick={onDrillBack}>Up one level</button> : null}
      </div> : null}
      {!selectableFields.length && linkProposal && onLinkField ? <div className={`dataset-link-hint ${activeCrossFilters.length ? '' : 'hover-only'}`} role="note">
        <span>{crossFilterHint({ chart, filters: Boolean(onMark), sourceLabel })}</span>
        <button type="button" onClick={onLinkField} title={`Map ${humanize(linkProposal.fieldLabel)} to: ${linkProposal.targetLabels.join(', ')}`}>{onMark ? 'Also filter' : 'Link to'} {linkProposal.mappings.length === 1 ? linkProposal.targetLabels[0] : `${linkProposal.mappings.length} Datasets`} by {humanize(linkProposal.fieldLabel)}</button>
      </div> : null}
      {hasNavigation ? <button type="button" className="dataset-detail-navigation" onClick={onNavigate}>Open details <ArrowRight size={13} /></button> : null}
    </div>
  );
}

/**
 * The click-to-filter hint on a tile (D6): "Clicking a bar filters other
 * Orders tiles." Replaces "Keep only reaches tiles on this Dataset."
 */
export function crossFilterHint(input: { chart: string; filters: boolean; sourceLabel?: string }): string {
  const mark = input.chart === 'table' || input.chart === 'pivot' ? 'row' : input.chart === 'line' || input.chart === 'area' || input.chart === 'scatter' ? 'point' : input.chart === 'pie' || input.chart === 'donut' ? 'slice' : 'bar';
  if (!input.filters) return `Clicking this ${input.chart === 'table' ? 'table' : 'chart'} filters nothing yet.`;
  return `Clicking a ${mark} filters other ${input.sourceLabel ? humanize(input.sourceLabel) : 'tiles on this data'}${input.sourceLabel ? ' tiles' : ''}.`;
}

function datasetCrossFilterFields(
  page: AppStudioBuildDraft['pages'][number],
  tile: AppStudioBuildDraft['pages'][number]['layout']['items'][number],
): string[] {
  if (!tile.query) return [];
  const mapped = new Set((page.interactions?.crossFilter?.mappings ?? [])
    .filter((mapping) => mapping.fromTileId === tile.i)
    .map((mapping) => mapping.fromField));
  return tileQueryOutputAliases(tile.query)
    .filter((output) => output.kind === 'dimension' && mapped.has(output.alias))
    .map((output) => output.alias);
}

function uniquePreviewValues(rows: Array<Record<string, unknown>>, field: string): unknown[] {
  const values = new Map<string, unknown>();
  for (const row of rows) {
    const value = row[field];
    if (value === undefined || value === null || typeof value === 'object') continue;
    values.set(JSON.stringify(value), value);
  }
  return [...values.values()];
}

function restoreOperations(current: AppStudioBuildDraft, target: AppStudioBuildDraft): AppStudioDraftOperation[] {
  return [
    { type: 'set_name', name: target.name },
    { type: 'set_template', template: target.template },
    { type: 'set_frame', frame: target.frame },
    { type: 'set_requirements', requirements: target.requirements, coverage: target.coverage },
    ...current.sources.filter((source) => !target.sources.some((item) => item.id === source.id)).map((source): AppStudioDraftOperation => ({ type: 'remove_source', sourceId: source.id })),
    ...target.sources.map((source): AppStudioDraftOperation => ({ type: 'upsert_source', source })),
    ...current.pages.filter((page) => !target.pages.some((item) => item.id === page.id)).map((page): AppStudioDraftOperation => ({ type: 'remove_page', pageId: page.id })),
    ...target.pages.map((page): AppStudioDraftOperation => ({ type: 'upsert_page', page })),
    ...current.reviewTasks.filter((task) => !target.reviewTasks.some((item) => item.id === task.id)).map((task): AppStudioDraftOperation => ({ type: 'remove_review_task', taskId: task.id })),
    ...target.reviewTasks.map((task): AppStudioDraftOperation => ({ type: 'set_review_task', task })),
  ];
}

function studioTemplatePage(
  page: AppStudioBuildDraft['pages'][number],
  template: StudioTemplate,
  appName: string,
): AppStudioBuildDraft['pages'][number] {
  const contentItems = page.layout.items.filter((item) => !(item.i.startsWith('template-') && item.i.endsWith('-introduction')));
  if (template === 'blank') {
    return {
      ...page,
      sections: [],
      layout: { ...page.layout, items: flowGridLayout(contentItems, 12) },
    };
  }
  const introId = `template-${template}-introduction`;
  const intro = {
    i: introId, x: 0, y: 0, w: 12, h: 2,
    title: template === 'investigation' ? 'Investigation question' : 'Intro',
    sectionId: 'exec_summary',
    text: { markdown: template === 'executive_brief'
      ? `# ${appName}\n\nSummarize the decision and the governed evidence that supports it.`
      : template === 'operational_dashboard'
        ? `# ${appName}\n\nMonitor performance, changes, drivers, and the details that require action.`
        : `# ${appName}\n\nDocument the question, findings, caveats, and supporting evidence.` },
    viz: { type: 'text' },
    sourceClass: 'narrative' as const,
    trustState: 'draft_ready' as const,
    reviewStatus: 'draft_ready' as const,
  };
  const sections = template === 'investigation'
    ? [
      { id: 'exec_summary', title: 'Question', kind: 'exec_summary' as const, order: 0 },
      { id: 'insight', title: 'Findings and comparisons', kind: 'insight' as const, order: 1 },
      { id: 'appendix', title: 'Caveats and evidence', kind: 'appendix' as const, order: 2 },
    ]
    : [
      { id: 'exec_summary', title: 'Executive summary', kind: 'exec_summary' as const, order: 0 },
      { id: 'kpi_band', title: 'Key metrics', kind: 'kpi_band' as const, order: 1 },
      { id: 'insight', title: template === 'executive_brief' ? 'Decision evidence' : 'Trends and drivers', kind: 'insight' as const, order: 2 },
      { id: 'appendix', title: 'Detail and evidence', kind: 'appendix' as const, order: 3 },
    ];
  return {
    ...page,
    sections,
    layout: { ...page.layout, items: flowGridLayout([intro, ...contentItems], 12) },
  };
}

function collapseTemplateIntroductions(
  items: AppStudioBuildDraft['pages'][number]['layout']['items'],
  activeTemplate?: StudioTemplate,
): AppStudioBuildDraft['pages'][number]['layout']['items'] {
  const introductionPrefix = 'template-';
  const introductionSuffix = '-introduction';
  const introductions = items.filter((item) => item.i.startsWith(introductionPrefix) && item.i.endsWith(introductionSuffix));
  if (introductions.length <= 1) return items;
  const preferredId = activeTemplate && activeTemplate !== 'blank' ? `template-${activeTemplate}-introduction` : undefined;
  const preferred = introductions.find((item) => item.i === preferredId) ?? introductions[introductions.length - 1];
  return items.filter((item) => !(item.i.startsWith(introductionPrefix) && item.i.endsWith(introductionSuffix)) || item.i === preferred.i);
}

/**
 * The App's domain as the server stored it on the draft's first page
 * (`createStoredAppBuildDraft`). `general` is the no-domain default, so it
 * returns undefined and lists stay unfiltered.
 */
export function appDraftDomain(draft: Pick<AppStudioBuildDraft, 'pages'> | null | undefined): string | undefined {
  const domain = draft?.pages[0]?.metadata.domain?.trim();
  return domain && domain.toLowerCase() !== 'general' ? domain : undefined;
}

const CHART_TYPE_OPTIONS: Array<[AppStudioBuildDraft['pages'][number]['layout']['items'][number]['viz']['type'], string]> = [
  ['single_value', 'KPI'], ['bar', 'Bar'], ['line', 'Line'], ['area', 'Area'],
  ['table', 'Table'], ['pivot', 'Pivot'], ['scatter', 'Scatter'], ['heatmap', 'Heatmap'],
];

function chartTypeIcon(type: string): JSX.Element {
  if (type === 'single_value' || type === 'kpi') return <Gauge size={16} />;
  if (type === 'table' || type === 'pivot') return <Table2 size={16} />;
  if (type === 'line' || type === 'area') return <LineChart size={16} />;
  if (type === 'scatter' || type === 'heatmap') return <ScatterChart size={16} />;
  return <BarChart3 size={16} />;
}

/** Plain-language count of what applying a proposal does to one page. */
function proposalSummaryText(page: ProposedPage): { text: string; removed: number } {
  const count = (change: string) => page.items.filter((item) => item.change === change).length;
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  const added = count('added');
  const updated = count('updated');
  const removed = count('removed');
  const parts = [
    page.isNew ? 'new page' : '',
    added ? plural(added, 'new tile', 'new tiles') : '',
    updated ? plural(updated, 'changed tile', 'changed tiles') : '',
    page.linkedTileIds.size ? plural(page.linkedTileIds.size, 'new click link', 'new click links') : '',
    removed ? `replaces ${plural(removed, 'existing tile', 'existing tiles')}` : '',
  ].filter(Boolean);
  return { text: parts.length ? parts.join(', ') : 'no changes on this page', removed };
}

/** "Live · 935 rows", and "· first 500 loaded" when the tile holds only the first rows. */
/**
 * What a tile's settings say about its last run. A text or heading tile runs nothing, so it says nothing (V18 p8:
 * a new Text tile said "Not run yet").
 */
export function inspectorRunState(
  tile: Pick<AppStudioBuildDraft['pages'][number]['layout']['items'][number], 'text' | 'viz'> & { forecast?: unknown },
  run: { status: string; result?: { rows: unknown[] } } | undefined,
  rowCount: number | undefined,
): string | null {
  if (tile.text || tile.viz.type === 'text' || tile.viz.type === 'heading') return null;
  if (!run) return 'Not run yet';
  // A forecast tile keeps no rows of its own: its history is a governed query it read.
  if (tile.forecast && run.status === 'ok') return 'Live';
  return run.status === 'ok' ? liveRowsLabel(rowCount ?? 0, run.result?.rows.length) : 'Last run failed';
}

/**
 * A tile switched to a KPI shows one number, so it takes a KPI's height rather than keeping a chart's tall box
 * with the number at its foot (V18 p8), the height Describe with AI and a migrated report give a KPI. Other
 * switches keep the size the author set.
 */
export function kpiTileHeightPatch(
  tile: Pick<AppStudioBuildDraft['pages'][number]['layout']['items'][number], 'h' | 'viz'>,
  type: string,
): { h: number } | Record<string, never> {
  const isKpi = (value: string) => value === 'kpi' || value === 'single_value';
  return isKpi(type) && !isKpi(String(tile.viz.type)) && tile.h > KPI_TILE_ROWS ? { h: KPI_TILE_ROWS } : {};
}

export function liveRowsLabel(rowCount: number, loaded?: number): string {
  const base = `Live · ${rowCount.toLocaleString('en-US')} ${rowCount === 1 ? 'row' : 'rows'}`;
  return typeof loaded === 'number' && loaded < rowCount ? `${base} · first ${loaded.toLocaleString('en-US')} loaded` : base;
}

function tileKindLabel(tile: AppStudioBuildDraft['pages'][number]['layout']['items'][number]): string {
  if (tile.viz.type === 'heading') return 'HEADING';
  if (tile.text) return 'TEXT';
  if (tile.driver) return 'DRIVERS';
  if (tile.forecast) return 'FORECAST';
  const labels: Record<string, string> = { single_value: 'KPI', kpi: 'KPI', bar: 'BAR CHART', line: 'LINE CHART', area: 'AREA CHART', scatter: 'SCATTER', heatmap: 'HEATMAP', table: 'TABLE', pivot: 'PIVOT TABLE' };
  return labels[tile.viz.type] ?? humanize(tile.viz.type).toUpperCase();
}

function componentKindLabel(kind: 'kpi' | 'chart' | 'table'): 'KPI' | 'Chart' | 'Table' {
  return kind === 'kpi' ? 'KPI' : kind === 'table' ? 'Table' : 'Chart';
}

function pageHasDataTiles(page: AppStudioBuildDraft['pages'][number]): boolean {
  return page.layout.items.some(isDataTile);
}

function isDataTile(item: AppStudioBuildDraft['pages'][number]['layout']['items'][number]): boolean {
  return Boolean(item.block || item.semantic || item.draftAnalysis || item.query || item.driver || item.forecast);
}

interface CanvasGesture {
  pageId: string;
  kind: 'move' | 'resize' | 'resize-e' | 'resize-s';
  pointerId: number;
  startX: number;
  startY: number;
  columnPx: number;
  rowStepPx: number;
  origin: AppStudioBuildDraft['pages'][number]['layout']['items'][number];
  base: AppStudioBuildDraft['pages'][number]['layout']['items'];
  items: AppStudioBuildDraft['pages'][number]['layout']['items'];
  moved: boolean;
  /** The pointer is up and the new layout is being saved. */
  committing: boolean;
}

function modifierKeyLabel(): string {
  return typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl+';
}

function templateIcon(id: StudioTemplate): JSX.Element {
  if (id === 'executive_brief') return <FileText size={18} />;
  if (id === 'operational_dashboard') return <LayoutDashboard size={18} />;
  if (id === 'investigation') return <Search size={18} />;
  return <Plus size={18} />;
}

function normalizeViz(type?: string): 'bar' | 'line' | 'area' | 'table' | 'single_value' {
  const value = type?.toLowerCase() ?? '';
  if (value.includes('line') || value.includes('trend')) return 'line';
  if (value.includes('area')) return 'area';
  if (value.includes('table')) return 'table';
  if (value.includes('kpi') || value.includes('single')) return 'single_value';
  return 'bar';
}

function createAppStudioPreviewRunScope(): string {
  return `studio_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

const MemoStudioTilePreview = memo(StudioTilePreview, (previous, next) => sameTilePreviewProps(previous as Record<string, unknown>, next as Record<string, unknown>));

