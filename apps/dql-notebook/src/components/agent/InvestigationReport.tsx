/**
 * A Research investigation, as a report: whether the metric changed, the
 * figures for each period, where the change came from, how sure the
 * investigation is and why, what limits the figures, and the queries every
 * figure came from.
 */
import type React from 'react';
import type { QueryResult } from '../../store/types';
import type { Theme, ThemeMode } from '../../themes/notebook-theme';
import { ResultView } from '../output/ResultView';
import { DriverChart } from './DriverChart';
import type { InvestigationConfidence, InvestigationDriverView, InvestigationReportView, InvestigationVerdict } from './investigation-view';
import { analysisCheckedLine, type AnalysisView } from './analysis-line-view';
import { BreakdownTrustActions } from './BreakdownTrustActions';

export const INVESTIGATION_VERDICT_WORDS: Record<InvestigationVerdict, string> = {
  change: 'Changed',
  no_material_change: 'No material change',
  seasonal: 'Seasonal',
  no_data: 'No data',
  incomplete: 'Stopped early',
};

export const DRIVER_VERDICT_WORDS: Record<InvestigationDriverView['verdict'], string> = {
  supported: 'Supported',
  partial: 'Partial',
  offset: 'Offset',
};

const NOT_INVESTIGATED_WORDS: Record<string, string> = {
  budget: 'query budget ran out',
  deadline: 'time ran out',
  cancelled: 'stopped',
  truncated_members: 'too many members',
  not_expressible: 'cannot be grouped by',
  failed: 'query failed',
  not_started: 'beyond the dimensions analysed',
};

export const INVESTIGATION_CONFIDENCE_WORDS: Record<InvestigationConfidence, string> = {
  high: 'High confidence',
  medium: 'Medium confidence',
  low: 'Low confidence',
};

const pill = (color: string, t: Theme): React.CSSProperties => ({
  display: 'inline-flex', alignItems: 'center', gap: 4, padding: '2px 8px', borderRadius: 999,
  fontSize: 11, fontWeight: 650, color, border: `1px solid ${color}40`, background: `${color}12`, fontFamily: t.font,
});

function Figure({ label, value, t, tone, emphasis }: { label: string; value: string; t: Theme; tone?: 'up' | 'down'; emphasis?: boolean }): JSX.Element {
  return (
    <div style={{ display: 'grid', gap: 2, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--border-subtle)', background: 'var(--bg-2)', minWidth: 0 }}>
      <span style={{ fontSize: 10.5, color: t.textMuted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span>
      <span style={{ fontSize: emphasis ? 16 : 14, fontWeight: emphasis ? 700 : 620, fontVariantNumeric: 'tabular-nums', color: tone === 'down' ? t.error : tone === 'up' ? t.success : t.textPrimary }}>{value}</span>
    </div>
  );
}

const signedPercent = (pct: string | undefined) => (pct === undefined ? '' : ` (${Number(pct) > 0 ? '+' : ''}${pct}%)`);

/** A driver as a bar: where it is, its verdict, its share of the change, and how it moved. */
export function driverChartItem(driver: InvestigationDriverView) {
  const share = driver.share !== undefined ? Math.abs(driver.globalShare ?? driver.share) : undefined;
  return {
    title: `${driver.path.map((step) => `${step.dimension}: ${step.member}`).join(' › ')} · ${DRIVER_VERDICT_WORDS[driver.verdict]}${driver.status !== 'both' ? ` · ${driver.status}` : ''}`,
    value: share !== undefined ? `${(share * 100).toFixed(1)}% of the change` : driver.delta.formatted,
    explanation: `${driver.prior.formatted} → ${driver.current.formatted}${driver.role === 'offset' ? ', moving the other way' : ''}`,
  };
}

/**
 * What the answer proves (the new answers, both versions): the second line with its fixed sentence and what was
 * checked, or why there is no line. The server decided all of it.
 */
export function AnalysisLineNote({ analysis, t, sentenceShown }: { analysis: AnalysisView; t: Theme; sentenceShown?: boolean }): JSX.Element {
  const checked = analysisCheckedLine(analysis);
  return (
    <div role="note" aria-label="What this answer proves" data-testid="analysis-line" style={{ display: 'grid', gap: 3 }}>
      {analysis.line ? (
        <>
          {sentenceShown ? null : <span style={{ fontSize: 12, lineHeight: 1.5, color: t.textPrimary }}>{analysis.line.sentence}</span>}
          {checked ? <span style={{ fontSize: 11, lineHeight: 1.45, color: t.textMuted }}>{checked}</span> : null}
        </>
      ) : analysis.withheld ? (
        <span style={{ fontSize: 11.5, lineHeight: 1.45, color: t.textSecondary }}>Not an exact breakdown. {analysis.withheld}</span>
      ) : null}
    </div>
  );
}

export function InvestigationReport({ report, t, themeMode, onOpenQuery, analysis, answerText, runId }: {
  report: InvestigationReportView;
  t: Theme;
  themeMode: ThemeMode;
  onOpenQuery?: (queryId: string) => void;
  /** What the answer proves, when the server sent it (the new answers, both versions). */
  analysis?: AnalysisView;
  /** The answer's own words, shown above the report: its fixed sentence is not repeated. */
  answerText?: string;
  /** The stored answer this report belongs to: approving its recipe and signing its finding act on it. */
  runId?: string;
}): JSX.Element {
  const { headline, periods, confidence } = report;
  const confidenceColor = confidence.level === 'high' ? t.success : confidence.level === 'medium' ? t.warning : t.error;
  const verdictColor = headline.verdict === 'change' ? t.accent : headline.verdict === 'no_data' || headline.verdict === 'incomplete' ? t.warning : t.textSecondary;
  const falling = headline.delta?.value.trim().startsWith('-');
  // The trend is drawn when it is one period column and one value column; a
  // ratio's parts are read in the table instead.
  const trend: QueryResult | undefined = report.trend && report.trend.columns.length === 2 && report.trend.rows.length > 1
    ? {
      columns: report.trend.columns,
      rows: report.trend.rows,
      rowCount: report.trend.rows.length,
      ...(report.trend.columnsMeta ? { columnsMeta: report.trend.columnsMeta as unknown as NonNullable<QueryResult['columnsMeta']> } : {}),
    }
    : undefined;
  const labelOf = (queryId: string) => report.queries.find((query) => query.id === queryId)?.label ?? queryId;
  // Periods that cannot be compared as they are: no segments, which would only show where the missing days are.
  const segmentsShown = !analysis?.periodsIncomplete;
  const finding = (testId: string, text: string, key?: string) => (
    <div key={key} role="status" data-testid={testId} style={{ fontSize: 12, lineHeight: 1.5, color: t.textPrimary, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--border-subtle)', background: 'var(--bg-2)' }}>{text}</div>
  );

  return (
    <section aria-label="Investigation report" style={{ display: 'grid', gap: 10, minWidth: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        <span style={pill(verdictColor, t)}>{INVESTIGATION_VERDICT_WORDS[headline.verdict]}</span>
        <span style={pill(confidenceColor, t)} title={confidence.reasons.join('; ') || undefined}>{INVESTIGATION_CONFIDENCE_WORDS[confidence.level]}</span>
        {analysis?.line ? (
          <span data-testid="analysis-line-words" style={pill(t.accent, t)}>{analysis.line.words}</span>
        ) : analysis ? null : (
          <span style={{ fontSize: 11, color: t.textMuted }}>
            Review required{report.lane === 'ai' ? ' · figures from AI-written SQL' : ''}
          </span>
        )}
      </div>

      {analysis?.periodsIncomplete ? finding('analysis-periods-incomplete', analysis.periodsIncomplete.text) : null}
      {/* Periods that cannot be compared are said once, above; there is nothing to approve or sign. */}
      {analysis && !analysis.periodsIncomplete ? <AnalysisLineNote analysis={analysis} t={t} sentenceShown={Boolean(analysis.line && answerText?.includes(analysis.line.sentence))} /> : null}
      {analysis?.paradox ? finding('analysis-paradox', analysis.paradox.text) : null}
      {analysis?.offsetting.map((entry, index) => finding('analysis-offsetting', entry.text, `offsetting-${index}`))}
      {analysis && runId && report.status === 'answered' && !analysis.periodsIncomplete ? <BreakdownTrustActions analysis={analysis} runId={runId} metricLabel={report.headline.metricLabel} t={t} /> : null}

      {report.narration ? (
        <div style={{ display: 'grid', gap: 3 }}>
          <p style={{ margin: 0, fontSize: 12.5, lineHeight: 1.5, color: t.textPrimary }}>{report.narration}</p>
          <span style={{ fontSize: 10.5, color: t.textMuted }}>Worded by the AI from the computed figures; every number was checked against them.</span>
        </div>
      ) : null}

      {headline.current || headline.prior ? (
        <div role="group" aria-label={`${headline.metricLabel} by period`} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(118px, 1fr))', gap: 8 }}>
          {headline.current ? <Figure label={periods.current} value={headline.current.formatted} t={t} emphasis /> : null}
          {headline.prior ? <Figure label={periods.prior} value={headline.prior.formatted} t={t} /> : null}
          {headline.delta ? <Figure label="Change" value={`${headline.delta.formatted}${signedPercent(headline.pct)}`} t={t} tone={falling ? 'down' : 'up'} /> : null}
          {headline.yearAgo ? <Figure label={periods.yearAgo} value={`${headline.yearAgo.formatted}`} t={t} /> : null}
        </div>
      ) : null}

      {trend ? (
        <ResultView result={trend} themeMode={themeMode} t={t} embedded tabLabels={{ chart: 'Trend', table: 'Table' }} contentMaxHeight={220} />
      ) : null}

      {analysis?.spreadOut ? (
        <div role="status" data-testid="analysis-spread-out" style={{ display: 'grid', gap: 2, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--border-subtle)', background: 'var(--bg-2)' }}>
          <span style={{ fontSize: 12.5, fontWeight: 650, color: t.textPrimary }}>{analysis.spreadOut.text}</span>
          {analysis.spreadOut.dimensions.length ? (
            <span style={{ fontSize: 11, color: t.textMuted }}>Each part moved in line with its size, by {analysis.spreadOut.dimensions.join(', ')}.</span>
          ) : null}
        </div>
      ) : null}

      {segmentsShown && report.drivers.length ? (
        <div aria-label={analysis ? 'Where the change is' : 'Where the change came from'} style={{ display: 'grid', gap: 8, minWidth: 0 }}>
          <div style={{ fontSize: 11, fontWeight: 650, color: t.textSecondary }}>{analysis ? 'Where the change is' : 'Where the change came from'}</div>
          <DriverChart drivers={report.drivers.map(driverChartItem)} emptyMessage="" />
        </div>
      ) : null}

      {segmentsShown && (report.mixRate || report.ruledOut.length || report.inconclusive.length || report.notInvestigated.length) ? (
        <ul aria-label="The other breakdowns" style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 4 }}>
          {report.mixRate ? (
            <li style={{ fontSize: 11.5, color: t.textSecondary }}>Mix {report.mixRate.mix.formatted} · rate {report.mixRate.rate.formatted}</li>
          ) : null}
          {report.ruledOut.map((entry, index) => (
            <li key={`ruled-out-${index}`} style={{ fontSize: 11.5, lineHeight: 1.45, color: t.textSecondary }}>
              <span style={{ fontWeight: 650 }}>Ruled out · </span>{entry.text}
            </li>
          ))}
          {report.inconclusive.map((entry, index) => (
            <li key={`inconclusive-${index}`} style={{ fontSize: 11.5, lineHeight: 1.45, color: t.textSecondary }}>
              <span style={{ fontWeight: 650 }}>Inconclusive · </span>{entry.dimension}{entry.within ? ` within ${entry.within}` : ''}: {entry.reason}
            </li>
          ))}
          {report.notInvestigated.length ? (
            <li style={{ fontSize: 11.5, lineHeight: 1.45, color: t.textMuted }}>
              Not broken down: {[...new Map(report.notInvestigated.map((entry) => [`${entry.within ?? ''}|${entry.dimension}:${entry.reason}`, entry])).values()].map((entry) => `${entry.dimension ?? 'a dimension'}${entry.within ? ` within ${entry.within}` : ''} (${NOT_INVESTIGATED_WORDS[entry.reason] ?? entry.reason})`).join(', ')}
            </li>
          ) : null}
        </ul>
      ) : null}

      {report.caveats.length ? (
        <ul aria-label="What limits these figures" style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 5 }}>
          {report.caveats.map((caveat, index) => (
            <li key={`${caveat.code}-${index}`} style={{ fontSize: 11.5, lineHeight: 1.45, color: t.textSecondary, borderLeft: `2px solid ${t.warning}`, paddingLeft: 8 }}>
              {caveat.text}
            </li>
          ))}
        </ul>
      ) : null}

      {confidence.reasons.length ? (
        <div style={{ fontSize: 11, lineHeight: 1.45, color: t.textMuted }}>
          {INVESTIGATION_CONFIDENCE_WORDS[confidence.level]} because {confidence.reasons.join('; ')}.
        </div>
      ) : null}

      {onOpenQuery && headline.queryIds.length ? (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 11, color: t.textMuted }}>Evidence</span>
          {headline.queryIds.map((queryId) => (
            <button
              key={queryId}
              type="button"
              className="dql-hover"
              onClick={() => onOpenQuery(queryId)}
              style={{ fontSize: 11, color: t.accent, background: 'none', border: '1px solid var(--border-default)', borderRadius: 999, padding: '2px 8px', cursor: 'pointer', fontFamily: t.font }}
            >
              {labelOf(queryId)}
            </button>
          ))}
        </div>
      ) : null}
    </section>
  );
}
