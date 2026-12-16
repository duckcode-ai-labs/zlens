import { describe, expect, it } from 'vitest';
import { DRAFT_FROM_ASK, fileDisplayName, localAnalysisNames, missingFieldReason, plainSourceText, readableFieldLabel } from './source-names';

describe('missing-field reasons', () => {
  it('names a related-table field once, never "Location Location Name"', () => {
    expect(missingFieldReason('monthly_revenue', 'location__location_name')).toBe('Monthly Revenue has no Location Name field.');
    expect(missingFieldReason('Monthly Revenue', 'location_location_name')).toBe('Monthly Revenue has no Location Name field.');
    expect(plainSourceText('location__location_name is not exposed by monthly_revenue.')).toBe('Monthly Revenue has no Location Name field.');
  });

  it('keeps the table name when the column does not repeat it', () => {
    expect(missingFieldReason('Monthly Revenue', 'customer__name')).toBe('Monthly Revenue has no Customer Name field.');
    expect(missingFieldReason('Monthly Revenue', 'customer_name')).toBe('Monthly Revenue has no Customer Name field.');
  });

  it('reads field ids as words', () => {
    expect(readableFieldLabel('order_item__order_item_id')).toBe('Order Item Id');
    expect(readableFieldLabel('ordered-at')).toBe('Ordered At');
    expect(readableFieldLabel('Location Name')).toBe('Location Name');
  });
});

describe('local analysis and saved drafts by name, never by file or id (L2, V18 p25)', () => {
  it('a file reads as its own name; a generated one is never shown', () => {
    expect(fileDisplayName('domains/commerce/blocks/_drafts/net_sales_by_region.dql')).toBe('Net Sales By Region');
    expect(fileDisplayName('analysis\\weekly revenue.dql')).toBe('weekly revenue');
    expect(fileDisplayName('analysis/ask-5c0e9d2a4f6b1e87.dql')).toBeNull();
    expect(fileDisplayName('5c0e9d2a4f6b1e87')).toBeNull();
    expect(fileDisplayName(undefined)).toBeNull();
  });

  it('the publish checklist names the tiles that show a draft from Ask', () => {
    const sources = [
      { id: 'local:ask', kind: 'review_dql', sourceRef: 'analysis/ask-5c0e9d2a4f6b1e87.dql' },
      { id: 'local:untitled', kind: 'review_dql', sourceRef: 'analysis/ask-0a1b2c3d4e5f6a7b.dql' },
      { id: 'local:named', kind: 'exploratory_sql', sourceRef: 'analysis/top_resellers.dql' },
    ];
    const pages = [{
      layout: {
        items: [
          { title: 'Net sales by region', draftAnalysis: { ref: 'analysis/ask-5c0e9d2a4f6b1e87.dql' } },
          { title: 'Net sales by region', sourceId: 'local:ask' },
          { title: 'Revenue', sourceId: 'orders' },
        ],
      },
    }];
    const names = localAnalysisNames(sources, pages);
    expect(names).toEqual(['Net sales by region', DRAFT_FROM_ASK, 'Top Resellers']);
    expect(names.join(' ')).not.toMatch(/5c0e|ask-|\.dql|analysis\//i);
  });
});
