import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { themes } from '../../themes/notebook-theme';
import { renderMarkdown } from './MarkdownCellEditor';

const html = (text: string) => renderToStaticMarkup(<>{renderMarkdown(text, themes.paper)}</>);

describe('renderMarkdown', () => {
  it('renders **bold** as bold, with no stray asterisks', () => {
    const markup = html('ZLens is written in DQL (**Domain Query Language**), its query language.');
    expect(markup).toContain('<strong>Domain Query Language</strong>');
    expect(markup).not.toContain('<em>');
    expect(markup).not.toContain('*');
  });

  it('keeps *italic* and ***bold italic*** distinct from bold', () => {
    const markup = html('**Core path:** source *data* and ***both***.');
    expect(markup).toContain('<strong>Core path:</strong>');
    expect(markup).toContain('<em>data</em>');
    expect(markup).toContain('font-style:italic">both</strong>');
    expect(markup).not.toContain('*');
  });

  it('renders the starter welcome notebook intro without stray asterisks', () => {
    const template = JSON.parse(readFileSync(fileURLToPath(new URL('../../../../../packages/create-dql-app/templates/starter/notebooks/welcome.dqlnb', import.meta.url)), 'utf-8'));
    const intro = template.cells.find((cell: { id: string }) => cell.id === 'intro');
    const markup = html(intro.source);
    expect(markup).toContain('<strong>Domain Query Language</strong>');
    expect(markup).toContain('<strong>Core path:</strong>');
    expect(markup).not.toContain('*');
  });

  it('reads a Power BI text box as Markdown: escapes, _italic_ and only safe links (bug 15, M3)', () => {
    const markup = html('**How this report counts revenue** _net_ of price \\* (1 \\- discount) for item\\_id \\<5\\>');
    expect(markup).toContain('<strong>How this report counts revenue</strong>');
    expect(markup).toContain('<em>net</em>');
    expect(markup).toContain('price * (1 - discount) for item_id &lt;5&gt;');
    expect(markup).not.toContain('\\');
    // snake_case words stay words.
    expect(html('ship_year and order_year')).not.toContain('<em>');
    expect(html('[Source](https://example.com/tpch)')).toContain('href="https://example.com/tpch"');
    const unsafe = html('[a link](javascript:alert(1))');
    expect(unsafe).not.toContain('href');
    expect(unsafe).toContain('a link');
  });
});
