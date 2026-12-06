import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { NotebookProvider, useNotebookStore } from '../../store/NotebookStore';
import { setSnowflakeApp } from '../../snowflake-app/snowflake-app-mode';
import { themes } from '../../themes/notebook-theme';
import { SemanticViewImportView } from '../modals/SemanticViewImportCard';
import { ConnectionPanel, type ConnectionInfo } from './ConnectionPanel';

/**
 * Bug B15 (internal Snowflake test 1, 5 Dec 2026): in the ZLens app for Snowflake, "Import my Snowflake semantic
 * views" was a card on the first-run setup page only. Settings has no Guided Setup in the app and the setup strip's
 * link goes once data is chosen, so a person who skipped the card, or who adds a semantic view later, could not
 * import. The import now also sits in Settings » Database, in the app only.
 */
const snowflakeInfo: ConnectionInfo = {
  default: 'default',
  connections: { default: { driver: 'snowflake', account: 'test-account', database: 'SALES' } },
} as unknown as ConnectionInfo;
const laptopInfo: ConnectionInfo = {
  default: 'default',
  connections: { default: { driver: 'duckdb', filepath: 'shop.duckdb' } },
} as unknown as ConnectionInfo;

/**
 * The Settings page on one tab. A server render reads the store's initial state (zustand's server snapshot), so the
 * tab is set on that object for the render and put back after it.
 */
function settings(tab: 'database' | 'overview', info: ConnectionInfo): string {
  const initial = useNotebookStore.getInitialState();
  const before = initial.settingsTab;
  initial.settingsTab = tab;
  try {
    return renderToStaticMarkup(<NotebookProvider><ConnectionPanel variant="page" initialInfo={info} /></NotebookProvider>);
  } finally {
    initial.settingsTab = before;
  }
}

afterEach(() => {
  setSnowflakeApp(false);
});

describe('the semantic view import after first-run setup (bug B15)', () => {
  it('is in Settings » Database in the app for Snowflake, under the database connection', () => {
    setSnowflakeApp(true);
    const html = settings('database', snowflakeInfo);
    expect(html).toContain('Database connection');
    expect(html).toContain('Import my Snowflake semantic views');
    expect(html).toContain('Show my semantic views');
    expect(html.indexOf('Import my Snowflake semantic views')).toBeGreaterThan(html.indexOf('Database connection'));
  });

  it('is not on any Settings page of a laptop install (standard OSS unchanged)', () => {
    for (const info of [laptopInfo, snowflakeInfo]) {
      for (const tab of ['database', 'overview'] as const) {
        const html = settings(tab, info);
        if (tab === 'database') expect(html).toContain('Database connection');
        expect(html).not.toContain('Import my Snowflake semantic views');
        expect(html).not.toContain('Show my semantic views');
      }
    }
  });

  it('finds a semantic view added later: Look again sits next to Import while views are listed', () => {
    const noop = () => undefined;
    const html = renderToStaticMarkup(
      <SemanticViewImportView
        t={themes.paper} open loading={false} importing={false} result={null} error={null}
        list={{ grant: 'g', views: [{ database: 'SALES', schema: 'PUBLIC', name: 'ORDERS_SV', imported: true }] }}
        chosen={new Set(['SALES.PUBLIC.ORDERS_SV'])}
        onOpen={noop} onToggle={noop} onImport={noop} onRefresh={noop}
      />,
    );
    expect(html).toContain('Import 1 view');
    expect(html).toContain('Look again');
  });
});
