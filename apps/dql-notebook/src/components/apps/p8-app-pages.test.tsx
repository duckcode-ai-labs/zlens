import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type * as AppStudioV2Module from './AppStudioV2';
import type * as AppsViewModule from './AppsView';
import { APP_STUDIO_V2_STYLES } from './app-studio-v2-styles';
import { TYPE_LABELS, TYPE_TITLES, lineageNodeTypeTitle } from '../lineage/lineage-constants';
import type { AppStudioBuildDraft } from '../../api/client';

/**
 * New-user test V18 p8 (main c981f47a): the App pages a first-time user meets.
 */
let studio: typeof AppStudioV2Module;
let appsView: typeof AppsViewModule;

beforeAll(async () => {
  vi.stubGlobal('window', { location: { origin: 'http://127.0.0.1:3000' } });
  studio = await import('./AppStudioV2');
  appsView = await import('./AppsView');
});

function handBuiltDraft(differing?: number): AppStudioBuildDraft {
  return {
    version: 3,
    id: 'draft-revenue',
    appId: 'revenue-matching-power-bi',
    name: 'Revenue matching Power BI',
    revision: 4,
    proposalHash: 'sha256:x',
    authoringMode: 'ai',
    template: 'operational_dashboard',
    state: 'local_draft',
    frame: { goal: 'the same numbers as the Power BI report' },
    requirements: [],
    coverage: [],
    sources: [],
    pages: [{ version: 3, id: 'overview', metadata: { title: 'Overview', domain: 'revenue' }, layout: { kind: 'grid', cols: 12, rowHeight: 80, items: [] } }],
    reviewTasks: [],
    createdAt: '2026-11-30T20:40:00Z',
    updatedAt: '2026-11-30T20:45:00Z',
    ...(differing !== undefined ? { differingSinceCertified: differing } : {}),
  } as unknown as AppStudioBuildDraft;
}

describe('the Apps list: a hand-built App (V18 p8 item 9)', () => {
  it('warns on the card when its tiles differ from their old reports, as the migrated App\'s card does', () => {
    const markup = renderToStaticMarkup(<appsView.AppDraftCard draft={handBuiltDraft(2)} onOpen={() => undefined} />);
    expect(markup).toContain('2 tiles differ from their old reports');
    expect(markup).toContain('dql-app-card-warning');
  });

  it('says nothing more when no tile differs', () => {
    const markup = renderToStaticMarkup(<appsView.AppDraftCard draft={handBuiltDraft()} onOpen={() => undefined} />);
    expect(markup).not.toContain('dql-app-card-warning');
  });

  it('labels a private App one way on every card', () => {
    expect(appsView.APP_VISIBILITY_ONLY_YOU).toBe('Only you');
    const markup = renderToStaticMarkup(<appsView.AppDraftCard draft={handBuiltDraft()} onOpen={() => undefined} />);
    expect(markup).toContain(`</svg> ${appsView.APP_VISIBILITY_ONLY_YOU}</span>`);
    expect(markup).not.toMatch(/>Private</);
  });
});

describe('tile settings (V18 p8 small items)', () => {
  const tile = (type: string, text = false) => ({ viz: { type }, h: 4, ...(text ? { text: { markdown: '**bold**' } } : {}) }) as never;

  it('a text tile says nothing about runs; a data tile still says Not run yet', () => {
    expect(studio.inspectorRunState(tile('text', true), undefined, undefined)).toBeNull();
    expect(studio.inspectorRunState(tile('heading', true), undefined, undefined)).toBeNull();
    expect(studio.inspectorRunState(tile('table'), undefined, undefined)).toBe('Not run yet');
    expect(studio.inspectorRunState(tile('table'), { status: 'ok', result: { rows: [{}] } }, 1)).toBe('Live · 1 row');
    expect(studio.inspectorRunState(tile('table'), { status: 'error' }, undefined)).toBe('Last run failed');
  });

  it('a tile switched to a KPI takes a KPI\'s height', () => {
    expect(studio.kpiTileHeightPatch(tile('bar'), 'kpi')).toEqual({ h: 2 });
    expect(studio.kpiTileHeightPatch({ viz: { type: 'bar' }, h: 2 } as never, 'kpi')).toEqual({});
    expect(studio.kpiTileHeightPatch(tile('kpi'), 'kpi')).toEqual({});
    expect(studio.kpiTileHeightPatch(tile('table'), 'bar')).toEqual({});
  });

  it('a KPI\'s number sits in the middle of its tile, never at its foot', () => {
    const rule = APP_STUDIO_V2_STYLES.split('\n').find((line) => line.startsWith('.live-component-preview .dql-kpi-card'));
    expect(rule).toContain('justify-content:center');
    expect(rule).not.toContain('flex-end');
  });
});

describe('Lineage words (V18 p8)', () => {
  it('calls an App\'s page an App page, never a Dashboard', () => {
    expect(TYPE_TITLES.dashboard).toBe('App page');
    expect(TYPE_LABELS.dashboard).toBe('PAGE');
    expect(Object.values(TYPE_TITLES)).not.toContain('Dashboard');
  });

  it('says when an App is not published yet', () => {
    expect(lineageNodeTypeTitle({ type: 'app', metadata: { published: false } })).toBe('App, not published');
    expect(lineageNodeTypeTitle({ type: 'app' })).toBe('App');
  });
});
