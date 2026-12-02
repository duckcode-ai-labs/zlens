import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { themes } from '../../themes/notebook-theme';
import { SemanticViewImportView, importHeadline, viewSummary, type SemanticViewsImportResponse } from './SemanticViewImportCard';

const t = themes.paper;
const noop = () => undefined;
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;|&apos;/g, "'").replace(/\s+/g, ' ').trim();
const view = (props: Partial<Parameters<typeof SemanticViewImportView>[0]>) => renderToStaticMarkup(
  <SemanticViewImportView t={t} open={false} loading={false} list={null} chosen={new Set()} importing={false} result={null} error={null} onOpen={noop} onToggle={noop} onImport={noop} onRefresh={noop} {...props} />,
);

describe('Import my Snowflake semantic views (the ZLens app for Snowflake, D14)', () => {
  it('is in the app\'s setup only, next to reading tables', () => {
    const source = readFileSync(fileURLToPath(new URL('./SetupOnboarding.tsx', import.meta.url)), 'utf-8');
    // Rendered only when the setup is the Snowflake app's: a laptop setup never shows it.
    expect(source).toMatch(/\{appSetup \? <SemanticViewImportCard t=\{t\} \/> : null\}/);
    expect(source.match(/<SemanticViewImportCard/g)).toHaveLength(1);
  });

  it('says what it does and that imported metrics answer as From Metrics until certified', () => {
    const html = view({});
    expect(text(html)).toContain('Import my Snowflake semantic views');
    expect(text(html)).toContain('Imported metrics answer as From Metrics until you certify them.');
    expect(text(html)).toContain('Show my semantic views');
    expect(html).not.toContain('Certified');
  });

  it('shows the one grant line when ZLens sees no semantic view', () => {
    const html = view({ open: true, list: { views: [], grant: 'GRANT REFERENCES ON ALL SEMANTIC VIEWS IN SCHEMA MY_DB.MY_SCHEMA TO APPLICATION ZLENS_APP;' } });
    expect(text(html)).toContain('ZLens sees no semantic view. Your Snowflake admin grants it with this line');
    expect(html).toContain('GRANT REFERENCES ON ALL SEMANTIC VIEWS IN SCHEMA MY_DB.MY_SCHEMA TO APPLICATION ZLENS_APP;');
    expect(text(html)).toContain('Look again');
  });

  it('lists the views as labelled checkboxes, the imported ones marked, and imports the ticked ones', () => {
    const html = view({
      open: true,
      list: { grant: 'g', views: [{ database: 'SALES', schema: 'PUBLIC', name: 'ORDERS_SV', comment: 'Orders', imported: true }, { database: 'FIN', schema: 'GL', name: 'LEDGER_SV', imported: false }] },
      chosen: new Set(['SALES.PUBLIC.ORDERS_SV']),
    });
    expect(html.match(/type="checkbox"/g)).toHaveLength(2);
    expect(html).toContain('for="zlens-semantic-view-SALES_PUBLIC_ORDERS_SV"');
    expect(text(html)).toContain('SALES.PUBLIC.ORDERS_SV imported Orders');
    expect(text(html)).toContain('Import 1 view');
    expect(text(html)).toContain('a view you untick leaves the model');
  });

  it('after an import: what each view gave, what was left out and why, and what still needs a grant', () => {
    const result: SemanticViewsImportResponse = {
      counts: { metric: 3, dimension: 4, time_dimension: 1 },
      views: [{
        view: 'BANK.CORE.BANK_SV',
        imported: { tables: 2, relationships: 1, dimensions: 5, metrics: 3, nonAdditiveMetrics: 1 },
        leftOut: [{ kind: 'metric', name: 'REVENUE_7D', reason: 'it is a window function metric, which ZLens does not run yet' }],
        warnings: ['the view has materializations: ZLens reads the base tables, so its answers do not use them'],
      }],
      skippedViews: [{ view: 'FIN.GL.LEDGER_SV', filePath: 'semantic-layer/metrics/gl/booked.yaml' }],
      unreadableBaseTables: [{ view: 'BANK.CORE.BANK_SV', table: 'BANK.CORE.ACCOUNTS' }],
      removedViews: ['OLD.S.V'],
    };
    const words = text(view({ open: true, list: { grant: 'g', views: [] }, result }));
    expect(words).toContain('Imported 3 metrics and 5 dimensions from 1 view.');
    expect(words).toContain('BANK.CORE.BANK_SV : 3 metrics, 5 dimensions, 2 tables, 1 join. 1 metric does not add up over time or another dimension; ZLens never sums it across that.');
    expect(words).toContain('REVENUE_7D (metric): it is a window function metric, which ZLens does not run yet.');
    expect(words).toContain('Note: the view has materializations');
    expect(words).toContain('FIN.GL.LEDGER_SV was not imported: semantic-layer/metrics/gl/booked.yaml already exists in this project.');
    expect(words).toContain('ZLens cannot read these base tables yet');
    expect(words).toContain('BANK.CORE.ACCOUNTS');
    expect(words).toContain('Removed from the model, because they were not ticked: OLD.S.V.');
    // Founder voice: no long dashes.
    expect(words).not.toMatch(/[—–]/);
  });

  it('plain sentences for an empty view and an empty import', () => {
    expect(viewSummary({ view: 'A.B.C', imported: { tables: 0, relationships: 0, dimensions: 0, metrics: 0, nonAdditiveMetrics: 0 }, leftOut: [], warnings: [] })).toBe('Nothing imported.');
    expect(importHeadline({ counts: {}, views: [], skippedViews: [], unreadableBaseTables: [], removedViews: [] })).toBe('Nothing was imported.');
  });
});
