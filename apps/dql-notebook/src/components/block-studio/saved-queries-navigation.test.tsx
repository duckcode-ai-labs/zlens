import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { BackToSavedQueriesButton } from './BlockStudio';
import { SavedQueryListRow, type SavedQueryRow } from './SavedQueriesHome';
import { themes } from '../../themes/notebook-theme';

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

/**
 * Power BI runs 2 and 3: the title of a row in Saved queries did not open the query (only Review or Open did),
 * and the saved query page's way back could not be clicked by name: it was one of three buttons called
 * "Saved queries".
 */
type Clickable = ReactElement<{ onClick?: () => void; children?: ReactNode; 'data-testid'?: string; 'aria-label'?: string }>;

function byTestId(node: ReactNode, id: string): Clickable | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = byTestId(child, id);
      if (found) return found;
    }
    return undefined;
  }
  if (!isValidElement(node)) return undefined;
  const props = node.props as { 'data-testid'?: string; children?: ReactNode };
  if (props['data-testid'] === id) return node as Clickable;
  return byTestId(props.children, id);
}

const row: SavedQueryRow = {
  key: 'query:blocks/net-revenue-by-nation-1997/net-revenue-by-nation-1997.dql',
  kind: 'query',
  name: 'Net revenue by nation, 1997',
  source: 'From Power BI · net-revenue-by-nation-1997.pbix',
  askedTimes: 0,
  state: 'Draft',
  path: 'blocks/net-revenue-by-nation-1997/net-revenue-by-nation-1997.dql',
};

describe('a row in Saved queries', () => {
  it('opens its query from its title, as from its Review button', () => {
    const onOpen = vi.fn();
    const tree = SavedQueryListRow({ row, first: true, actionLabel: 'Review', onOpen, buttonStyle: {}, t: themes.paper });
    const title = byTestId(tree, 'saved-query-row-title');
    expect(title?.type).toBe('button');
    expect(title?.props.children).toBe('Net revenue by nation, 1997');
    title?.props.onClick?.();
    expect(onOpen).toHaveBeenCalledWith(row);
    // The button stays.
    const html = renderToStaticMarkup(tree);
    expect(html).toMatch(/<button[^>]*>Review<\/button>/);
    expect(html.match(/<button/g)).toHaveLength(2);
  });

  it('keeps a metric draft with no import closed, title and button alike', () => {
    const html = renderToStaticMarkup(SavedQueryListRow({ row: { ...row, kind: 'metric', importId: undefined }, first: false, actionLabel: 'Review', onOpen: () => {}, buttonStyle: {}, t: themes.paper }));
    expect(html.match(/<button[^>]*disabled=""/g)).toHaveLength(2);
  });
});

describe("the saved query page's way back", () => {
  it('is one button named "Back to Saved queries" that goes back', () => {
    const onClick = vi.fn();
    const tree = BackToSavedQueriesButton({ onClick, t: themes.paper }) as Clickable;
    expect(tree.type).toBe('button');
    expect(tree.props['aria-label']).toBe('Back to Saved queries');
    tree.props.onClick?.();
    expect(onClick).toHaveBeenCalledTimes(1);
    const html = renderToStaticMarkup(tree);
    // It still reads "Saved queries", inside the name it is found by.
    expect(textOf(html).trim()).toBe('Saved queries');
    expect(html.match(/aria-label="Back to Saved queries"/g)).toHaveLength(1);
  });
});
