import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, ShieldCheck, Sparkles } from 'lucide-react';
import { api, type AgentRun } from '../../api/client';
import { themes, type Theme, type ThemeMode } from '../../themes/notebook-theme';
import { AiSidePanel } from '../agent/AiSidePanel';
import { runAnalysisOf } from '../agent/analysis-line-view';
import { answerTrustHeading } from '../agent/answer-trust';
import {
  APP_TILE_QUESTION_WORDS,
  appAiFocusLine,
  appTileAnswerFollowUps,
  appTileWhyTag,
  type AppAiTileFocus,
  type AppTileQuestionRunner,
} from './app-ai-focus';

/**
 * "Why did it change?" for a read-only link (wave 4, layer B). A link has no Ask, so it gets no "Ask AI" panel; this
 * small panel gives back what the "Why did it move?" dialog gave it, now as the panel's answer: the same words,
 * label, second line, checks and table, and the dialog's other comparison as one follow-up. It has no typed box, no
 * "Add to this page", no "Research deeper" and no other tile question: nothing a link could not do before. The server
 * holds a link to the same (`tileQuestion` on a link's page run is why only; `/tile-answer` answers nothing else).
 */

/** What one asked question shows in the link's panel. */
interface LinkAnswer {
  id: string;
  question: string;
  state: { status: 'loading' } | { status: 'ready'; run: AgentRun } | { status: 'error'; message: string };
}

/** The words the link's panel shows under its answers, as the dialog did. */
export const APP_LINK_WHY_FOOTER = 'Every number here comes from comparisons on this tile’s data, with the page’s filters. No AI was used.';

export function AppLinkWhyPanel({
  themeMode,
  appId,
  dashboardId,
  dashboardTitle,
  focus,
  request,
  pageRunId,
  runTileQuestion,
  onClose,
}: {
  themeMode: ThemeMode;
  appId: string;
  dashboardId: string;
  dashboardTitle: string;
  focus: AppAiTileFocus;
  /** Changes each time the tile's "⋯ → Why did it change?" is chosen: the question is asked again. */
  request: number;
  /** The whole run of this page on screen, when there is one. */
  pageRunId?: string;
  runTileQuestion: AppTileQuestionRunner;
  onClose: () => void;
}) {
  const t = themes[themeMode];
  const [answers, setAnswers] = useState<LinkAnswer[]>([]);
  const running = answers.some((answer) => answer.state.status === 'loading');
  const sequence = useRef(0);

  const ask = useCallback(async (question: string, comparison?: 'previous_year') => {
    const id = `link-why-${++sequence.current}`;
    setAnswers((current) => [...current, { id, question, state: { status: 'loading' } }]);
    const settle = (state: LinkAnswer['state']) => setAnswers((current) => current.map((answer) => (answer.id === id ? { ...answer, state } : answer)));
    try {
      const probeRunId = await runTileQuestion(focus.tileId, 'why', undefined, comparison);
      const run = await api.appTileAnswer(appId, dashboardId, {
        tileId: focus.tileId,
        ...(pageRunId ? { pageRunId } : {}),
        ...(probeRunId ? { probeRunId } : {}),
        ...(comparison ? { comparison } : {}),
      });
      settle({ status: 'ready', run });
    } catch (error) {
      settle({ status: 'error', message: error instanceof Error ? error.message : String(error) });
    }
  }, [appId, dashboardId, focus.tileId, pageRunId, runTileQuestion]);

  // A new tile, or the same tile's "Why did it change?" chosen again: a fresh answer.
  const asked = useRef<number | null>(null);
  useEffect(() => {
    if (asked.current === request) return;
    asked.current = request;
    setAnswers([]);
    void ask(APP_TILE_QUESTION_WORDS.why);
  }, [ask, request]);

  const line = appAiFocusLine(focus, dashboardTitle);
  return (
    <AiSidePanel
      t={t}
      title={APP_TILE_QUESTION_WORDS.why}
      subtitle={focus.title}
      resizable
      minResizeWidth={390}
      maxResizeWidth={1200}
      fitViewportHeight
      onClose={onClose}
      running={running}
      ariaLabel={APP_TILE_QUESTION_WORDS.why}
      className="dql-app-explain-panel dql-app-link-why-panel"
    >
      <div className="dql-app-ai-focus" data-testid="app-link-why-focus">
        <div className="dql-app-ai-focus-line">
          <span>{line.lead}: <b title={line.name}>{line.name}</b></span>
        </div>
        <div className="dql-app-ai-starters" role="group" aria-label="Starter questions">
          <button type="button" className="dql-app-ai-starter" disabled={running} onClick={() => void ask(APP_TILE_QUESTION_WORDS.why)}>
            {APP_TILE_QUESTION_WORDS.why}
          </button>
        </div>
      </div>
      <div data-testid="app-link-why-thread" style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '12px 16px 16px', display: 'flex', flexDirection: 'column', gap: 14 }}>
        {answers.map((answer) => (
          <div key={answer.id} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ alignSelf: 'flex-end', maxWidth: '85%', padding: '7px 12px', borderRadius: 14, background: 'var(--bg-2)', color: t.textPrimary, fontSize: 13.5 }}>{answer.question}</div>
            {answer.state.status === 'loading' ? (
              <div role="status" aria-busy="true" style={{ fontSize: 12.5, color: t.textMuted }}>Running comparisons…</div>
            ) : answer.state.status === 'error' ? (
              <p role="alert" style={{ margin: 0, fontSize: 13, color: t.error }}>{answer.state.message}</p>
            ) : (
              <LinkWhyAnswer
                run={answer.state.run}
                t={t}
                followUps={appTileAnswerFollowUps(answer.state.run, focus)}
                disabled={running}
                onFollowUp={(followUp) => void ask(followUp.question, followUp.tag === appTileWhyTag('previous_year') ? 'previous_year' : undefined)}
              />
            )}
          </div>
        ))}
        <small style={{ color: t.textMuted, fontSize: 11.5, lineHeight: 1.45 }}>{APP_LINK_WHY_FOOTER}</small>
      </div>
    </AiSidePanel>
  );
}

const figure = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });

function cellText(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'number') return Number.isFinite(value) ? figure.format(value) : String(value);
  return String(value);
}

/** One answer, as the App panel's answer card shows it: its label, second line, checks, words and table. */
export function LinkWhyAnswer({
  run,
  t,
  followUps,
  disabled,
  onFollowUp,
}: {
  run: AgentRun;
  t: Theme;
  followUps: ReturnType<typeof appTileAnswerFollowUps>;
  disabled?: boolean;
  onFollowUp: (followUp: ReturnType<typeof appTileAnswerFollowUps>[number]) => void;
}) {
  const text = (run.answer ?? run.summary ?? '').trim();
  // A plain reason (the tile cannot answer this): words only, no label, as the App panel shows it.
  if (run.route === 'conversation') {
    return <div style={{ fontSize: 14, lineHeight: 1.6, color: t.textPrimary, whiteSpace: 'pre-wrap' }}>{text}</div>;
  }
  const certified = run.trustState === 'certified';
  const analysis = runAnalysisOf(run);
  const passed = (run.evaluations ?? []).filter((evaluation) => evaluation.severity === 'info').length;
  const payload = run.artifacts?.find((artifact) => artifact.kind === 'answer')?.payload as { result?: { columns?: string[]; rows?: Array<Record<string, unknown>> } } | undefined;
  const columns = payload?.result?.columns ?? [];
  const rows = payload?.result?.rows ?? [];
  return (
    <div data-testid="app-link-why-answer" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
        {certified ? <ShieldCheck size={14} color={t.success} /> : <Sparkles size={14} color={t.accent} />}
        <span style={{ fontSize: 12, fontWeight: 650, color: t.textSecondary }}>{answerTrustHeading(run)}</span>
        {analysis?.line ? (
          <span data-testid="ask-analysis-line" style={{ fontSize: 11, fontWeight: 650, color: t.accent, border: `1px solid ${t.accent}40`, background: `${t.accent}12`, borderRadius: 999, padding: '1px 8px' }}>{analysis.line.words}</span>
        ) : null}
        {passed > 0 ? (
          <span style={{ fontSize: 11, color: t.textMuted, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <Check size={11} color={t.success} /> {passed} check{passed === 1 ? '' : 's'} passed
          </span>
        ) : null}
      </div>
      {text ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, fontSize: 14, lineHeight: 1.6, color: t.textPrimary }}>
          {text.split(/\n{2,}/).map((paragraph, index) => <p key={index} style={{ margin: 0 }}>{paragraph}</p>)}
        </div>
      ) : null}
      {/* A link has no checks tab: the reason a breakdown is not exact is said here, in the research report's words. */}
      {analysis?.withheld ? <p style={{ margin: 0, fontSize: 12, color: t.textSecondary }}>Not an exact breakdown. {analysis.withheld}</p> : null}
      {columns.length && rows.length ? (
        <div style={{ overflowX: 'auto', border: '1px solid var(--border-subtle)', borderRadius: 8 }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5, fontVariantNumeric: 'tabular-nums' }}>
            <thead>
              <tr>{columns.map((column) => <th key={column} scope="col" style={{ textAlign: 'left', padding: '6px 10px', borderBottom: '1px solid var(--border-subtle)', color: t.textSecondary, fontWeight: 600, whiteSpace: 'nowrap' }}>{column}</th>)}</tr>
            </thead>
            <tbody>
              {rows.map((row, index) => (
                <tr key={index}>{columns.map((column) => <td key={column} style={{ padding: '6px 10px', borderBottom: index === rows.length - 1 ? undefined : '1px solid var(--border-subtle)', whiteSpace: 'nowrap' }}>{cellText(row[column])}</td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {followUps.length ? (
        <div role="group" aria-label="Follow-up questions" style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {followUps.map((followUp) => (
            <button key={followUp.id} type="button" className="dql-app-ai-starter" disabled={disabled} onClick={() => onFollowUp(followUp)}>{followUp.label}</button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
