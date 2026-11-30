import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { themes } from '../../../themes/notebook-theme';
import { renderInlineMarkdown } from '../../cells/MarkdownCellEditor';
import { studioTextTileLines } from './text-tile-lines';

/**
 * Bug 15 (Power BI run 2, 30 Nov 2026): a text tile's `**bold**` showed literally in Studio's Edit and Preview,
 * though the panel says "Safe Markdown only". The canvas and the AI proposal now draw each line's Markdown.
 */
describe('Studio text tiles draw their Markdown', () => {
  it('shows bold as bold in each line', () => {
    const lines = studioTextTileLines('**How this report counts revenue**\n\nNet revenue = extended price × (1 − discount), before tax.');
    const html = renderToStaticMarkup(<>{lines.map((line, index) => <p key={index}>{renderInlineMarkdown(line.text, themes.paper)}</p>)}</>);
    expect(html).toContain('<strong>How this report counts revenue</strong>');
    expect(html).not.toContain('**');
  });

  it('is how the canvas and the proposal preview draw a text tile', () => {
    const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf-8');
    for (const source of [read('../AppStudioV2.tsx'), read('./ProposedTile.tsx')]) {
      expect(source).toMatch(/studioTextTileLines\(tile\.text\.markdown\)\.map\([^\n]*renderInlineMarkdown\(line\.text/);
    }
  });
});
