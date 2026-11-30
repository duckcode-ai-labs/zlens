import { describe, expect, it } from 'vitest';
import { askScopeProblem } from './host.js';

const manifest = {
  modeling: {
    packages: { commerce: { id: 'commerce', filePath: 'domains/commerce/domain.dql', exports: [] } },
    areas: {}, entities: {}, relationships: {}, concepts: {},
    interfaces: { exports: {}, imports: {} },
  },
} as never;

describe('a saved Ask scope that no longer exists', () => {
  it('stops with a plain message instead of answering unscoped', () => {
    expect(askScopeProblem(manifest, { domain: 'finance' })).toBe('Ask is scoped to the domain "finance", which no longer exists. Clear the scope or pick another domain, then ask again.');
    expect(askScopeProblem(manifest, { domain: 'commerce', modelAreaId: 'commerce::model_area::gone' })).toMatch(/subject area that no longer exists in commerce/);
  });

  it('lets an empty or existing scope through', () => {
    expect(askScopeProblem(manifest, undefined)).toBeUndefined();
    expect(askScopeProblem(manifest, {})).toBeUndefined();
    expect(askScopeProblem(manifest, { domain: 'commerce' })).toBeUndefined();
    // No compiled manifest: nothing to check against, so nothing is refused.
    expect(askScopeProblem(undefined, { domain: 'finance' })).toBeUndefined();
  });

  it('never refuses the saved query AI over the saved query\'s own domain', () => {
    // A saved query with no domain carries the label "uncategorized"; no project declares it.
    expect(askScopeProblem(manifest, { domain: 'uncategorized' })).toBeUndefined();
    expect(askScopeProblem(manifest, { surface: 'block-studio', task: 'edit_block', domain: 'uncategorized', blockPath: 'blocks/net_revenue.dql' })).toBeUndefined();
    // A saved query's domain that was renamed, or dropped when the database was read again: answer across every domain.
    expect(askScopeProblem(manifest, { surface: 'block-studio', task: 'edit_block', domain: 'finance' })).toBeUndefined();
    // A scope the person pinned on Home still stops with the message.
    expect(askScopeProblem(manifest, { surface: 'home', domain: 'finance' })).toMatch(/no longer exists/);
    expect(askScopeProblem(manifest, { surface: 'block-studio', domain: 'commerce', modelAreaId: 'commerce::model_area::gone' })).toMatch(/subject area that no longer exists/);
  });
});
