import { beforeAll, describe, expect, it, vi } from 'vitest';
import { KPI_TILE_ROWS } from '@zlens/core/apps/grid-layout';
import type * as AppStudioV2Module from './AppStudioV2';
import type * as AppsViewModule from './AppsView';
import { APP_STUDIO_V2_STYLES } from './app-studio-v2-styles';

/**
 * New-user test V18 p9 (main c63efbbf): the App pages a first-time user meets. The filter that hid the tiles it
 * narrowed is covered in DashboardRenderer.test.ts; the KPI cards' height in core's grid-layout.test.ts.
 */
let studio: typeof AppStudioV2Module;
let appsView: typeof AppsViewModule;

beforeAll(async () => {
  vi.stubGlobal('window', { location: { origin: 'http://127.0.0.1:3000' } });
  studio = await import('./AppStudioV2');
  appsView = await import('./AppsView');
});

describe('KPI tiles in Edit and Preview (V18 p9 item 11)', () => {
  it('centre the number across the tile, as the page a reader sees does', () => {
    for (const selector of ['.live-component-preview .dql-kpi-card', '.draft-body .dql-kpi-card']) {
      const rule = APP_STUDIO_V2_STYLES.split('\n').find((line) => line.startsWith(selector));
      expect(rule).toContain('align-items:center');
      expect(rule).toContain('justify-content:center');
      expect(rule).not.toContain('flex-start');
    }
  });

  it('take the one KPI height when a tile is switched to KPI', () => {
    expect(studio.kpiTileHeightPatch({ viz: { type: 'bar' }, h: 6 } as never, 'kpi')).toEqual({ h: KPI_TILE_ROWS });
    expect(studio.kpiTileHeightPatch({ viz: { type: 'bar' }, h: KPI_TILE_ROWS } as never, 'kpi')).toEqual({});
  });
});

describe('opening a published App in Edit and leaving (V18 p9)', () => {
  const draft = (id: string, extra: Record<string, unknown>) => ({ id, appId: 'net-revenue-by-nation-1997', updatedAt: '2026-11-30T22:00:30Z', ...extra });

  it('leaves its card as published when the draft still equals the App', () => {
    const apps = [{ id: 'net-revenue-by-nation-1997' }];
    const unchanged = draft('opened', { baseApp: { appId: 'net-revenue-by-nation-1997', fingerprint: 'f' }, unchangedFromPublished: true });
    const merged = appsView.mergeDraftsIntoAppCards([unchanged], apps);
    expect(merged.draftByAppId.size).toBe(0);
    expect(merged.standaloneDrafts).toEqual([]);
  });

  it('still shows Unpublished changes with Continue editing once something changed', () => {
    const apps = [{ id: 'net-revenue-by-nation-1997' }];
    const changed = draft('edited', { baseApp: { appId: 'net-revenue-by-nation-1997', fingerprint: 'f' } });
    expect(appsView.mergeDraftsIntoAppCards([changed], apps).draftByAppId.get('net-revenue-by-nation-1997')?.id).toBe('edited');
  });
});
