import { beforeAll, describe, expect, it, vi } from 'vitest';
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { themes } from '../../themes/notebook-theme';
import type * as PanelModule from './UnifiedAgentRunPanel';

/** The text of rendered markup: tags removed until none are left. */
const textOf = (html: string): string => {
  let text = html;
  let before;
  do {
    before = text;
    text = text.replace(/<[^>]*>/g, '');
  } while (text !== before);
  return text;
};

let certifiedBlockSourceFromRun: typeof PanelModule.certifiedBlockSourceFromRun;
let CertifiedBlockSource: typeof PanelModule.CertifiedBlockSource;
let savedQueryPathForName: typeof PanelModule.savedQueryPathForName;

beforeAll(async () => {
  vi.stubGlobal('window', { location: { origin: 'http://localhost' } });
  const module = await import('./UnifiedAgentRunPanel');
  certifiedBlockSourceFromRun = module.certifiedBlockSourceFromRun;
  CertifiedBlockSource = module.CertifiedBlockSource;
  savedQueryPathForName = module.savedQueryPathForName;
});

function certifiedRun(payload: Record<string, unknown>, trustState = 'certified') {
  return {
    id: 'run-1',
    trustState,
    artifacts: [{ id: 'run-1:answer', kind: 'answer', trustState, payload: { kind: 'certified', certifiedBlockRef: 'block:claims.open_claims_by_region', ...payload } }],
  } as never;
}

function render(run: never): string {
  const source = certifiedBlockSourceFromRun(run);
  return source ? renderToStaticMarkup(createElement(CertifiedBlockSource, { source, t: themes.paper })) : '';
}

describe('a Certified answer names its block and its owner', () => {
  it('shows the block name and the owner the block records', () => {
    const markup = render(certifiedRun({ certifiedBlockOwner: 'maria@harbor.example' }));
    expect(markup).toContain('open_claims_by_region');
    expect(markup).toContain('Owner:');
    expect(markup).toContain('maria@harbor.example');
    expect(markup).not.toContain('not set');
  });

  it('says "not set" instead of leaving the owner blank', () => {
    const markup = render(certifiedRun({}));
    expect(markup).toContain('open_claims_by_region');
    expect(markup).toContain('Owner:');
    expect(markup).toContain('not set');
    expect(markup.replace(/<[^>]+>/g, '')).toContain('Owner: not set');
  });

  it('treats a whitespace-only owner as not set', () => {
    expect(certifiedBlockSourceFromRun(certifiedRun({ certifiedBlockOwner: '   ' }))).toEqual({ name: 'open_claims_by_region', owner: null });
  });

  it('names no block for an answer that is not certified', () => {
    expect(certifiedBlockSourceFromRun(certifiedRun({ certifiedBlockOwner: 'maria@harbor.example' }, 'governed'))).toBeUndefined();
  });
});

/** The first element in a rendered tree with this test id. */
function byTestId(node: ReactNode, id: string): ReactElement<{ onClick?: () => void; children?: ReactNode }> | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = byTestId(child, id);
      if (found) return found;
    }
    return undefined;
  }
  if (!isValidElement(node)) return undefined;
  const props = node.props as { 'data-testid'?: string; children?: ReactNode };
  if (props['data-testid'] === id) return node as ReactElement<{ onClick?: () => void; children?: ReactNode }>;
  return byTestId(props.children, id);
}

describe("a Certified answer's saved query opens from its name (Power BI runs 2 and 3)", () => {
  const dqlArtifact = { kind: 'certified_block', name: 'Net revenue by nation, 1997', source: 'block "Net revenue by nation, 1997" {}', sourcePath: 'blocks/net-revenue-by-nation-1997/net-revenue-by-nation-1997.dql', persistence: 'saved', trustState: 'certified' };

  it("knows the saved query's file from the certified DQL the answer ran", () => {
    expect(certifiedBlockSourceFromRun(certifiedRun({ certifiedBlockOwner: 'DATA_LEAD', dqlArtifact }))).toEqual({
      name: 'Net revenue by nation, 1997',
      owner: 'DATA_LEAD',
      path: 'blocks/net-revenue-by-nation-1997/net-revenue-by-nation-1997.dql',
    });
  });

  it('is a button that opens it; with nothing to open it with, plain text as before', () => {
    const onOpen = vi.fn();
    const source = certifiedBlockSourceFromRun(certifiedRun({ certifiedBlockOwner: 'DATA_LEAD', dqlArtifact }))!;
    const tree = CertifiedBlockSource({ source, t: themes.paper, onOpen });
    const link = byTestId(tree, 'certified-answer-source');
    expect(link?.type).toBe('button');
    expect(link?.props.children).toBe('Net revenue by nation, 1997');
    link?.props.onClick?.();
    expect(onOpen).toHaveBeenCalledTimes(1);
    const markup = renderToStaticMarkup(tree);
    expect(textOf(markup)).toBe('from Net revenue by nation, 1997 · Owner: DATA_LEAD');
    expect(markup).toContain('title="Open the saved query Net revenue by nation, 1997"');
    expect(renderToStaticMarkup(createElement(CertifiedBlockSource, { source, t: themes.paper }))).not.toContain('<button');
  });

  it("finds the file of an answer that did not record it by the saved query's name, the certified one first", () => {
    const blocks = [
      { name: 'Net revenue by nation, 1997', path: 'blocks/_drafts/net-revenue.dql', status: 'draft' },
      { name: 'Net revenue by nation, 1997', path: 'blocks/finance/net-revenue.dql', status: 'certified' },
      { name: 'Other', path: 'blocks/other.dql', status: 'draft' },
    ];
    expect(savedQueryPathForName(blocks, 'Net revenue by nation, 1997')).toBe('blocks/finance/net-revenue.dql');
    expect(savedQueryPathForName(blocks, 'other')).toBe('blocks/other.dql');
    expect(savedQueryPathForName(blocks, 'Missing')).toBeUndefined();
  });
});
