import { answerShortName, type AnswerShape } from '../block-studio/saved-query-review';

export type BlockStatus =
  | 'draft'
  | 'review'
  | 'certified'
  | 'deprecated'
  | 'pending_recertification'
  | 'proposed';

export interface BlockEntry {
  name: string;
  domain: string;
  status: BlockStatus | string;
  owner: string | null;
  tags: string[];
  path: string;
  lastModified: string;
  description: string;
  llmContext?: string | null;
  /**
   * `private` lives under `.dql/local/` and is invisible to git until it is
   * published. Not to be confused with the tracked `_drafts/` folder, which
   * holds unpublished edits to a certified block.
   */
  visibility?: 'private' | 'shared';
  /** Retired blocks: the block named as the replacement, as written in source. */
  replacedBy?: string;
  /** Retired blocks: retirement date, YYYY-MM-DD. */
  deprecatedOn?: string;
  /** The active block replacedBy resolves to; null when it names no block. */
  replacement?: { name: string; path: string } | null;
  /** Certified on the branch being served: under a host that certifies through review, not reviewed yet. */
  certificationProposed?: boolean;
  /** An automatic Ask draft nobody changed. Pickers leave it out; "Clear drafts" removes it. */
  automaticDraft?: boolean;
  /** The question Ask answered, on one saved from Ask. */
  sourceQuestion?: string;
  /** How often Ask counted it asked, on a draft Ask kept on its own before 2026-11-27. */
  askedTimes?: number;
  /** The file an import read it from: `tableau-workbook`, `powerbi-project`, or SQL. */
  importedFrom?: { kind: string; path?: string };
  /**
   * The ZLens app for Snowflake: the keep-right check holds this certified answer (its logic broke). Its status is
   * then pending_recertification; Saved queries lists it under Certified as held.
   */
  keepRightHold?: { reason: string; foundAt?: string; version?: number };
  /** The ZLens app for Snowflake: a certified saved query's certified version and who approved it. */
  certification?: { version?: number; approver?: string };
}

/** A retired saved query: deprecated, or replaced by another. Saved queries lists it under Deprecated. */
export function isRetiredBlock(block: Pick<BlockEntry, 'status' | 'replacedBy' | 'deprecatedOn'>): boolean {
  return Boolean(block.replacedBy) || Boolean(block.deprecatedOn) || block.status === 'deprecated';
}

/**
 * The app for Snowflake: a certified answer the keep-right check holds. Saved queries lists it under Certified, as
 * held, not among the drafts: nobody changed it, its logic broke. Never true elsewhere (no block has a hold).
 */
export function isHeldBlock(block: Pick<BlockEntry, 'status' | 'keepRightHold'>): boolean {
  return Boolean(block.keepRightHold) && block.status === 'pending_recertification';
}

/**
 * The saved queries a picker offers: every one but the drafts Ask saved on
 * its own (new-user test: a "Saved query" cell offered 29 of them, named
 * like "about_2009"). Those stay in Saved queries → Drafts for review.
 */
export function pickableBlocks<T extends { automaticDraft?: boolean }>(blocks: T[]): T[] {
  return blocks.filter((block) => !block.automaticDraft);
}

export const STATUS_COLORS: Record<string, string> = {
  draft: '#8b949e',
  review: '#d29922',
  certified: '#3fb950',
  deprecated: '#f85149',
  pending_recertification: '#db6d28',
  proposed: '#d29922',
};

/** A saved query's name from its file path: `blocks/_drafts/how_many_teams.dql` → `how_many_teams`. */
export function draftNameFromPath(path: string): string {
  return (path.split('/').pop() ?? path).replace(/\.dql$/, '');
}

/** Small words a cut name should not end on: "… revenue in the" reads as unfinished. */
const TRAILING_SMALL_WORDS = new Set(['a', 'an', 'and', 'as', 'at', 'by', 'for', 'from', 'in', 'into', 'of', 'on', 'or', 'per', 'the', 'to', 'vs', 'with']);

/**
 * A saved answer's default name: the question as a short title, at most `max` characters and cut only between
 * words. "Which nations had the most net revenue in 1997?" → "Which nations had the most net revenue in 1997".
 * It was the question in snake case (`which_nations_had_the_most_net_revenue_in_1997`), long and hard to read
 * (Power BI run 2, bug 9).
 */
export function savedQueryNameFromQuestion(question: string, max = 60): string {
  const words = question.replace(/[?!.;:,\s]+$/u, '').trim().split(/\s+/).filter(Boolean);
  let name = '';
  for (const word of words) {
    const next = name ? `${name} ${word}` : word;
    if (next.length > max) break;
    name = next;
  }
  if (!name && words[0]) name = words[0].slice(0, max);
  if (name.length < words.join(' ').length) {
    // Cut: end on a word that carries meaning, without a dangling comma.
    const kept = name.split(' ');
    while (kept.length > 1 && TRAILING_SMALL_WORDS.has(kept[kept.length - 1]!.toLowerCase().replace(/[^a-z]/g, ''))) kept.pop();
    name = kept.join(' ').replace(/[,;:\-]+$/, '');
  }
  name = name.trim();
  return name ? `${name.charAt(0).toUpperCase()}${name.slice(1)}` : 'Saved answer';
}

/**
 * The name Save as saved query offers for an Ask answer: the answer's own name when it reads as one
 * ("Net revenue by nation"), else a short name from what it works out ("Net revenue by nation, 1997 (order
 * year)", V18 p8), else its question as a short title. A name written for code
 * (`ai_answer_net_revenue_by_nation_1997`) is never the default.
 */
export function askSaveDefaultName(question: string, artifactName?: string, shape?: AnswerShape): string {
  const named = artifactName?.trim();
  if (named && /\s/.test(named) && named.length <= 60) return named;
  const short = shape ? answerShortName(shape) : null;
  if (short) return short;
  if (question.trim()) return savedQueryNameFromQuestion(question);
  return named ? savedQueryNameFromQuestion(named.replace(/[_-]+/g, ' ')) : 'Saved answer';
}
