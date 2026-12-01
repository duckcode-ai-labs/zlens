import { ArrowLeft, ArrowRight, Database, FileText, Plus, ShieldCheck, Sparkles, X } from 'lucide-react';
import { certifiedByLabel } from '../reader-trust';
import type { AppBlockRecommendation, AppStudioBuildDraft } from '../../../api/client';
import { AddDataBrowser, RemoveDataButton, type AddDataBrowserProps } from './AddDataBrowser';
import { DataDriftPill, StudioErrorBanner, dataName, humanize } from './studio-ui';
import { AI_PLAN_STILL_WORKING_WORDS, studioErrorWords } from '../app-studio-words';
import { appDataItems, dataDriftWarning, openCanvasLabel, sourceOriginLabel, tilesUsingSource, trustLabel } from './app-data';
import {
  appStudioBuildPagesLabel,
  appStudioCreatesTilesLabel,
  type AppStudioAiDataModel,
  type AppStudioAiPick,
} from '../app-studio-ai-plan';
import { appStudioPlannerWords, CONNECT_AI_ACTION, type AppStudioPlannerVoice } from '../app-studio-ai-voice';
import { isSnowflakeApp } from '../../../snowflake-app/snowflake-app-mode';
import { generateGapLabel } from '../../../snowflake-app/snowflake-app-words';

/**
 * The AI mode of the Data step (design D3, AI path): the data an AI proposal
 * picked, shown before any page is built. Everything here comes from the
 * proposal already on the server; adding data re-plans with it required.
 */
export interface DataStepAiProps {
  /** `running` while a proposal is prepared (the first one or a re-plan). */
  status: 'running' | 'ready' | 'error';
  /** The App's goal (the frame goal, or the prompt while the first plan runs). */
  goal: string;
  /** The name the plan gives the App (its title, applied with the plan), shown in place of the draft's name (V13). */
  appName?: string;
  /** Absent until the first proposal arrives. */
  model?: AppStudioAiDataModel;
  /** The activity steps (app-studio-ai-activity.ts) and the current one. */
  activitySteps: readonly string[];
  activityIndex: number;
  activityError?: string;
  plannerLabel?: string;
  /**
   * Who made the plan (design D4): an AI provider, or the built-in keyword
   * matcher when none is connected. Absent reads as AI, as before.
   */
  voice?: AppStudioPlannerVoice;
  /** Opens the AI provider settings; shown with keyword suggestions. */
  onConnectAi?: () => void;
  /** @deprecated Ignored: there is no per-App data rule (T3). */
  sourcePolicy?: AppStudioBuildDraft['sourcePolicy'];
  busy: boolean;
  /** The picked sources, so the Add data browser marks them Added. */
  pickedSources: AppStudioBuildDraft['sources'];
  onRemovePick: (sourceId: string) => void;
  onAddBack: (sourceId: string, reviewRequired: boolean) => void;
  onGenerateGap: (requirementId: string) => void;
  onAnswer: (questionId: string, answerId: string) => void;
  onRevise: () => void;
  onRetry: () => void;
  /** Close a failed re-plan and keep the picks already shown. */
  onDismissActivityError?: () => void;
  onBuildPages: () => void;
  /** Leave AI's plan and pick the data by hand ("Pick data myself"). Never disabled. */
  onDiscard: () => void;
}

/** The label of the button that leaves AI's plan for the manual data picker (new-user test V8, item 4). */
export const PICK_DATA_MYSELF = 'Pick data myself';

/**
 * Describe with AI could not plan the App (new-user test V8, item 4): the Data
 * step opened the manual picker instead, says why in plain words, and offers
 * AI again. Nothing in the picker is disabled because of it.
 */
export interface DataStepAiFallback {
  /** The server's error, code and all: shown in plain words, the code under Technical details. */
  error: string;
  onRetry: () => void;
  onDismiss: () => void;
}

export const AI_DATA_STEP_INTRO = appStudioPlannerWords('ai').intro;

/**
 * The Data step (design D3): an App picks its data before the canvas opens,
 * like a Tableau data source page. Left: the App's data (its draft sources),
 * or in AI mode the sources AI picked. Right: the Add data browser. Nothing
 * new is stored beyond the draft's sources.
 */
export function DataStep({
  draft,
  known,
  error,
  onBack,
  onDismissError,
  onOpenCanvas,
  onSkip,
  browser,
  ai,
  aiFallback,
  next,
}: {
  draft: AppStudioBuildDraft;
  /**
   * Quick start (round-2 Q2): the step's main button goes on to the quick
   * choices instead of opening the canvas.
   */
  next?: { label: string; disabled: boolean; hint?: string; onClick: () => void };
  /** Catalog records already seen, so each row can show its domain and owner. */
  known: AppBlockRecommendation[];
  error?: string | null;
  onBack: () => void;
  onDismissError?: () => void;
  onOpenCanvas: () => void;
  onSkip: () => void;
  browser: Omit<AddDataBrowserProps, 'draft' | 'sourcePolicy' | 'draftId'>;
  /** AI mode: the data an AI proposal picked. */
  ai?: DataStepAiProps;
  /** Manual mode after Describe with AI failed: why, and Try AI again. */
  aiFallback?: DataStepAiFallback;
}): JSX.Element {
  if (ai) return <AiDataStep draft={draft} error={error} onBack={onBack} onDismissError={onDismissError} browser={browser} ai={ai} />;
  const items = appDataItems(draft.sources, known);
  return <section className="studio-data-step" aria-labelledby="studio-data-step-title">
    <header className="data-step-header">
      <button type="button" className="ghost-icon" onClick={onBack} aria-label="Back to Apps" title="Back to Apps"><ArrowLeft size={16} /></button>
      <div>
        <small>{draft.name}</small>
        <h1 id="studio-data-step-title">Data for this App</h1>
        <p>Pick the data this App will use. You can add more later from the Data panel.</p>
      </div>
    </header>
    {aiFallback ? <StudioErrorBanner error={aiFallback.error} action={{ label: 'Try AI again', onClick: aiFallback.onRetry }} onDismiss={aiFallback.onDismiss} /> : null}
    {error ? <StudioErrorBanner error={error} {...(onDismissError ? { onDismiss: onDismissError } : {})} /> : null}
    <div className="data-step-body">
      <aside className="data-step-list" aria-labelledby="data-step-list-title">
        <div className="data-step-list-head"><h2 id="data-step-list-title">This App's data</h2><small>{items.length} {items.length === 1 ? 'source' : 'sources'}</small></div>
        {items.length ? <ul>
          {items.map((item) => {
            const certified = item.trust ? item.trust === 'certified' : item.status === 'certified';
            const sourceId = item.sourceId ?? item.id;
            return <li key={sourceId}>
              <span className={`add-data-mark ${certified ? 'certified' : 'review'}`}>{certified ? <ShieldCheck size={14} /> : <FileText size={14} />}</span>
              <p><strong title={item.name}>{dataName(item.name)}</strong><small>{[sourceOriginLabel(item), certified ? certifiedByLabel(item.certification) : trustLabel('review'), item.domain && item.domain !== 'Unassigned' ? humanize(item.domain) : ''].filter(Boolean).join(' · ')}</small><DataDriftPill warning={certified ? dataDriftWarning(item) : undefined} /></p>
              <RemoveDataButton name={dataName(item.name)} tileCount={tilesUsingSource(draft, sourceId).length} disabled={browser.disabled} onRemove={() => browser.onRemove(sourceId)} />
            </li>;
          })}
        </ul> : <div className="data-step-empty"><Database size={18} aria-hidden="true" /><p><strong>No data yet</strong><small>Add a table, a saved query or Metrics from the list. Everything you add has fields.</small></p></div>}
      </aside>
      <div className="data-step-browser">
        <AddDataBrowser {...browser} draftId={draft.id} draft={draft} />
      </div>
    </div>
    <footer className="data-step-footer">
      <button type="button" onClick={onSkip}>Skip, start empty</button>
      {next
        ? <>{next.hint ? <small className="data-step-next-hint">{next.hint}</small> : null}<button type="button" className="primary" disabled={next.disabled} onClick={next.onClick}>{next.label} <ArrowRight size={14} /></button></>
        : items.length > 0
          ? <button type="button" className="primary" onClick={onOpenCanvas}>{openCanvasLabel(items.length)} <ArrowRight size={14} /></button>
          // With no data yet, "Skip, start empty" is the way on; a second
          // "Open blank Studio" did the same thing under another name.
          : null}
    </footer>
  </section>;
}

/** Asks AI for a new plan from the same description. */
export const AI_TRY_AGAIN = 'Try again';

/** The planner's note for a reply cut off at its length limit. */
export function planWasCutShort(warning: string): boolean {
  return warning.startsWith('The AI plan was cut short');
}

function AiDataStep({
  draft,
  error,
  onBack,
  onDismissError,
  browser,
  ai,
}: {
  draft: AppStudioBuildDraft;
  error?: string | null;
  onBack: () => void;
  onDismissError?: () => void;
  browser: Omit<AddDataBrowserProps, 'draft' | 'sourcePolicy' | 'draftId'>;
  ai: DataStepAiProps;
}): JSX.Element {
  // Read, not subscribed: the Data step is also rendered by calling it (tests flatten it), where no hook may run.
  const snowflakeApp = isSnowflakeApp();
  const model = ai.model;
  const voice = ai.voice ?? 'ai';
  const words = appStudioPlannerWords(voice);
  const running = ai.status === 'running';
  const locked = ai.busy || running;
  const pickRow = (pick: AppStudioAiPick, picked: boolean) => {
    return <li key={pick.id} className={picked ? 'ai-pick' : 'ai-suggestion'}>
      <span className={`add-data-mark ${pick.certified ? 'certified' : 'review'}`}>{pick.certified ? <ShieldCheck size={14} /> : <FileText size={14} />}</span>
      <p>
        <strong title={pick.label}>{pick.label}</strong>
        <small>{pick.meta}</small>
        <DataDriftPill warning={pick.warning} />
        <small className="data-step-tiles">{pick.tileTitles.length ? appStudioCreatesTilesLabel(pick.tileTitles.length) : words.contextOnly}</small>
        {pick.rationale ? <small className="data-step-why">Why: {pick.rationale}</small> : null}
      </p>
      {picked
        ? <button type="button" className="remove" disabled={locked} onClick={() => ai.onRemovePick(pick.id)} aria-label={`Remove ${pick.label} from ${words.removeFrom}`}><X size={12} /> Remove</button>
        : <button type="button" className="remove" disabled={locked} onClick={() => ai.onAddBack(pick.id, false)} aria-label={`Add back ${pick.label}`}><Plus size={12} /> Add back</button>}
    </li>;
  };
  const activityLabel = ai.activitySteps[ai.activityIndex] ?? ai.activitySteps[0] ?? '';
  // The server's words keep their code; the step shows a plain sentence and the code under Technical details.
  const activityError = studioErrorWords(ai.activityError ?? 'App Studio could not prepare the proposal.');
  return <section className="studio-data-step ai-data-step" aria-labelledby="studio-data-step-title" aria-busy={running}>
    <header className="data-step-header">
      <button type="button" className="ghost-icon" onClick={onBack} aria-label="Back to Apps" title="Back to Apps"><ArrowLeft size={16} /></button>
      <div>
        <small>{ai.appName ?? draft.name}</small>
        <h1 id="studio-data-step-title">{model ? words.pickedHeading(model.picked.length) : words.pendingHeading}</h1>
        <p className="data-step-goal">For: <strong>{ai.goal}</strong></p>
        <p>{words.intro}</p>
        {voice === 'keywords'
          ? (ai.onConnectAi ? <small className="data-step-provenance">No AI provider is connected. <button type="button" className="link" onClick={ai.onConnectAi}>{CONNECT_AI_ACTION}</button> to have AI pick the data.</small> : null)
          : ai.plannerLabel ? <small className="data-step-provenance">{ai.plannerLabel}</small> : null}
      </div>
    </header>
    {error ? <StudioErrorBanner error={error} {...(onDismissError ? { onDismiss: onDismissError } : {})} /> : null}
    {running ? <div className="data-step-activity" role="status" aria-live="polite">
      <span className="loading-mark"><Sparkles size={15} /></span>
      <div>
        <strong>{model ? 'Updating the plan with your data' : 'Preparing the plan'}</strong>
        <ol aria-label={words.activityLabel}>{ai.activitySteps.map((step, index) => <li key={step} className={index === ai.activityIndex ? 'on' : index < ai.activityIndex ? 'done' : ''} aria-current={index === ai.activityIndex ? 'step' : undefined}>{step}</li>)}</ol>
        <small className="studio-ai-activity-label">{activityLabel}</small>
        {/* A plan on Snowflake Cortex can take a minute or more: after 30 s the step says so, and how long ZLens waits (V12). Its style delays it. */}
        <small className="data-step-slow">{AI_PLAN_STILL_WORKING_WORDS}</small>
      </div>
    </div> : null}
    {ai.status === 'error' ? <div className="data-step-activity error" role="alert">
      <div>
        <strong>{words.errorTitle}</strong>
        <small>{activityError.message}</small>
        {activityError.technical ? <details className="studio-error-technical"><summary>Technical details</summary><code>{activityError.technical}</code></details> : null}
        <span className="data-step-activity-actions">
          {model && ai.onDismissActivityError ? <button type="button" onClick={ai.onDismissActivityError}>Keep current picks</button> : null}
          <button type="button" className="primary" onClick={ai.onRetry}>{words.retryLabel}</button>
        </span>
      </div>
    </div> : null}
    <div className="data-step-body">
      <aside className="data-step-list" aria-labelledby="data-step-list-title">
        <div className="data-step-list-head"><h2 id="data-step-list-title">{words.picksTitle}</h2><small>{model ? `${model.picked.length} ${model.picked.length === 1 ? 'source' : 'sources'}` : 'Looking…'}</small></div>
        {!model ? <ul className="data-step-skeleton" aria-hidden="true">{[0, 1, 2].map((index) => <li key={index}><span className="add-data-mark" /><p><strong>&nbsp;</strong><small>&nbsp;</small></p></li>)}</ul> : <>
          {model.picked.length ? <ul aria-label={words.picksTitle}>{model.picked.map((pick) => pickRow(pick, true))}</ul>
            : <div className="data-step-empty"><Database size={18} aria-hidden="true" /><p><strong>No data picked</strong><small>{words.emptyPicksHint}</small></p>
              {/* V11: AI picked nothing (its plan was cut short), and nothing offered to ask again. */}
              {voice === 'ai' ? <button type="button" className="data-step-retry" onClick={ai.onRevise} disabled={locked}>{AI_TRY_AGAIN}</button> : null}
            </div>}
          {model.suggestions.length ? <section className="data-step-group" aria-labelledby="data-step-suggestions">
            <h3 id="data-step-suggestions">{words.removedTitle}</h3>
            <p>Data you removed stays here.</p>
            <ul aria-label={words.removedTitle}>{model.suggestions.map((pick) => pickRow(pick, false))}</ul>
          </section> : null}
          {model.warnings.length ? <section className="data-step-group data-step-notes" aria-labelledby="data-step-notes">
            <h3 id="data-step-notes">{words.notesTitle}</h3>
            <ul aria-label={words.notesLabel}>{model.warnings.map((warning, index) => <li key={`${index}-${warning}`}>{warning}</li>)}</ul>
            {voice === 'ai' && model.picked.length > 0 && model.warnings.some(planWasCutShort) ? <button type="button" className="data-step-retry" onClick={ai.onRevise} disabled={locked}>{AI_TRY_AGAIN}</button> : null}
          </section> : null}
          {model.uncovered.length ? <section className="studio-ai-questions" aria-label="Not covered yet">
            <header><strong>Not covered yet</strong><small>{model.uncovered.length} {model.uncovered.length === 1 ? (voice === 'keywords' ? 'note' : 'gap') : (voice === 'keywords' ? 'notes' : 'gaps')}</small></header>
            {/* Keyword suggestions only note what they did not match (design D4): never publish blockers. */}
            {voice === 'keywords' ? <p className="data-step-not-covered-note">No suggested source matched these parts of your request. They are notes, not publish blockers: add tiles for them yourself, or leave them out.</p> : null}
            {model.uncovered.map((requirement) => <div key={requirement.id}><p>{requirement.question}</p><button type="button" onClick={() => ai.onGenerateGap(requirement.id)} disabled={locked}>{generateGapLabel(snowflakeApp)}</button></div>)}
          </section> : null}
          {model.clarifications.length ? <section className="studio-ai-questions" aria-label="AI needs one more decision">
            <header><strong>AI needs one more decision</strong><small>{model.clarifications.length} required</small></header>
            {model.clarifications.map((item) => <fieldset key={item.id}><legend>{item.question}</legend>{item.choices.map((choice) => <button key={choice.id} type="button" onClick={() => ai.onAnswer(item.id, choice.id)} disabled={locked}><strong>{choice.label}</strong>{choice.description ? <small>{choice.description}</small> : null}</button>)}</fieldset>)}
            <button type="button" onClick={ai.onRevise} disabled={locked}>{running ? 'Updating…' : 'Re-run proposal'}</button>
          </section> : null}
        </>}
      </aside>
      <div className="data-step-browser">
        <AddDataBrowser {...browser} disabled={browser.disabled || locked || !model} draftId={draft.id} draft={{ sources: ai.pickedSources, pages: [] }} />
      </div>
    </div>
    <footer className="data-step-footer">
      {/* Always available, even while AI is still planning or after it failed. */}
      <button type="button" onClick={ai.onDiscard}>{PICK_DATA_MYSELF}</button>
      <button
        type="button"
        className="primary"
        onClick={ai.onBuildPages}
        disabled={locked || !model || model.picked.length === 0 || model.clarifications.length > 0}
      ><Sparkles size={14} /> {appStudioBuildPagesLabel(model?.picked.length ?? 0)} <ArrowRight size={14} /></button>
    </footer>
  </section>;
}
