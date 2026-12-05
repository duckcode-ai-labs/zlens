import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { Sparkles, X } from 'lucide-react';
import { api, type AgentRunSelectedObject } from '../../api/client';
import { themes, type ThemeMode } from '../../themes/notebook-theme';
import { AiSidePanel } from '../agent/AiSidePanel';
import type { AppPageAddTarget } from '../agent/UnifiedAgentRunPanel';
import { usePersistedAgentThreadId } from '../agent/usePersistedAgentThreadId';
import {
  APP_AI_NEEDS_PROVIDER,
  appAiFocusLine,
  appAiStarters,
  appAiWorkspaceContext,
  appTileAnswerFollowUps,
  appTileQuestionContext,
  appTileQuestionFor,
  type AppAiFocus,
  type AppAiStarter,
  type AppTileQuestionKind,
  type AppTileQuestionRunner,
} from './app-ai-focus';

const UnifiedAgentRunPanel = lazy(() => import('../agent/UnifiedAgentRunPanel')
  .then((module) => ({ default: module.UnifiedAgentRunPanel })));

/**
 * The App's "Ask AI" panel: one right-side panel on an App page, for readers
 * and authors in View, in both versions (owner, 4 Dec 2026). It replaces the
 * robot "App AI" panel, the shell rail on App pages and the "About this chart"
 * card under the page.
 *
 * A question is held to what the panel's focus line says: "This tile" sends the
 * tile's id, and the server answers a question about it from that tile's own
 * results in the page run on screen (`app-tile-scope.ts`); "This page" asks
 * about the page. Both carry the App, the page and the filters on screen.
 *
 * A tile's own questions (wave 4, layer B) need no AI: "Why did it change?",
 * and with the new answers on "Is this unusual?" and "What's next?". The panel
 * first runs the tile's probe as this reader (`runTileQuestion`), then asks with
 * that run's id; the server answers from what the probe found
 * (`app-tile-question.ts`). A question typed while a tile is in focus is read
 * with Ask's own words and, when it is one of these, goes the same way.
 */

export function AppAiPanel({
  themeMode,
  appId,
  appName,
  appDomain,
  appDescription,
  dashboardId,
  dashboardTitle,
  dashboardDescription,
  variables,
  pageRunId,
  editing = false,
  focus,
  onFocusPage,
  seed,
  aiConnected,
  analysisAnswers = false,
  runTileQuestion,
  author,
  expanded,
  onToggleExpanded,
  onClose,
  onOpenApp,
  onHowComputed,
}: {
  themeMode: ThemeMode;
  appId: string;
  appName: string;
  appDomain?: string;
  appDescription?: string;
  dashboardId: string;
  dashboardTitle: string;
  dashboardDescription?: string;
  variables: Record<string, unknown>;
  /** The whole run of this page on screen, when there is one. */
  pageRunId?: string;
  /** The page is open in Build: a question about the whole page reads every tile, not only the reader's. */
  editing?: boolean;
  focus: AppAiFocus;
  /** The focus line's ✕: ask about the whole page. */
  onFocusPage: () => void;
  /** A question to ask now (the page's "Ask about this App" box, or a tile's "Why did it change?"). */
  seed?: { text: string; nonce: number; tileQuestion?: AppTileQuestionKind } | null;
  /** `false` when no AI provider is connected. */
  aiConnected?: boolean;
  /** The shared gate for the new answers (`useAnalysisAnswers()`): "Is this unusual?" and "What's next?". */
  analysisAnswers?: boolean;
  /** Runs a tile question's probe as this reader; the probe run's id, or null when the tile cannot run it. */
  runTileQuestion?: AppTileQuestionRunner;
  /** An author of this App: answers can be added to the page's App Studio draft. */
  author: boolean;
  expanded: boolean;
  onToggleExpanded: () => void;
  onClose: () => void;
  onOpenApp: (appId: string, dashboardId?: string, draftId?: string) => void;
  /** Open a tile's own "How this was computed". */
  onHowComputed: (tileId: string) => void;
}) {
  const t = themes[themeMode];
  const canType = aiConnected !== false;
  const agentThread = usePersistedAgentThreadId(`app:${appId}:${dashboardId}`);
  const [running, setRunning] = useState(false);
  const [autoRun, setAutoRun] = useState<{ text: string; mode: 'ask'; nonce: number; tag?: string } | undefined>(undefined);
  // "New AI chat" starts an empty thread on screen too, as in the notebook and Block Studio panels; the question
  // last asked from a starter is not asked again in it.
  const [chatEpoch, setChatEpoch] = useState(0);
  const newChat = useCallback(() => {
    agentThread.resetThreadId();
    setAutoRun(undefined);
    setChatEpoch((value) => value + 1);
  }, [agentThread.resetThreadId]);
  useEffect(() => {
    // A tile question needs no AI; any other question does.
    if (seed?.text && (canType || seed.tileQuestion)) setAutoRun({ text: seed.text, mode: 'ask', nonce: seed.nonce, ...(seed.tileQuestion ? { tag: seed.tileQuestion } : {}) });
  }, [canType, seed]);
  const starters = appAiStarters(focus, canType, analysisAnswers);
  const line = appAiFocusLine(focus, dashboardTitle);
  const workspaceContext = useMemo(() => appAiWorkspaceContext({
    appId, appName, appDomain, appDescription, dashboardId, dashboardTitle, dashboardDescription, variables, pageRunId, focus,
    view: editing ? 'editing' : 'reader',
  }), [appDescription, appDomain, appId, appName, dashboardDescription, dashboardId, dashboardTitle, editing, focus, pageRunId, variables]);
  const selectedObject: AgentRunSelectedObject = focus.kind === 'tile' && focus.blockId
    ? { kind: 'block', id: focus.blockId, title: focus.title }
    : { kind: 'dashboard', id: dashboardId, title: dashboardTitle };
  const pageTarget: AppPageAddTarget | null = author
    ? { label: 'Add to this page', appName, ...(focus.kind === 'tile' ? { afterTileId: focus.tileId } : {}) }
    : null;
  const ask = (starter: AppAiStarter) => {
    if (starter.action === 'how_computed') {
      if (focus.kind === 'tile') onHowComputed(focus.tileId);
      return;
    }
    if (starter.question && (canType || starter.tileQuestion)) {
      setAutoRun({ text: starter.question, mode: 'ask', nonce: Date.now(), ...(starter.tileQuestion ? { tag: starter.tileQuestion } : {}) });
    }
  };
  // Before a question is sent: when it is one of the tile's own questions, run the tile's probe as this reader and
  // send that run's id with it. Any other question is sent as it is.
  const prepareQuestion = useCallback(async ({ text, tag }: { text: string; tag?: string }) => {
    const asked = await appTileQuestionFor({
      focus,
      text,
      analysisAnswers,
      ...(tag ? { tag } : {}),
      classify: (question) => api.appTileQuestionKind(appId, question),
    });
    if (!asked || focus.kind !== 'tile') return undefined;
    const probeRunId = focus.questions?.includes(asked.kind) && runTileQuestion
      ? await runTileQuestion(focus.tileId, asked.kind, asked.horizon, asked.comparison)
      : null;
    return appTileQuestionContext(asked.kind, probeRunId ?? undefined, asked.comparison);
  }, [analysisAnswers, appId, focus, runTileQuestion]);
  // On a "Why did it change?" answer about the tile in focus: the dialog's other comparison, as one follow-up.
  const answerFollowUps = useCallback((run: { artifacts?: Array<{ payload?: unknown }> }) => appTileAnswerFollowUps(run, focus), [focus]);
  const noProvider = (
    <div className="dql-app-ai-no-provider" role="note">
      <Sparkles size={13} aria-hidden="true" /> {APP_AI_NEEDS_PROVIDER}
    </div>
  );
  return (
    <AiSidePanel
      t={t}
      title="Ask AI"
      subtitle={appName}
      expanded={expanded}
      onToggleExpanded={onToggleExpanded}
      resizable
      minResizeWidth={390}
      maxResizeWidth={1200}
      fitViewportHeight
      heightResizable
      minResizeHeight={520}
      onClose={onClose}
      {...(canType ? { onNewChat: newChat } : {})}
      running={running}
      ariaLabel="Ask AI"
      className="dql-app-explain-panel dql-app-assistant-panel"
    >
      <div className="dql-app-ai-focus" data-testid="app-ai-focus">
        <div className="dql-app-ai-focus-line">
          <span>{line.lead}: <b title={line.name}>{line.name}</b></span>
          {focus.kind === 'tile' ? (
            <button type="button" className="dql-app-ai-focus-clear" onClick={onFocusPage} aria-label="Ask about the whole page instead" title="Ask about the whole page instead">
              <X size={12} aria-hidden="true" />
            </button>
          ) : null}
        </div>
        {starters.length ? (
          <div className="dql-app-ai-starters" role="group" aria-label="Starter questions">
            {starters.map((starter) => (
              <button key={starter.id} type="button" className="dql-app-ai-starter" disabled={running && Boolean(starter.question)} onClick={() => ask(starter)}>
                {starter.label}
              </button>
            ))}
          </div>
        ) : null}
      </div>
      {canType || starters.some((starter) => starter.tileQuestion) ? (
        <Suspense fallback={<div style={{ padding: 16, fontSize: 12, color: t.textSecondary }}>Loading Ask AI…</div>}>
          <UnifiedAgentRunPanel
            key={`${appId}:${dashboardId}:${chatEpoch}`}
            themeMode={themeMode}
            title="Ask AI"
            scopeHint={focus.kind === 'tile' ? 'Answers are scoped to this tile, this page and the filters on screen.' : 'Answers are scoped to this page and the filters on screen.'}
            audience="stakeholder"
            selectedObject={selectedObject}
            workspaceContext={workspaceContext}
            initialMode="auto"
            autoRun={autoRun}
            threadId={agentThread.threadId}
            onThreadIdChange={agentThread.onThreadIdChange}
            onRunningChange={setRunning}
            onOpenApp={onOpenApp}
            appPageTarget={pageTarget}
            // Research needs an AI provider: with none connected, no answer offers it.
            offerResearchDeeper={canType}
            answerFirstCards
            examplePrompts={[]}
            composerPlaceholder={focus.kind === 'tile' ? `Ask about ${focus.title}…` : `Ask about ${dashboardTitle}…`}
            prepareQuestion={prepareQuestion}
            answerFollowUps={answerFollowUps}
            {...(canType ? {} : { composerReplacement: noProvider, emptyHint: '' })}
          />
        </Suspense>
      ) : noProvider}
    </AiSidePanel>
  );
}
