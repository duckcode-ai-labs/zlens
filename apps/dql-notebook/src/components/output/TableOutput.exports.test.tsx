import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { HostUiProvider, type HostUi } from '../../host/host-ui';
import { pageSizeChoices, TableOutput } from './TableOutput';

/**
 * RFC 0010 HH-17: with a host, a download is a file made on the server under
 * the host's export rules; without one, the table on screen is saved as today.
 */
const result = { columns: ['region', 'n'], rows: [{ region: 'CA', n: 3 }], rowCount: 1 };
const host: HostUi = { host: true, person: { id: 'u-1', name: 'Maria', kind: 'person' }, capabilities: {}, links: [], answerActions: [] };
const buttons = (markup: string) => [...markup.matchAll(/<\/svg>(CSV|JSON|Excel)<\/button>/g)].map((match) => match[1]);

describe('table downloads (HH-17)', () => {
  it('saves CSV and JSON from the table without a host', () => {
    expect(buttons(renderToStaticMarkup(<TableOutput result={result} themeMode="light" />))).toEqual(['CSV', 'JSON']);
  });

  it('offers no download of a hosted table that has no export route, and the server\'s three formats when it has one', () => {
    expect(buttons(renderToStaticMarkup(<HostUiProvider initial={host}><TableOutput result={result} themeMode="light" /></HostUiProvider>))).toEqual([]);
    const withRoute = renderToStaticMarkup(<HostUiProvider initial={host}><TableOutput result={result} themeMode="light" onExport={async () => 'file.csv'} /></HostUiProvider>);
    expect(buttons(withRoute)).toEqual(['CSV', 'JSON', 'Excel']);
  });
});

describe('rows per page an App tile asks for', () => {
  it('opens on every row when asked (25 nations on one page), and offers that size beside the list', () => {
    const rows = Array.from({ length: 25 }, (_, index) => ({ nation: `N${index}`, revenue: index }));
    const markup = renderToStaticMarkup(<TableOutput result={{ columns: ['nation', 'revenue'], rows, rowCount: 25 }} themeMode="paper" initialPageSize={25} />);
    expect(markup).toContain('N24');
    expect(pageSizeChoices(25)).toEqual([10, 25, 50, 100, 500]);
    expect(pageSizeChoices(31)).toEqual([10, 25, 31, 50, 100, 500]);
  });
});


describe('a number column reads the same decimals on every row (new-user test V18 p8)', () => {
  it('an Ask answer whose revenue came back as text shows ROMANIA as 1,355,017,930.90, as its neighbours', () => {
    const rows = [
      { NATION: 'UNITED STATES', NET_REVENUE: '1364501605.47' },
      { NATION: 'FRANCE', NET_REVENUE: '1355461540.82' },
      { NATION: 'ROMANIA', NET_REVENUE: '1355017930.9' },
    ];
    const markup = renderToStaticMarkup(<TableOutput result={{ columns: ['NATION', 'NET_REVENUE'], rows, rowCount: 3, columnsMeta: [{ name: 'NATION', kind: 'text' }, { name: 'NET_REVENUE', kind: 'text' }] }} themeMode="paper" readableHeaders />);
    expect(markup).toContain('>1,355,017,930.90<');
    expect(markup).not.toContain('>1,355,017,930.9<');
    expect(markup).toContain('>1,364,501,605.47<');
    expect(markup).toContain('>ROMANIA<');
  });
});

describe('one pager', () => {
  it('pages a long table from one place, under it', () => {
    const rows = Array.from({ length: 30 }, (_, index) => ({ nation: `N${index}`, revenue: index }));
    const markup = renderToStaticMarkup(<TableOutput result={{ columns: ['nation', 'revenue'], rows, rowCount: 30 }} themeMode="paper" initialPageSize={10} />);
    expect(markup.match(/>›<\/button>/g)).toHaveLength(1);
    expect(markup).not.toContain('>«</button>');
    expect(markup).not.toContain('>1/3<');
  });
});

