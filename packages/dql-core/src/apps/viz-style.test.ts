import { describe, expect, it } from 'vitest';
import { parseDashboardDocument } from './dashboard-document.js';
import { readDashboardVizStyle, tableRowsPerPage } from './viz-style.js';
import { formatInUnits } from './value-format.js';

const page = (style: unknown) => JSON.stringify({
  version: 1,
  id: 'overview',
  metadata: { title: 'Overview' },
  layout: {
    kind: 'grid', cols: 12, rowHeight: 80,
    items: [{ i: 'trend', x: 0, y: 0, w: 8, h: 4, block: { blockId: 'revenue_trend' }, viz: { type: 'line', style } }],
  },
});

describe('viz style (RFC 0008 step 4)', () => {
  it('keeps a complete style through the page parser', () => {
    const style = {
      labels: 'last', stack: false, format: 'compact', palette: 'dql', legend: 'top', sort: 'desc',
      referenceLines: [{ value: 1.5, label: 'Target' }],
      bands: [{ from: 1.45, to: 1.55, label: 'Target range' }],
      annotations: [{ at: '2026-07-14', text: 'EU price change' }],
    };
    const { document, errors } = parseDashboardDocument(page(style));
    expect(errors).toEqual([]);
    expect(document!.layout.items[0]!.viz.style).toEqual(style);
  });

  it('leaves viz without a style exactly as before', () => {
    const { document, errors } = parseDashboardDocument(page(undefined));
    expect(errors).toEqual([]);
    expect(document!.layout.items[0]!.viz).toEqual({ type: 'line', options: undefined });
  });

  it('reports malformed fields and keeps only the good ones', () => {
    const errors: string[] = [];
    const style = readDashboardVizStyle({
      labels: 'sometimes',
      stack: 'yes',
      format: 'currency',
      referenceLines: [{ value: 'high' }, { value: 3 }],
      bands: [{ from: 5, to: 2 }],
      annotations: [{ at: 'Jul', text: '' }, { at: 202607, text: 'Launch' }],
    }, 'viz.style', (message) => errors.push(message));
    expect(style).toEqual({
      format: 'currency',
      referenceLines: [{ value: 3 }],
      annotations: [{ at: '202607', text: 'Launch' }],
    });
    expect(errors).toEqual([
      'viz.style.labels must be one of none|last|all',
      'viz.style.stack must be true or false',
      'viz.style.referenceLines[0].value must be a number',
      'viz.style.bands[0].from must not be greater than to',
      'viz.style.annotations[0] needs an x value (at) and text',
    ]);
  });

  it('caps marks per list and ignores an empty style', () => {
    const errors: string[] = [];
    const lines = Array.from({ length: 25 }, (_, index) => ({ value: index }));
    expect(readDashboardVizStyle({ referenceLines: lines }, 's', (m) => errors.push(m))?.referenceLines).toHaveLength(20);
    expect(errors).toEqual(['s.referenceLines has 25 entries; at most 20 are kept']);
    expect(readDashboardVizStyle({}, 's', () => undefined)).toBeUndefined();
  });

  it('keeps number units, decimals and rows per page, and drops ones it cannot read', () => {
    const errors: string[] = [];
    expect(readDashboardVizStyle({ units: 'millions', decimals: 1, rowsPerPage: 'all' }, 'style', (message) => errors.push(message))).toEqual({ units: 'millions', decimals: 1, rowsPerPage: 'all' });
    expect(errors).toEqual([]);
    expect(readDashboardVizStyle({ units: 'crores', decimals: 1.5, rowsPerPage: 7 }, 'style', (message) => errors.push(message))).toBeUndefined();
    expect(errors).toEqual([
      'style.units must be one of auto|none|thousands|millions|billions',
      'style.decimals must be a whole number from 0 to 6',
      'style.rowsPerPage must be one of 10|25|50|100|500|all',
    ]);
  });
});

describe('numbers in a fixed unit', () => {
  it('reads like the report: millions with one decimal, every bar its own value', () => {
    expect(formatInUnits(1362123458.19, 'millions')).toBe('1,362.1M');
    expect(formatInUnits(1278334153.78, 'millions')).toBe('1,278.3M');
    expect(formatInUnits(33116752392.08, 'billions', 2)).toBe('33.12B');
    expect(formatInUnits(911395, 'thousands', 0)).toBe('911K');
    expect(formatInUnits(1362123458.19, 'none')).toBe('1,362,123,458.19');
    expect(formatInUnits(-2500, 'thousands', 1)).toBe('-2.5K');
  });

  it('leaves auto and no unit to the caller\'s own format', () => {
    expect(formatInUnits(1362123458.19, 'auto')).toBeUndefined();
    expect(formatInUnits(1362123458.19, undefined)).toBeUndefined();
    expect(formatInUnits(Number.NaN, 'millions')).toBeUndefined();
  });
});

describe('rows per page for a table tile', () => {
  it('shows every row up to 50, then 25 a page, unless the style chose', () => {
    expect(tableRowsPerPage(undefined, 25)).toBe(25);
    expect(tableRowsPerPage(undefined, 50)).toBe(50);
    expect(tableRowsPerPage(undefined, 51)).toBe(25);
    expect(tableRowsPerPage(undefined, 0)).toBe(1);
    expect(tableRowsPerPage({ rowsPerPage: 10 }, 25)).toBe(10);
    expect(tableRowsPerPage({ rowsPerPage: 'all' }, 300)).toBe(300);
  });
});

