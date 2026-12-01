import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { AskAboutApp } from './AskAboutApp';
import { AppAudienceEditor } from './AppAudienceEditor';
import { FollowPageButton } from './FollowPageButton';
import { HostUiProvider } from '../../host/host-ui';
import { APP_STYLES } from './app-styles';

/** RFC 0010 HH-16 in the App reader: ask about the App, follow a page, and the App's audience. */
describe('the App reader for stakeholders (HH-16)', () => {
  it('asks about the whole App, and shows what the question is scoped to', () => {
    const html = renderToStaticMarkup(
      <AskAboutApp
        scope={{ appId: 'claims-weekly', appName: 'Claims Weekly', domain: 'claims', dashboardId: 'overview', pageTitle: 'Claims this week', filters: [{ label: 'Region', value: 'West' }] }}
        onAsk={() => undefined}
      />,
    );
    expect(html).toContain('aria-label="Ask about Claims Weekly"');
    expect(html).toContain('placeholder="Ask about Claims Weekly…"');
    expect(html).toContain('Scoped to Claims Weekly · Claims this week');
    expect(html).toContain('Domain: claims');
    expect(html).toContain('Region: West');
    // An empty question cannot be sent.
    expect(html).toMatch(/<button type="submit"[^>]*disabled=""/);
    // Before the page has run, the control says what Ask cannot see yet (N3).
    expect(html).toContain('Ask can see its saved queries and filters, not its results yet');
  });

  it('says it reads the page results, sources, trust and filters once the page has run (N3)', () => {
    const html = renderToStaticMarkup(
      <AskAboutApp
        scope={{ appId: 'claims-weekly', appName: 'Claims Weekly', dashboardId: 'overview', pageTitle: 'Claims this week', filters: [], resultsReady: true }}
        onAsk={() => undefined}
      />,
    );
    expect(html).toContain('Answers read this page’s current results, each tile’s source and trust label, and the filters on screen.');
    // Small text, so a text token that meets 4.5:1 on the panel in every theme; --text-muted is for icons and dividers (2.1:1).
    expect(html).toMatch(/class="dql-app-ask-scope"[^>]*color:var\(--text-tertiary\)/);
  });

  it('is one line: the question, its scope in small type, and Ask; what Ask reads is its description and tooltip (Power BI run 3)', () => {
    const html = renderToStaticMarkup(
      <AskAboutApp
        scope={{ appId: 'net-revenue', appName: 'Net revenue by nation 1997', domain: 'revenue', dashboardId: 'page-1', pageTitle: 'Page 1', filters: [], resultsReady: true }}
        onAsk={() => undefined}
      />,
    );
    // One flex row that wraps only when the page is narrow, with no second row under the question.
    expect(html).toMatch(/<form class="dql-app-ask-about"[^>]*style="[^"]*display:flex;flex-wrap:wrap;align-items:center/);
    expect(html).not.toContain('display:grid');
    expect(html).toContain('title="Scoped to Net revenue by nation 1997 · Page 1. Answers read this page’s current results, each tile’s source and trust label, and the filters on screen."');
    expect(html).toMatch(/class="dql-app-ask-scope"[^>]*font-size:11px/);
    expect(html).toContain('>Domain: revenue</span>');
    // The capability sentence is read with the question box, not drawn.
    const describedBy = /aria-describedby="([^"]+)"/.exec(html)?.[1];
    expect(describedBy).toBeTruthy();
    expect(html).toMatch(new RegExp(`<span id="${describedBy}" class="dql-app-ask-capability" style="position:absolute;width:1px;height:1px;overflow:hidden`));
    // On the filter row it takes the rest of the row, with no margin of its own.
    const inRow = renderToStaticMarkup(<AskAboutApp inRow scope={{ appId: 'a', appName: 'Sales', filters: [] }} onAsk={() => undefined} />);
    expect(inRow).toMatch(/<form class="dql-app-ask-about"[^>]*style="[^"]*margin:0;flex:1 1 420px;min-width:0/);
  });

  it('shows no Follow button until the server says whether this person follows the page', () => {
    expect(renderToStaticMarkup(<HostUiProvider initial={{ host: false }}><FollowPageButton appId="claims-weekly" pageId="overview" /></HostUiProvider>)).toBe('');
  });

  it('edits who the App is for, starting from what the file says', () => {
    const html = renderToStaticMarkup(<AppAudienceEditor appId="claims-weekly" audience="Claims leadership" groups={['claims-leaders']} />);
    expect(html).toContain('aria-label="Audience"');
    expect(html).toContain('value="Claims leadership"');
    // Groups load from the host (or become free text); saving waits for that.
    expect(html).toContain('Loading groups…');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Save audience<\/button>/);
  });
});

/**
 * Power BI run 3: the title, description, "Filter by…" and the Ask box took about 280 px before the first tile at
 * 1440x900. The header is tighter: the description at most two lines, less spacing, and the Ask box on one line
 * beside "Filter by…" when the page has a filter row. The trust line stays.
 */
describe('a tight App page header (Power BI run 3)', () => {
  it('clamps the description to two lines and keeps the spacing small', () => {
    expect(APP_STYLES).toMatch(/\.dql-app-title-row p \{[^}]*margin: 2px 0 0;[^}]*-webkit-line-clamp: 2;[^}]*overflow: hidden;/);
    expect(APP_STYLES).toMatch(/\.dql-app-view-wrap \{[^}]*padding: 8px 0 60px;/);
    expect(APP_STYLES).toMatch(/\.dql-app-title-row \{[^}]*margin-bottom: 8px;/);
    expect(APP_STYLES).toMatch(/\.dql-app-title-meta \{[^}]*margin-bottom: 2px;/);
    expect(APP_STYLES).toMatch(/\.dql-app-title-row h1 \{[^}]*font-size: 20px;/);
    expect(APP_STYLES).toMatch(/\.dql-app-filter-row \{[^}]*margin-bottom: 8px;/);
    // The trust line is still drawn above the tiles.
    expect(APP_STYLES).toMatch(/\.dql-trust-lens-bar \{ display: flex;[^}]*margin: 0 0 8px;/);
    // A narrow App keeps the Ask box on one line by dropping the scope words (its tooltip and description keep them).
    expect(APP_STYLES).toMatch(/@container app-workspace \(max-width: 760px\) \{[^@]*\.dql-app-ask-scope \{ display: none !important; \}/);
  });

  it('puts the Ask box on the filter row beside "Filter by…", and on its own only when the page has no filter row', () => {
    const source = readFileSync(fileURLToPath(new URL('./AppsView.tsx', import.meta.url)), 'utf8');
    const row = source.slice(source.indexOf('<section className="dql-app-filter-row"'), source.indexOf('</section>', source.indexOf('<section className="dql-app-filter-row"')));
    expect(row).toContain('{askInFilterRow ? askAboutApp : null}');
    expect(source).toContain('{askInFilterRow ? null : askAboutApp}');
    expect(source).toContain('inRow={askInFilterRow}');
  });
});
