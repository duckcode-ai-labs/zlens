import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { Sparkles, X } from 'lucide-react';
import type { AgentRunSelectedObject } from '../../api/client';
import { themes, type ThemeMode } from '../../themes/notebook-theme';
import { AiSidePanel } from '../agent/AiSidePanel';
import type { AppPageAddTarget } from '../agent/UnifiedAgentRunPanel';
import { usePersistedAgentThreadId } from '../agent/usePersistedAgentThreadId';
import { APP_AI_NEEDS_PROVIDER, appAiFocusLine, appAiStarters, appAiWorkspaceContext, type AppAiFocus, type AppAiStarter } from './app-ai-focus';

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
  focus,
  onFocusPage,
  seed,
  aiConnected,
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
  focus: AppAiFocus;
  /** The focus line's ✕: ask about the whole page. */
  onFocusPage: () => void;
  /** A question to ask now (the page's "Ask about this App" box). */
  seed?: { text: string; nonce: number } | null;
  /** `false` when no AI provider is connected. */
  aiConnected?: boolean;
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
  const [autoRun, setAutoRun] = useState<{ text: string; mode: 'ask'; nonce: number } | undefined>(undefined);
  useEffect(() => {
    if (seed?.text && canType) setAutoRun({ text: seed.text, mode: 'ask', nonce: seed.nonce });
  }, [canType, seed]);
  const starters = appAiStarters(focus, canType);
  const line = appAiFocusLine(focus, dashboardTitle);
  const workspaceContext = useMemo(() => appAiWorkspaceContext({
    appId, appName, appDomain, appDescription, dashboardId, dashboardTitle, dashboardDescription, variables, pageRunId, focus,
  }), [appDescription, appDomain, appId, appName, dashboardDescription, dashboardId, dashboardTitle, focus, pageRunId, variables]);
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
    if (starter.question && canType) setAutoRun({ text: starter.question, mode: 'ask', nonce: Date.now() });
  };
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
      {...(canType ? { onNewChat: agentThread.resetThreadId } : {})}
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
      {canType ? (
        <Suspense fallback={<div style={{ padding: 16, fontSize: 12, color: t.textSecondary }}>Loading Ask AI…</div>}>
          <UnifiedAgentRunPanel
            key={`${appId}:${dashboardId}`}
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
            offerResearchDeeper
            answerFirstCards
            examplePrompts={[]}
            composerPlaceholder={focus.kind === 'tile' ? `Ask about ${focus.title}…` : `Ask about ${dashboardTitle}…`}
          />
        </Suspense>
      ) : (
        <div className="dql-app-ai-no-provider" role="note">
          <Sparkles size={13} aria-hidden="true" /> {APP_AI_NEEDS_PROVIDER}
        </div>
      )}
    </AiSidePanel>
  );
}
