/**
 * How Describe with AI lays out the page it plans (R2, 30 Nov 2026 dashboard
 * review, gap M2). Split out of apps-api.ts (R5).
 *
 * - Tiles go where a report would put them: charts and tables on the left,
 *   number cards down the right beside them (core `composeGridLayout`).
 * - The page's description is the plan's decision, never the request again.
 */
import { composeGridLayout, type ComposeTile, type ComposeTileKind, type DashboardGridItem } from '@zlens/core';

/**
 * A planned page's description: the plan's decision in its own words. Never the
 * request again: the page said the prompt word for word above its tiles
 * (30 Nov dashboard review), and the request already names the App.
 */
export function plannedPageDescription(frame: { goal?: string; decision?: string }): { description?: string } {
  const decision = frame.decision?.trim();
  return decision && !sameWords(decision, frame.goal ?? '') ? { description: decision } : {};
}

export function withoutDescription<Metadata extends { description?: string }>(metadata: Metadata): Metadata {
  const { description: _description, ...rest } = metadata;
  return rest as Metadata;
}

const sameWords = (a: string, b: string) => a.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() === b.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** A page's metadata without a description that is only the request again (a new App's page starts with it). */
export function withoutRequestDescription<Metadata extends { description?: string }>(metadata: Metadata, requests: Array<string | undefined>): Metadata {
  const description = metadata.description?.trim();
  return description && requests.some((request) => request && sameWords(description, request)) ? withoutDescription(metadata) : metadata;
}

/** What a planned tile is, for laying out its page. */
export function composeTileOf(item: DashboardGridItem): ComposeTile {
  const type = String(item.viz?.type ?? '');
  const kind: ComposeTileKind = type === 'kpi' || type === 'single_value' ? 'kpi'
    : type === 'table' || type === 'pivot' ? 'table'
      : item.text || type === 'text' || type === 'heading' ? 'text'
        : 'chart';
  const limit = item.query && typeof (item.query as { limit?: unknown }).limit === 'number' ? (item.query as { limit: number }).limit : undefined;
  return { i: item.i, kind, ...(limit !== undefined ? { rows: limit } : {}) };
}

/**
 * A planned page's tiles laid out like a report (R2, gap M2): charts and tables
 * on the left, cards down the right beside them, under the page's own text.
 */
export function placePlannedItems(planned: DashboardGridItem[], above: Array<Pick<DashboardGridItem, 'y' | 'h'>>): DashboardGridItem[] {
  if (planned.length === 0) return planned;
  const top = above.reduce((most, item) => Math.max(most, item.y + item.h), 0);
  const boxes = new Map(composeGridLayout(planned.map(composeTileOf), 12, top).map((box) => [box.i, box]));
  return planned.map((item) => {
    const box = boxes.get(item.i);
    return box ? { ...item, x: box.x, y: box.y, w: box.w, h: box.h } : item;
  });
}

