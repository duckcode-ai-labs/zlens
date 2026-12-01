import { useId, useState, type FormEvent } from 'react';
import { MessageSquare, SendHorizontal } from 'lucide-react';

/**
 * "Ask about this App" (RFC 0010, HH-16): one question box for the whole App
 * in the reader, beside the questions on each chart. It is asked through the
 * governed Ask loop with the App's scope — its domain and the filters on
 * screen (the server reads both from the App's own files; see
 * app-copilot-scope) — and the page run on screen, so a question about what
 * the App shows is answered from that run's results (app-view-answer). The
 * answer carries the trust label of the tiles it read and is never wider than
 * the view it was asked from.
 */
/**
 * "Scoped to <App> · <page>", naming the page only when its title is not the
 * App's own name (a one-page App titles its page after the App).
 */
export function askAboutAppScopeLine(appName: string, pageTitle?: string): string {
  const page = pageTitle?.trim();
  const samePage = !page || page.toLowerCase() === appName.trim().toLowerCase();
  return `Scoped to ${appName}${samePage ? '' : ` · ${page}`}`;
}

export interface AskAboutAppScope {
  appId: string;
  appName: string;
  domain?: string;
  dashboardId?: string;
  pageTitle?: string;
  /** The filters with a value on screen, as the reader sees them. */
  filters: Array<{ label: string; value: string }>;
  /**
   * Whether the page has a current run Ask can read. The question names that
   * run; the server reads its tiles, sources, trust labels and shown rows
   * from its own evidence of it. Without one, Ask sees the App's blocks and
   * filters but not its results, and the control says so before asking.
   */
  resultsReady?: boolean;
}

/** What Ask will see of this App, stated before the question is sent. */
export function askAboutAppCapability(scope: Pick<AskAboutAppScope, 'resultsReady'>): string {
  return scope.resultsReady
    ? 'Answers read this page’s current results, each tile’s source and trust label, and the filters on screen.'
    : 'This page has not finished running: Ask can see its saved queries and filters, not its results yet.';
}

/** Read by screen readers, not drawn. */
const VISUALLY_HIDDEN = { position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)', whiteSpace: 'nowrap' } as const;

/** What the Ask box says when no AI provider is connected: no question box, no "AI-generated" label (round 3). */
export const ASK_NEEDS_AI_PROVIDER = 'Ask needs an AI provider. The owner can connect one in Settings.';

export function AskAboutApp({ scope, onAsk, aiConnected, inRow = false }: {
  scope: AskAboutAppScope;
  onAsk: (question: string) => void;
  /** `false` when no AI provider is connected: the box says so instead of taking a question. */
  aiConnected?: boolean;
  /** On the filter row beside "Filter by…": it takes the rest of the row and no margin of its own. */
  inRow?: boolean;
}): JSX.Element {
  const [question, setQuestion] = useState('');
  const capabilityId = useId();
  if (aiConnected === false) {
    return (
      <div
        className="dql-app-ask-about dql-app-ask-unavailable"
        role="note"
        aria-label={`Ask about ${scope.appName}`}
        style={{ display: 'flex', alignItems: 'center', gap: 8, margin: inRow ? 0 : '0 0 8px', ...(inRow ? { flex: '1 1 360px', minWidth: 0 } : {}), padding: '6px 12px', border: '1px solid var(--border-subtle)', borderRadius: 10, background: 'var(--bg-2)', fontSize: 12.5, color: 'var(--text-secondary)' }}
      >
        <MessageSquare size={14} aria-hidden="true" style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
        <span>{ASK_NEEDS_AI_PROVIDER}</span>
      </div>
    );
  }
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const text = question.trim();
    if (!text) return;
    onAsk(text);
    setQuestion('');
  };
  const chips = [scope.domain ? `Domain: ${scope.domain}` : null, ...scope.filters.map((filter) => `${filter.label}: ${filter.value}`)].filter((chip): chip is string => !!chip);
  const scopeLine = askAboutAppScopeLine(scope.appName, scope.pageTitle);
  const capability = askAboutAppCapability(scope);
  // One line (Power BI run 3): the question, its scope in small type, and Ask. What Ask reads is
  // folded into the scope's tooltip and the box's description, so the tiles start higher.
  return (
    <form
      className="dql-app-ask-about"
      aria-label={`Ask about ${scope.appName}`}
      onSubmit={submit}
      style={{ position: 'relative', display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '2px 8px', margin: inRow ? 0 : '0 0 8px', ...(inRow ? { flex: '1 1 420px', minWidth: 0 } : {}), padding: '3px 3px 3px 12px', border: '1px solid var(--border-subtle)', borderRadius: 10, background: 'var(--bg-2)' }}
    >
      <MessageSquare size={14} aria-hidden="true" style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
      <input
        value={question}
        onChange={(event) => setQuestion(event.target.value)}
        placeholder={`Ask about ${scope.appName}…`}
        aria-label={`Ask a question about ${scope.appName}`}
        aria-describedby={capabilityId}
        maxLength={600}
        style={{ flex: '1 1 160px', minWidth: 0, height: 28, border: 'none', outline: 'none', background: 'transparent', color: 'var(--text-primary)', fontSize: 13.5 }}
      />
      <span className="dql-app-ask-scope" role="group" aria-label="What the question is scoped to" title={`${scopeLine}. ${capability}`} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flex: '0 1 auto', minWidth: 0, maxWidth: '46%', overflow: 'hidden', whiteSpace: 'nowrap', fontSize: 11, color: 'var(--text-tertiary)' }}>
        <span className="dql-app-ask-scope-line" style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>{scopeLine}</span>
        {chips.map((chip) => (
          <span key={chip} className="dql-app-ask-chip" style={{ flex: 'none', padding: '0 6px', lineHeight: '16px', borderRadius: 999, border: '1px solid var(--border-subtle)', background: 'var(--bg-1)' }}>{chip}</span>
        ))}
      </span>
      <span id={capabilityId} className="dql-app-ask-capability" style={VISUALLY_HIDDEN}>{capability}</span>
      <button type="submit" className="dql-apps-btn dql-apps-btn-primary" disabled={!question.trim()} title="Ask with this App's scope">
        <SendHorizontal size={13} /> Ask
      </button>
    </form>
  );
}
