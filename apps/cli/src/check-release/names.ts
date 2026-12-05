/**
 * Which tile an export is of, by name (check release, item 3). The form's
 * worksheet or visual name is tried first, then the file's own name, each with
 * case, spaces and punctuation set aside, and the words a download adds
 * (`_crosstab`, ` (1)`, `data`) dropped. Never by order or by a near guess: an
 * export that names no tile, or two, is said and not compared.
 */

export interface TileName {
  name: string;
  path: string;
}

export interface ExportToMatch {
  /** The file's name as uploaded. */
  fileName: string;
  /** The worksheet or visual the form names. */
  sheet?: string;
}

export type ExportMatch =
  | { tile: TileName; by: 'sheet' | 'file name' }
  | { problem: string };

/** `Revenue by Region` and `revenue_by_region (1).csv` read the same. */
export function plainName(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\.(?:csv|tsv|txt|xlsx)$/i, '')
    .replace(/\s*\(\d+\)$/, '')
    .replace(/[\s_-]*(?:crosstab|cross tab|summary data|full data|data|export)$/i, '')
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

export function matchExportToTile(file: ExportToMatch, tiles: TileName[]): ExportMatch {
  const tried: Array<{ by: 'sheet' | 'file name'; key: string }> = [];
  if (file.sheet?.trim()) tried.push({ by: 'sheet', key: plainName(file.sheet) });
  tried.push({ by: 'file name', key: plainName(file.fileName) });
  for (const attempt of tried) {
    if (!attempt.key) continue;
    const found = tiles.filter((tile) => plainName(tile.name) === attempt.key);
    if (found.length === 1) return { tile: found[0]!, by: attempt.by };
    if (found.length > 1) {
      return { problem: `${found.length} tiles are named like ${attempt.by === 'sheet' ? `the ${attempt.by} "${file.sheet}"` : `the file ${file.fileName}`} (${found.map((tile) => tile.name).join(', ')}). Rename one tile so each name is its own.` };
    }
  }
  const named = file.sheet?.trim() ? `"${file.sheet!.trim()}" or the file name ${file.fileName}` : `the file name ${file.fileName}`;
  return { problem: `No tile is named like ${named}. Name the ${file.sheet ? 'worksheet or visual' : 'export'} as its tile is named.` };
}

/**
 * Each export's tile, and a problem for every file that names none, names
 * two, or names a tile another file in the same batch also names.
 */
export function matchExportsToTiles<T extends ExportToMatch>(files: T[], tiles: TileName[]): Array<{ file: T; match: ExportMatch }> {
  const matched = files.map((file) => ({ file, match: matchExportToTile(file, tiles) }));
  const byTile = new Map<string, number>();
  for (const item of matched) if ('tile' in item.match) byTile.set(item.match.tile.path, (byTile.get(item.match.tile.path) ?? 0) + 1);
  return matched.map((item) => {
    if (!('tile' in item.match) || (byTile.get(item.match.tile.path) ?? 0) < 2) return item;
    const others = matched.filter((other) => other !== item && 'tile' in other.match && other.match.tile.path === (item.match as { tile: TileName }).tile.path).map((other) => other.file.fileName);
    return { file: item.file, match: { problem: `${others.join(', ')} ${others.length === 1 ? 'is' : 'are'} also an export of ${item.match.tile.name}. Compare one export per tile at a time.` } };
  });
}
