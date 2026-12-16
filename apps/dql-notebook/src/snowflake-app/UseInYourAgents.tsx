import { useCallback, useEffect, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import type { Theme } from '../themes/notebook-theme';
import {
  AGENT_TOOLS_CALLER_GRANTS_NOTE,
  AGENT_TOOLS_DAILY_CHECK_NOTE,
  AGENT_TOOLS_ENTRY_LINE,
  AGENT_TOOLS_INTRO,
  agentToolsHeldLine,
  agentToolsListLine,
  agentToolsServerLine,
  agentToolsUnreadableLine,
  agentToolsWarehouseLine,
  fetchAgentToolsPage,
  type AgentToolsPageData,
} from './agent-tools';
import { useSnowflakeApp } from './snowflake-app-mode';

/**
 * "Use in your agents": the ZLens app for Snowflake only. Reached from Saved queries' Certified tab. Three things to
 * copy (the grants for their admin, the agent's spec, the instruction lines), with the app's real name filled in, and
 * where things stand: the list, the answers not offered and why, the MCP server and the tools' warehouse. ZLens applies
 * none of it. Outside the app it renders nothing, and its server path answers 404.
 */

const button = (t: Theme, primary = false): React.CSSProperties => ({
  display: 'inline-flex',
  alignItems: 'center',
  gap: 6,
  height: 28,
  padding: '0 11px',
  borderRadius: 7,
  border: `1px solid ${primary ? t.accent : t.headerBorder}`,
  background: primary ? t.accent : t.cellBg,
  color: primary ? '#fff' : t.textSecondary,
  fontSize: 12,
  fontWeight: 600,
  cursor: 'pointer',
  fontFamily: t.font,
  whiteSpace: 'nowrap',
});

function Snippet({ label, text, note, t }: { label: string; text: string; note?: string; t: Theme }) {
  return (
    <div data-testid="agent-tools-snippet" style={{ marginTop: 10 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
        <span style={{ fontSize: 12, fontWeight: 600, color: t.textSecondary }}>{label}</span>
        <button type="button" style={button(t)} onClick={() => void navigator.clipboard?.writeText(text)}>Copy</button>
      </div>
      {note ? <div style={{ fontSize: 12, color: t.textMuted, lineHeight: 1.5, marginBottom: 4 }}>{note}</div> : null}
      <pre style={{ margin: 0, maxHeight: 320, overflow: 'auto', padding: 10, borderRadius: 8, border: `1px solid ${t.headerBorder}`, background: t.cellBg, fontSize: 11, fontFamily: t.fontMono, color: t.textPrimary, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{text}</pre>
    </div>
  );
}

function Section({ title, children, t }: { title: string; children: React.ReactNode; t: Theme }) {
  return (
    <section style={{ border: `1px solid ${t.headerBorder}`, borderRadius: 8, background: t.cellBg, padding: '12px 16px' }}>
      <h2 style={{ margin: 0, fontSize: 11, fontWeight: 700, letterSpacing: '0.05em', textTransform: 'uppercase', color: t.textMuted, fontFamily: t.font }}>{title}</h2>
      {children}
    </section>
  );
}

/** An admin chose another warehouse, or the app could not let app_user use its own: the warehouse is then not optional. */
const warehouseNeedsAction = (warehouse: AgentToolsPageData['warehouse']) =>
  warehouse.chosen || Boolean(warehouse.ownWarehouseGrant && warehouse.ownWarehouseGrant !== 'granted');

/** The page itself, from what the server returned. */
export function UseInYourAgentsView({ data, onGiveQuestion, t }: {
  data: AgentToolsPageData;
  /** Opens a saved query at its Example question field: absent when saved queries are read-only. */
  onGiveQuestion?: (path: string) => void;
  t: Theme;
}) {
  const { snippets } = data;
  const line: React.CSSProperties = { fontSize: 12.5, color: t.textPrimary, lineHeight: 1.55, margin: '6px 0 0' };
  const unreadable = agentToolsUnreadableLine(data.unreadableTables);
  const refused = data.server.status === 'refused';
  return (
    <div data-testid="use-in-your-agents" style={{ display: 'grid', gap: 12 }}>
      <div style={{ fontSize: 12.5, color: t.textSecondary, lineHeight: 1.55, maxWidth: 760 }}>{AGENT_TOOLS_INTRO}</div>

      <Section title="Where things stand" t={t}>
        <p data-testid="agent-tools-list" style={line}>{agentToolsListLine(data.list)}</p>
        <p data-testid="agent-tools-server" style={{ ...line, color: refused || data.server.status === 'unread' ? t.warning : t.textPrimary }}>{agentToolsServerLine(data.server)}</p>
        <p data-testid="agent-tools-warehouse" style={line}>{agentToolsWarehouseLine(data.warehouse)}</p>
        {data.held ? <p data-testid="agent-tools-held" style={{ ...line, color: data.held.count ? t.warning : t.textPrimary }}>{agentToolsHeldLine(data.held)}</p> : null}
        {data.notOffered.length ? (
          <div data-testid="agent-tools-not-offered" style={{ marginTop: 8 }}>
            <div style={{ fontSize: 12.5, color: t.textPrimary }}>Not offered to agents ({data.notOffered.length}):</div>
            <ul style={{ margin: '4px 0 0', paddingLeft: 18, fontSize: 12, color: t.textSecondary, lineHeight: 1.55 }}>
              {data.notOffered.map((entry) => (
                <li key={entry.name}>
                  <span style={{ fontFamily: t.fontMono, color: t.textPrimary }}>{entry.name}</span>: {entry.reason}
                  {/* Straight to the field the reason asks for (run 25, I4: no screen had one). */}
                  {entry.needsQuestion && entry.path && onGiveQuestion ? (
                    <>
                      {' '}
                      <button type="button" data-testid="agent-tools-give-question" onClick={() => onGiveQuestion(entry.path!)} style={{ ...button(t), padding: '2px 8px', fontSize: 11.5 }}>Give it an example question</button>
                    </>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </Section>

      <Section title="1. The grants, once, by your Snowflake admin" t={t}>
        <Snippet label="Grants" text={snippets.grants} t={t} />
        {snippets.schemaGrants ? <Snippet label="Or, per schema" text={snippets.schemaGrants} t={t} /> : null}
        {unreadable ? <p role="status" style={{ ...line, color: t.warning }}>{unreadable}</p> : null}
        <Snippet label="Check the caller grants" note={AGENT_TOOLS_CALLER_GRANTS_NOTE} text={snippets.check} t={t} />
      </Section>

      <Section title="2. The agent's spec" t={t}>
        <Snippet
          label="The app's MCP server"
          {...(refused ? { note: 'Snowflake did not make this server, so this entry will not work until it does. Use the procedures below.' } : {})}
          text={snippets.mcpSpec}
          t={t}
        />
        <Snippet label="Or the two procedures by name" text={snippets.procedureSpec} t={t} />
      </Section>

      <Section title="3. The agent's instructions" t={t}>
        <Snippet label="Instruction lines" note="Add them to the agent's instructions (orchestration, in its spec)." text={snippets.instructions} t={t} />
      </Section>

      {/* D21: the app's own warehouse needs nothing, so choosing another is an option after the steps, not a step. */}
      <Section title={warehouseNeedsAction(data.warehouse) ? "The tools' warehouse" : 'Optional: another warehouse for the tools'} t={t}>
        <Snippet label="The tools' warehouse" text={snippets.warehouseOption} t={t} />
      </Section>

      {/* Item 3, D1: the app owns no task. An admin may make one of their own that calls the keep-right check. */}
      {snippets.dailyCheck ? (
        <Section title="Optional: a daily check on days nobody opens ZLens" t={t}>
          <Snippet label="The daily task" note={AGENT_TOOLS_DAILY_CHECK_NOTE} text={snippets.dailyCheck} t={t} />
        </Section>
      ) : null}

      <div data-testid="agent-tools-exact-wording" style={{ fontSize: 12, color: t.textMuted, lineHeight: 1.55, maxWidth: 760 }}>{data.exactWordingNote}</div>
    </div>
  );
}

/** The page, as Saved queries opens it: the app only. */
export function UseInYourAgents({ onBack, onGiveQuestion, t }: { onBack: () => void; onGiveQuestion?: (path: string) => void; t: Theme }) {
  const snowflakeApp = useSnowflakeApp();
  const [data, setData] = useState<AgentToolsPageData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const load = useCallback(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    void fetchAgentToolsPage()
      .then((found) => { if (!cancelled) setData(found); })
      .catch((failure: unknown) => { if (!cancelled) setError(`ZLens could not read where the agent tools stand: ${failure instanceof Error ? failure.message : String(failure)}`); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, []);
  useEffect(() => (snowflakeApp ? load() : undefined), [snowflakeApp, load]);
  if (!snowflakeApp) return null;
  return (
    <div data-testid="use-in-your-agents-page" style={{ height: '100%', overflow: 'auto', padding: 22, display: 'grid', gap: 12, alignContent: 'start', background: t.appBg, fontFamily: t.font }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <button type="button" onClick={onBack} style={button(t)}><ArrowLeft size={13} aria-hidden="true" /> Saved queries</button>
          <h1 style={{ margin: 0, fontSize: 20, fontWeight: 800, color: t.textPrimary }}>Use in your agents</h1>
        </div>
        <button type="button" onClick={() => { load(); }} disabled={loading} style={{ ...button(t), opacity: loading ? 0.7 : 1 }}>{loading ? 'Reading...' : 'Read again'}</button>
      </div>
      {error ? <div role="alert" style={{ fontSize: 12, color: t.error }}>{error}</div> : null}
      {data ? <UseInYourAgentsView data={data} {...(onGiveQuestion ? { onGiveQuestion } : {})} t={t} /> : !error ? <div style={{ fontSize: 12, color: t.textMuted }}>Reading where the agent tools stand...</div> : null}
    </div>
  );
}

/** The way in, on Saved queries' Certified tab: the app only. */
export function UseInYourAgentsEntry({ onOpen, t }: { onOpen: () => void; t: Theme }) {
  const snowflakeApp = useSnowflakeApp();
  if (!snowflakeApp) return null;
  return (
    <div data-testid="use-in-your-agents-entry" style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', fontSize: 12, color: t.textSecondary }}>
      <span>{AGENT_TOOLS_ENTRY_LINE}</span>
      <button type="button" onClick={onOpen} style={button(t, true)}>Use in your agents</button>
    </div>
  );
}
