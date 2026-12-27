import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { AI_TRY_AGAIN, DataStep, PICK_DATA_MYSELF, type DataStepAiProps } from './DataStep';
import { AI_PLAN_FAILED_WORDS, AI_PLAN_STILL_WORKING_WORDS, AI_PLAN_TIMEOUT_WORDS } from '../app-studio-words';
import { StudioErrorBanner } from './studio-ui';
import { DataPanel } from './DataPanel';
import { AddDataBrowser, RemoveDataButton } from './AddDataBrowser';
import { appDataItems, appDataSourceFromCandidate } from './app-data';
import { aiProposal, draftWith, marginMetrics, orderLinesDataset, topCustomersQuery } from './app-data.fixtures';
import { APP_STUDIO_AI_ACTIVITY_LABELS } from '../app-studio-ai-activity';
import { APP_STUDIO_V2_STYLES } from '../app-studio-v2-styles';
import {
  appStudioAiComposeRequest,
  appStudioAiDataModel,
  appStudioPickedDraftSources,
  appStudioProposalRequiredSourceIds,
  appStudioProposalSourceAddMode,
  summarizeAppStudioAiPlan,
} from '../app-studio-ai-plan';

const browser = { onAdd: vi.fn(async () => true), onRemove: vi.fn(), onChangePolicy: vi.fn() };

describe('Data step (design D3)', () => {
  it('asks for the App data before the canvas, with Open canvas and Skip', () => {
    const markup = renderToStaticMarkup(<DataStep draft={draftWith()} known={[]} onBack={vi.fn()} onOpenCanvas={vi.fn()} onSkip={vi.fn()} browser={browser} />);
    expect(markup).toContain('Data for this App');
    expect(markup).toContain('Pick the data this App will use. You can add more later from the Data panel.');
    expect(markup).toContain('This App&#x27;s data');
    expect(markup).toContain('No data yet');
    expect(markup).toContain('Skip, start empty');
    expect(markup).not.toContain('Open blank Studio');
    expect(markup).not.toContain('Open canvas with');
    expect(markup).toContain('aria-label="Kind of data"');
  });

  it('lists the App data with type, trust and domain, and counts it on Open canvas', () => {
    const draft = draftWith({ sources: [appDataSourceFromCandidate(orderLinesDataset)] });
    const markup = renderToStaticMarkup(<DataStep draft={draft} known={[orderLinesDataset]} onBack={vi.fn()} onOpenCanvas={vi.fn()} onSkip={vi.fn()} browser={browser} />);
    expect(markup).toContain('Open Studio with 1 source');
    // The origin label: a Dataset written in DQL is a saved query made row-level.
    expect(markup).toContain('Saved query · Certified · Commerce');
    expect(markup).toContain('aria-label="Remove Order Lines from this App"');
    expect(markup).toContain('1 source');
  });
});

describe('Describe with AI could not plan the App (new-user test V8, item 4)', () => {
  it('opens the manual picker with a plain message, Try AI again, and Add to App on', () => {
    const onRetry = vi.fn();
    const props = {
      draft: draftWith(), known: [], onBack: vi.fn(), onOpenCanvas: vi.fn(), onSkip: vi.fn(), browser,
      aiFallback: { error: 'APP_BUILD_PLANNER_OUTPUT_INVALID: the configured App Builder provider did not return valid JSON for the build brief.', onRetry, onDismiss: vi.fn() },
    };
    const markup = renderToStaticMarkup(<DataStep {...props} />);
    const tree = flatten(<DataStep {...props} />);
    expect(markup).toContain('Data for this App');
    expect(markup).toContain(AI_PLAN_FAILED_WORDS);
    // No code, and no technical reply under Technical details (V13 retest: the empty "(3)" App's Continue).
    expect(markup).not.toContain('APP_BUILD_PLANNER_OUTPUT_INVALID');
    expect(markup).not.toContain('Technical details');
    (button(tree, 'Try AI again').props.onClick as () => void)();
    expect(onRetry).toHaveBeenCalledTimes(1);
    const addData = tree.find((element) => element.type === AddDataBrowser)!;
    expect(addData.props.disabled).toBeFalsy();
  });
});

describe('Data pane: this App data and + Add data (design D5)', () => {
  const draft = draftWith({ sources: [appDataSourceFromCandidate(orderLinesDataset), appDataSourceFromCandidate(topCustomersQuery)] });
  const appData = appDataItems(draft.sources, [orderLinesDataset, topCustomersQuery]);
  const props = {
    appData,
    target: { kind: 'none' as const },
    disabled: false,
    onChoose: vi.fn(),
    onPickField: vi.fn(),
    onAddData: vi.fn(),
    onAddSavedQuery: vi.fn(),
    onAddContent: vi.fn(),
  };

  it('lists the App data first, then + Add data, with no separate table or all-sources entries', () => {
    const markup = renderToStaticMarkup(<DataPanel {...props} active={appData[0]!} defaultPickerOpen />);
    expect(markup).toContain('This App&#x27;s data');
    expect(markup.indexOf('Order Lines')).toBeLessThan(markup.indexOf('+ Add data…'));
    expect(markup.indexOf('Top Customers')).toBeLessThan(markup.indexOf('+ Add data…'));
    expect(markup).toContain('Saved query · Certified');
    expect(markup).not.toContain('Start from a table…');
    expect(markup).not.toContain('Saved queries and all sources…');
    expect(markup).not.toContain('Browse all sources');
    expect(markup).not.toContain('Use a saved query instead');
  });

  it('builds tiles from a Dataset by its fields', () => {
    const markup = renderToStaticMarkup(<DataPanel {...props} active={appData[0]!} />);
    expect(markup).toContain('Measures');
    expect(markup).toContain('Revenue');
    expect(markup).toContain('Click a field to start a new tile.');
  });

  it('adds a saved query whose columns are not read yet as it is, with no "no fields" note', () => {
    const markup = renderToStaticMarkup(<DataPanel {...props} active={appData[1]!} />);
    expect(markup).toContain('Add as it is');
    expect(markup).toContain('aria-label="Add Top Customers as Table"');
    expect(markup).toContain('aria-label="Add Top Customers as Chart"');
    expect(markup).toContain('aria-label="Add Top Customers as KPI"');
    expect(markup).not.toContain('Saved queries have no fields');
    expect(markup).not.toContain('Search fields');
  });

  it('starts an App with no data from + Add data', () => {
    const markup = renderToStaticMarkup(<DataPanel {...props} appData={[]} active={null} />);
    expect(markup).toContain('This App has no data yet');
    expect(markup).toContain('Add data</button>');
  });
});

// ── AI mode (design D3, AI path) ─────────────────────────────────────────────

type Tree = { type: unknown; props: Record<string, unknown> & { children?: unknown } };

/** Expand hook-free components into host elements; AddDataBrowser stays one element. */
function flatten(node: unknown, out: Tree[] = []): Tree[] {
  if (Array.isArray(node)) { node.forEach((child) => flatten(child, out)); return out; }
  if (!node || typeof node !== 'object' || !('props' in node)) return out;
  const element = node as Tree;
  if (typeof element.type === 'function' && element.type !== AddDataBrowser && element.type !== RemoveDataButton) {
    return flatten((element.type as (props: unknown) => unknown)(element.props), out);
  }
  out.push(element);
  flatten(element.props.children, out);
  return out;
}

function textOf(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node && typeof node === 'object' && 'props' in node) return textOf((node as Tree).props.children);
  return '';
}

function button(tree: Tree[], name: string | RegExp): Tree {
  const match = tree.find((element) => element.type === 'button'
    && [String(element.props['aria-label'] ?? ''), textOf(element.props.children)].some((label) => (typeof name === 'string' ? label === name : name.test(label))));
  if (!match) throw new Error(`No button ${String(name)}`);
  return match;
}

function aiProps(overrides: Partial<DataStepAiProps> = {}, selected?: Set<string>): DataStepAiProps {
  const proposal = aiProposal();
  const summary = summarizeAppStudioAiPlan(proposal);
  const picks = selected ?? new Set(proposal.defaultSelectedSourceIds);
  return {
    status: 'ready',
    goal: summary.frame!.goal,
    model: appStudioAiDataModel(proposal, summary, picks, [orderLinesDataset, marginMetrics]),
    activitySteps: APP_STUDIO_AI_ACTIVITY_LABELS,
    activityIndex: 0,
    plannerLabel: 'Deterministic planner fallback',
    sourcePolicy: 'governed_only',
    busy: false,
    pickedSources: appStudioPickedDraftSources(proposal, picks),
    onRemovePick: vi.fn(),
    onAddBack: vi.fn(),
    onGenerateGap: vi.fn(),
    onAnswer: vi.fn(),
    onRevise: vi.fn(),
    onRetry: vi.fn(),
    onBuildPages: vi.fn(),
    onDiscard: vi.fn(),
    ...overrides,
  };
}

function renderAi(ai: DataStepAiProps, aiBrowser = browser) {
  const props = { draft: draftWith(), known: [], onBack: vi.fn(), onOpenCanvas: vi.fn(), onSkip: vi.fn(), browser: aiBrowser, ai };
  return { markup: renderToStaticMarkup(<DataStep {...props} />), tree: flatten(<DataStep {...props} />) };
}

describe('AI Data step (design D3, AI path)', () => {
  const ordersId = orderLinesDataset.sourceId!;
  const marginId = marginMetrics.sourceId!;

  // V13 retest: the header was the description cut at 60 characters; the plan's short title is shown instead.
  it('names the App with the plan\'s title while the plan is reviewed', () => {
    const { markup } = renderAi(aiProps({ appName: 'Warriors 2016 PPG: Regular vs Playoffs' }));
    expect(markup).toContain('<small>Warriors 2016 PPG: Regular vs Playoffs</small>');
    expect(renderAi(aiProps()).markup).toContain(`<small>${draftWith().name}</small>`);
  });

  it('shows the picks with type, trust, domain, the planner reason and their tiles', () => {
    const { markup } = renderAi(aiProps());
    expect(markup).toContain('AI picked 2 sources');
    expect(markup).toContain('For: <strong>Weekly revenue health for finance</strong>');
    expect(markup).toContain('Check the data before AI builds pages. Remove anything you don’t trust.');
    expect(markup).toContain('Deterministic planner fallback');
    expect(markup).toContain('Table · Certified · Commerce');
    expect(markup).toContain('Metrics · Certified · Finance');
    expect(markup).toContain('Why: Order lines carries revenue by order date.');
    expect(markup).toContain('Why: Margin metrics answer profitability.');
    expect(markup).toContain('Creates 1 tile');
    expect(markup).toContain('Build pages with 2 sources');
    // The way to the manual picker says what it does (new-user test V8, item 4).
    expect(markup).toContain('>Pick data myself</button>');
    expect(markup).not.toContain('>Discard</button>');
    // The Add data browser is on the right; picked data shows as Added.
    expect(markup).toContain('aria-label="Kind of data"');
  });

  it('lists the planner notes and the requirements not covered yet, with the review-required DQL action', () => {
    const governed = renderAi(aiProps()).markup;
    expect(governed).toContain('Notes from AI');
    expect(governed).toContain('Revenue by channel was not added because no Dataset has a channel field.');
    expect(governed).toContain('Not covered yet');
    expect(governed).toContain('Which channel drives revenue?');
    // No per-App data rule (T3): drafting DQL for a gap needs no "allow" step.
    expect(governed).toContain('Generate draft DQL');
    expect(governed).not.toMatch(/needs review|data rule/i);
    const review = renderAi(aiProps({ sourcePolicy: 'include_review_required' }));
    expect(review.markup).toContain('Generate draft DQL');
    const generate = vi.fn();
    const withGenerate = renderAi(aiProps({ sourcePolicy: 'include_review_required', onGenerateGap: generate }));
    (button(withGenerate.tree, 'Generate draft DQL').props.onClick as () => void)();
    expect(generate).toHaveBeenCalledWith('channel');
  });

  it('moves a removed pick to AI suggestions, and adds it back', () => {
    const onRemovePick = vi.fn();
    const picked = renderAi(aiProps({ onRemovePick }));
    (button(picked.tree, 'Remove Margin from the AI picks').props.onClick as () => void)();
    expect(onRemovePick).toHaveBeenCalledWith(marginId);

    const onAddBack = vi.fn();
    const removed = renderAi(aiProps({ onAddBack }, new Set([ordersId])));
    expect(removed.markup).toContain('AI picked 1 source');
    expect(removed.markup).toContain('AI suggestions');
    expect(removed.markup).toContain('Build pages with 1 source');
    (button(removed.tree, 'Add back Margin').props.onClick as () => void)();
    expect(onAddBack).toHaveBeenCalledWith(marginId, false);
  });

  it('adds data from the browser as a required source that re-plans, and marks picks Added', () => {
    const onAdd = vi.fn(async () => true);
    const { tree } = renderAi(aiProps(), { ...browser, onAdd });
    const addData = tree.find((element) => element.type === AddDataBrowser)!;
    expect((addData.props.draft as { sources: Array<{ id: string }> }).sources.map((source) => source.id)).toEqual([ordersId, marginId]);
    void (addData.props.onAdd as (id: string, options: { allowReview: boolean }) => Promise<boolean>)(topCustomersQuery.sourceId!, { allowReview: false });
    expect(onAdd).toHaveBeenCalledWith(topCustomersQuery.sourceId, { allowReview: false });
    // A source the proposal did not pick is planned again with every kept pick required.
    const kept = new Set([ordersId, marginId]);
    expect(appStudioProposalSourceAddMode({ alreadyProposed: false, reviewRequired: false, sourcePolicy: 'governed_only' })).toBe('replan');
    expect(appStudioProposalRequiredSourceIds(kept, topCustomersQuery.sourceId)).toEqual([ordersId, marginId, topCustomersQuery.sourceId]);
  });

  // V11 try 2: "AI picked 0 sources · No data picked" and "The AI plan was cut short", with Build pages off and nothing to ask again.
  it('offers Try again when AI picked no data, or when its plan was cut short', () => {
    const onRevise = vi.fn();
    const empty = renderAi(aiProps({ onRevise }, new Set()));
    expect(empty.markup).toContain('No data picked');
    expect(button(empty.tree, /Build pages with/).props.disabled).toBe(true);
    (button(empty.tree, AI_TRY_AGAIN).props.onClick as () => void)();
    expect(onRevise).toHaveBeenCalledTimes(1);

    const proposal = { ...aiProposal(), warnings: ['The AI plan was cut short, so it may cover less than you asked. Add more data or tiles yourself.'] };
    const summary = summarizeAppStudioAiPlan(proposal);
    const cut = renderAi(aiProps({ model: appStudioAiDataModel(proposal, summary, new Set(proposal.defaultSelectedSourceIds), [orderLinesDataset, marginMetrics]) }));
    expect(cut.markup).toContain('The AI plan was cut short');
    expect(button(cut.tree, AI_TRY_AGAIN)).toBeDefined();
    // Not on a plan that was not cut short, and never for keyword suggestions (no AI to ask).
    expect(() => button(renderAi(aiProps()).tree, AI_TRY_AGAIN)).toThrow();
    expect(() => button(renderAi(aiProps({ voice: 'keywords' }, new Set())).tree, AI_TRY_AGAIN)).toThrow();
  });

  it('shows the activity steps while AI re-plans and locks the picks', () => {
    const { markup, tree } = renderAi(aiProps({ status: 'running', activityIndex: 1 }));
    expect(markup).toContain('Updating the plan with your data');
    expect(markup).toContain('aria-current="step"');
    expect(markup).toContain(APP_STUDIO_AI_ACTIVITY_LABELS[1]);
    expect(button(tree, /Build pages with/).props.disabled).toBe(true);
    expect(button(tree, 'Remove Margin from the AI picks').props.disabled).toBe(true);
  });

  it('shows the Data step skeleton with the activity steps while the first proposal runs', () => {
    const { markup, tree } = renderAi(aiProps({ status: 'running', model: undefined, pickedSources: [], goal: 'Revenue health' }));
    expect(markup).toContain('AI is picking data');
    expect(markup).toContain('For: <strong>Revenue health</strong>');
    expect(markup).toContain('Preparing the plan');
    expect(markup).toContain('data-step-skeleton');
    for (const step of APP_STUDIO_AI_ACTIVITY_LABELS) expect(markup).toContain(step);
    expect(button(tree, /Build pages with 0 sources/).props.disabled).toBe(true);
  });

  it('asks the clarification in the Data step and builds pages only once it is answered', () => {
    const proposal = aiProposal({ clarify: true });
    const summary = summarizeAppStudioAiPlan(proposal);
    const onAnswer = vi.fn();
    const { markup, tree } = renderAi(aiProps({ model: appStudioAiDataModel(proposal, summary, new Set(proposal.defaultSelectedSourceIds)), onAnswer }));
    expect(markup).toContain('AI needs one more decision');
    expect(markup).toContain('Which period should the App open on?');
    expect(markup).toContain('Re-run proposal');
    expect(button(tree, /Build pages with/).props.disabled).toBe(true);
    (button(tree, /Last month/).props.onClick as () => void)();
    expect(onAnswer).toHaveBeenCalledWith('period', 'month');
  });

  it('never shows the planner error code, only plain words with the code under Technical details (new-user test V8, item 4)', () => {
    const error = 'APP_BUILD_PLANNER_OUTPUT_INVALID: the configured App Builder provider did not return valid JSON for the build brief.';
    const { markup, tree } = renderAi(aiProps({ status: 'error', activityError: error }));
    const alert = tree.find((element) => element.props.role === 'alert')!;
    const visible = tree.filter((element) => element.type === 'small').map((element) => textOf(element.props.children));
    expect(visible).toContain(AI_PLAN_FAILED_WORDS);
    expect(visible.join(' ')).not.toContain('APP_BUILD_PLANNER_OUTPUT_INVALID');
    expect(textOf(alert.props.children)).toContain(AI_PLAN_FAILED_WORDS);
    // V12: the code showed under Technical details. Not even there now, in the banner or the step.
    expect(markup).not.toMatch(/APP_BUILD_|configured App Builder provider/);
    // V13 retest: nor a technical reply ("The AI answered, but its reply was not a plan ZLens could read."): the
    // message says what to do, and there are no details to open.
    expect(markup).not.toContain('Technical details');
    expect(markup).not.toContain('not a plan ZLens could read');
    const banner = renderToStaticMarkup(<StudioErrorBanner error={error} />);
    expect(banner).not.toContain('APP_BUILD_');
    expect(banner).toContain(AI_PLAN_FAILED_WORDS);
  });

  it('says plainly when AI took too long, and that it is still planning after a while (V12)', () => {
    const timedOut = renderAi(aiProps({ status: 'error', activityError: 'APP_BUILD_PLANNER_TIMEOUT: the AI took longer than 120 s to plan this App.' })).markup;
    expect(timedOut).toContain(AI_PLAN_TIMEOUT_WORDS);
    expect(timedOut).toContain('The AI did not answer within 2 minutes.');
    expect(timedOut).not.toContain('APP_BUILD_');
    const provider = renderAi(aiProps({ status: 'error', activityError: 'APP_BUILD_PLANNER_PROVIDER_FAILED: the configured App Builder provider did not return a build brief. claude: 502 upstream' })).markup;
    expect(provider).toContain('The AI provider said: claude: 502 upstream');
    expect(provider).not.toContain('APP_BUILD_');
    // While it plans, the step has a "still planning" line its style shows after 30 s.
    const running = renderAi(aiProps({ status: 'running', model: undefined, pickedSources: [] })).markup;
    expect(running).toContain(`<small class="data-step-slow">${AI_PLAN_STILL_WORKING_WORDS}</small>`);
  });

  it('keeps Pick data myself available while AI plans and after it failed, with Add to App and Build pages never disabled by a failure (new-user test V8, item 4)', () => {
    const onDiscard = vi.fn();
    const running = renderAi(aiProps({ status: 'running', model: undefined, pickedSources: [], onDiscard }));
    expect(button(running.tree, PICK_DATA_MYSELF).props.disabled).toBeFalsy();
    (button(running.tree, PICK_DATA_MYSELF).props.onClick as () => void)();
    expect(onDiscard).toHaveBeenCalledTimes(1);
    // A failed re-plan keeps the picks usable: Add to App and Build pages stay on.
    const failed = renderAi(aiProps({ status: 'error', activityError: 'APP_BUILD_PLANNER_PROVIDER_FAILED: the configured App Builder provider did not return a build brief. timeout' }));
    expect(button(failed.tree, PICK_DATA_MYSELF).props.disabled).toBeFalsy();
    expect(button(failed.tree, /Build pages with 2 sources/).props.disabled).toBe(false);
    const addData = failed.tree.find((element) => element.type === AddDataBrowser)!;
    expect(addData.props.disabled).toBeFalsy();
  });

  it('Build pages applies the kept sources through the one compose call, with skipped tiles', () => {
    const onBuildPages = vi.fn();
    const { tree } = renderAi(aiProps({ onBuildPages }, new Set([ordersId])));
    (button(tree, /Build pages with 1 source/).props.onClick as () => void)();
    expect(onBuildPages).toHaveBeenCalledTimes(1);
    // The canvas then reviews tiles; Apply sends the Data step selection.
    expect(appStudioAiComposeRequest(draftWith(), 'proposal-1', new Set([ordersId]))).toEqual({
      mode: 'ai', expectedRevision: 3, expectedProposalHash: 'hash', proposalId: 'proposal-1', selectedSourceIds: [ordersId],
    });
    expect(appStudioAiComposeRequest(draftWith(), 'proposal-1', new Set([ordersId]), new Set(['revenue-trend'])).rejectedTileIds).toEqual(['revenue-trend']);
  });
});

/**
 * Power BI run 2, bug 8: a certified query whose last compare with the old report differs showed only
 * "Certified by …" in the App data picker; the warning appeared only once tiles were built. The pickers read
 * the same receipt the tiles do, so they say it first.
 */
describe('the App data pickers say a certified query differs from its old report since (run 2, bug 8)', () => {
  const words = 'Differs from powerbi-export-v2-with-tax (Power BI), 2026-11-30: 25 of 25 values differ (first in Net revenue)';
  const certification = { by: 'DATA_LEAD', at: '2026-11-30T18:13:00.000Z', reportDiffersSince: { words, at: '2026-11-30T18:16:00.000Z' } };
  const drifted = { ...orderLinesDataset, certification };
  const ordersId = orderLinesDataset.sourceId!;
  const pill = /<span class="data-drift-line"><span class="tile-trust-warning data-drift-warning" role="status" aria-label="Differs from the old report since it was certified" title="Differs from the old report since it was certified: Differs from powerbi-export-v2-with-tax[^"]*">.*?<span class="data-drift-full">Differs from the old report since it was certified<\/span><span class="data-drift-short" aria-hidden="true">Differs since certified<\/span><\/span><\/span>/;

  it('AI picked N sources: the pick keeps Certified by, with the warning under it', () => {
    const proposal = aiProposal();
    const summary = summarizeAppStudioAiPlan(proposal);
    const picks = new Set(proposal.defaultSelectedSourceIds);
    const model = appStudioAiDataModel(proposal, summary, picks, [drifted, marginMetrics]);
    const pick = model.picked.find((item) => item.id === ordersId)!;
    expect(pick.meta).toMatch(/^Table · Certified by DATA_LEAD · 30 Nov · Commerce$/);
    expect(pick.warning).toEqual({ warning: 'Differs from the old report since it was certified', warningShort: 'Differs since certified', warningDetail: words });
    // Data with no later compare carries none.
    expect(model.picked.find((item) => item.id !== ordersId)?.warning).toBeUndefined();
    const { markup } = renderAi(aiProps({ model }));
    expect(markup).toMatch(pill);
    expect(markup.match(/data-drift-warning/g)).toHaveLength(1);
  });

  it('Choose your data, This App\'s data and the Add data list say it too', () => {
    const draft = draftWith({ sources: [appDataSourceFromCandidate(drifted)] });
    const step = renderToStaticMarkup(<DataStep draft={draft} known={[drifted]} onBack={vi.fn()} onOpenCanvas={vi.fn()} onSkip={vi.fn()} browser={browser} />);
    expect(step).toMatch(pill);
    const appData = appDataItems(draft.sources, [drifted]);
    const panel = renderToStaticMarkup(<DataPanel appData={appData} active={appData[0]!} target={{ kind: 'none' }} disabled={false} onChoose={vi.fn()} onPickField={vi.fn()} onAddData={vi.fn()} onAddSavedQuery={vi.fn()} onAddContent={vi.fn()} defaultPickerOpen />);
    // The current data and its row in the menu.
    expect(panel.match(/data-drift-warning/g)).toHaveLength(2);
    const list = renderToStaticMarkup(<AddDataBrowser draftId="build_1" draft={draftWith()} sourcePolicy="governed_only" initialItems={[drifted, marginMetrics]} initialTables={[]} onAdd={vi.fn(async () => true)} onRemove={vi.fn()} onChangePolicy={vi.fn()} />);
    expect(list).toMatch(pill);
    expect(list.match(/data-drift-warning/g)).toHaveLength(1);
    // Not certified data never says it, even with an old receipt.
    const review = { ...drifted, trust: 'review_required' as const, status: 'review', lifecycle: 'review' as const };
    expect(renderToStaticMarkup(<AddDataBrowser draftId="build_1" draft={draftWith()} sourcePolicy="governed_only" initialItems={[review]} initialTables={[]} onAdd={vi.fn(async () => true)} onRemove={vi.fn()} onChangePolicy={vi.fn()} />)).not.toContain('data-drift-warning');
  });

  it('reads short in a narrow row, as a tile does', () => {
    expect(APP_STUDIO_V2_STYLES).toContain('.data-drift-line { display:flex; min-width:0; container:data-drift / inline-size; }');
    expect(APP_STUDIO_V2_STYLES).toMatch(/@container data-drift \(max-width: 320px\) \{\s*\.data-drift-warning:has\(\.data-drift-short\) \.data-drift-full \{ display:none; \}\s*\.data-drift-short \{ display:inline; \}/);
    // The data menu lays out its own row words as a grid; the pill inside keeps its one line.
    expect(APP_STUDIO_V2_STYLES).toContain('.dataset-menu button > span { display:grid; gap:1px; min-width:0; }');
    expect(APP_STUDIO_V2_STYLES).not.toContain('.dataset-menu button span {');
  });
});

describe('Add data opened from the "No data tiles" warning (run 27, gap 4)', () => {
  it('offers "Add a tile" for data in the App with no tile, only when Add data places tiles (run 27, gap 4)', () => {
    // The run: the saved query read "Added · Remove" with no tile, and nothing on the row could place one.
    const inApp = draftWith({ sources: [appDataSourceFromCandidate(topCustomersQuery)] });
    const placing = renderToStaticMarkup(<AddDataBrowser draftId="build_1" draft={inApp} initialItems={[topCustomersQuery, marginMetrics]} initialTables={[]} onAdd={vi.fn(async () => true)} onAddTile={vi.fn(async () => true)} onRemove={vi.fn()} />);
    expect(placing).toContain('aria-label="Add a table tile for Top Customers"');
    expect(placing.match(/Add a tile/g)).toHaveLength(1);
    const plain = renderToStaticMarkup(<AddDataBrowser draftId="build_1" draft={inApp} initialItems={[topCustomersQuery, marginMetrics]} initialTables={[]} onAdd={vi.fn(async () => true)} onRemove={vi.fn()} />);
    expect(plain).not.toContain('Add a tile');
  });
});
