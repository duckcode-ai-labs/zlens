/**
 * A text tile's words as the editor canvas shows them: a markdown heading is
 * its own bold line, never run into the sentence after it ("Sales Manager
 * Overview Monitor current…"). Each line's bold, italic and links are drawn
 * by the canvas (bug 15: `**bold**` showed literally in Edit and Preview).
 */
export function studioTextTileLines(markdown: string): Array<{ text: string; heading: boolean }> {
  return markdown.split(/\n\s*\n|\n(?=#)/).flatMap((block) => {
    const text = block.replace(/\s*\n\s*/g, ' ').trim();
    if (!text) return [];
    const heading = /^#{1,6}\s+/.test(text);
    return [{ text: text.replace(/^#{1,6}\s+/, ''), heading }];
  });
}
