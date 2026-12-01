/**
 * The one domain of an imported report's drafts (Migration, M9). Ask routes by
 * domain, so a report should land in a domain the project already has rather
 * than one of its own. Chosen once per import, in this order: the Import
 * screen's Domain field; an existing project domain the drafts' tables or
 * terms fit (here); the AI's domain for the report's first draft, kept to an
 * existing domain of the same name; with no AI model, the report's file name.
 */

/** What a project already has, as far as choosing a report's domain goes. */
export interface ProjectDomains {
  /** Authored domains: the id blocks name as their `domain`, and the source systems the domain declares. */
  domains: Array<{ id: string; name?: string; sourceSystems?: string[] }>;
  /** Saved queries with their domain and the tables they read. */
  blocks: Array<{ domain?: string; tables: string[] }>;
  /** Glossary terms with their domain, name and synonyms. */
  terms: Array<{ domain?: string; name: string; synonyms?: string[] }>;
}

/** What a report's drafts read and say: their tables (`TPCH.TPCH_REVENUE`), and their titles and column names. */
export interface ReportDomainEvidence {
  tables: string[];
  words: string[];
}

export const NO_PROJECT_DOMAINS: ProjectDomains = { domains: [], blocks: [], terms: [] };

/** Loose key for a domain or a name: case, spaces and punctuation do not matter. */
export function domainKey(value: string | undefined): string {
  return (value ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/** A table as `schema.table` and `table`, lower case, without quotes or the database. */
function tableNames(table: string): { bare: string; schema?: string } {
  const parts = table.replace(/["`[\]]/g, '').split('.').map((part) => part.trim().toLowerCase()).filter(Boolean);
  const bare = parts[parts.length - 1] ?? '';
  return parts.length > 1 ? { bare, schema: parts[parts.length - 2] } : { bare };
}

function sameTable(left: string, right: string): boolean {
  const a = tableNames(left);
  const b = tableNames(right);
  return Boolean(a.bare) && a.bare === b.bare && (!a.schema || !b.schema || a.schema === b.schema);
}

/** A source system as a domain declares it (`dbt:orders`, `tpch`), against a table's schema or name. */
function systemCovers(system: string, table: string): boolean {
  const named = system.trim().toLowerCase().replace(/^[a-z0-9_-]+:/, '').replace(/["`[\]]/g, '');
  if (!named) return false;
  const { bare, schema } = tableNames(table);
  return named === bare || named === schema || sameTable(named, table);
}

/** Whether a term's name or a synonym is said, as whole words, in the drafts' words. */
function said(phrase: string, text: string): boolean {
  const words = phrase.trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  return Boolean(words) && ` ${text} `.includes(` ${words} `);
}

/**
 * The existing project domain a report's drafts fit, or undefined: the one
 * whose saved queries or declared source systems cover most of the tables the
 * drafts read, then whose glossary terms the drafts' titles and columns use
 * most. Ties go to the first by id, so the same project and report give the
 * same domain.
 */
export function fittingProjectDomain(project: ProjectDomains, report: ReportDomainEvidence): string | undefined {
  const text = report.words.join(' ').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const tables = Array.from(new Set(report.tables.filter(Boolean)));
  const scored = project.domains.map((domain) => {
    const key = domainKey(domain.id);
    const mine = (value: string | undefined) => {
      const other = domainKey(value);
      return Boolean(other) && (other === key || other === domainKey(domain.name));
    };
    const blockTables = project.blocks.filter((block) => mine(block.domain)).flatMap((block) => block.tables);
    const tableFit = tables.filter((table) => blockTables.some((read) => sameTable(read, table)) || (domain.sourceSystems ?? []).some((system) => systemCovers(system, table))).length;
    const termFit = text ? project.terms.filter((term) => mine(term.domain) && [term.name, ...(term.synonyms ?? [])].some((phrase) => said(phrase, text))).length : 0;
    return { id: domain.id, tableFit, termFit };
  }).filter((domain) => domain.id && (domain.tableFit > 0 || domain.termFit > 0));
  scored.sort((a, b) => b.tableFit - a.tableFit || b.termFit - a.termFit || a.id.localeCompare(b.id));
  return scored[0]?.id;
}

/** The project's own domain for a name the AI gave ("Finance" → `finance`), when it has one. */
export function existingDomainFor(project: ProjectDomains, wanted: string): string | undefined {
  const key = domainKey(wanted);
  if (!key) return undefined;
  return project.domains.find((domain) => domainKey(domain.id) === key || domainKey(domain.name) === key)?.id;
}

/** Domains no saved query is filed under on purpose: the folder of one with none, or an import's fallback. */
const NO_DOMAIN = new Set(['', 'uncategorized', 'imported', 'auto']);

/**
 * The project's domains with those its saved queries name: a domain can exist only as the `domain` of the saved
 * queries filed under it (an import's "revenue", with no domain file). An answer saved from Ask is filed with them
 * (V18 p8: it got "No domain" and a new "uncategorized" folder beside the three "revenue" queries on its table).
 */
export function withSavedQueryDomains(project: ProjectDomains): ProjectDomains {
  const known = new Set(project.domains.flatMap((domain) => [domainKey(domain.id), domainKey(domain.name)]).filter(Boolean));
  const named: ProjectDomains['domains'] = [];
  for (const block of project.blocks) {
    const id = block.domain?.trim() ?? '';
    const key = domainKey(id);
    if (NO_DOMAIN.has(key) || known.has(key)) continue;
    known.add(key);
    named.push({ id });
  }
  return { ...project, domains: [...project.domains, ...named] };
}
