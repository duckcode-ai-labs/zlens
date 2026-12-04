import { randomBytes } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assessMigrationFolder, type MigrationAssessment } from '../migrate-assess.js';

/**
 * The readiness report inside the app (check release, item 7): the same
 * assessment `zlens migrate assess` makes, run on uploaded Tableau and Power
 * BI files. The files are written to a private folder for the length of the
 * read and removed afterwards; nothing runs against a database, no AI is asked,
 * and nothing is imported.
 */

export const READINESS_FILE = /\.(?:twb|twbx|pbix|pbit)$/i;
/** A workbook's XML or a report's layout is a few MB; extracts make a package large, and are never read. */
export const MAX_READINESS_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_READINESS_FILES = 20;

export interface ReadinessUpload {
  name: string;
  bytes: Buffer;
}

export interface ReadinessFileSummary {
  file: string;
  tool: 'tableau' | 'powerbi';
  /** Saved query drafts an import would make (Custom SQL, native queries). */
  queries: number;
  calculations: number;
  worksheets: Array<{ name: string; kind: 'worksheet' | 'dashboard' | 'page'; marks: string[] }>;
  dataSources: Array<{ name: string; database?: string }>;
}

export interface ReadinessReport {
  readAt: string;
  files: ReadinessFileSummary[];
  counts: {
    files: number;
    worksheets: number;
    dashboards: number;
    queries: number;
    calculations: number;
    becomeMetricDrafts: number;
    leftOut: number;
    advanced: number;
    rowRules: number;
    tablesWithoutSql: number;
  };
  /** Each calculation that does not become a metric draft, with why. */
  leftOut: Array<{ file: string; name: string; kind: string; reason: string }>;
  /** Calculations that filter by who is viewing (USERNAME, ISMEMBEROF): row rules, not metrics. */
  rowRules: Array<{ name: string; formula: string }>;
  databases: MigrationAssessment['databases'];
  /** Files ZLens could not read, or refused. */
  notRead: Array<{ file: string; reason: string }>;
}

/** A name safe to write: the base name only, with anything odd replaced. */
function safeName(name: string, index: number): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  const cleaned = base.replace(/[^A-Za-z0-9 ._()-]+/g, '_').replace(/^\.+/, '').slice(0, 120);
  return READINESS_FILE.test(cleaned) ? cleaned : `file-${index + 1}${/\.[a-z]+$/i.exec(base)?.[0]?.toLowerCase() ?? ''}`;
}

const ROW_RULE = /\b(?:USERNAME|USERDOMAIN|FULLNAME|ISMEMBEROF|ISUSERNAME|ISFULLNAME|USERATTRIBUTE\w*|USERPRINCIPALNAME|USEROBJECTID|CUSTOMDATA)\s*\(/i;

export function readinessReport(projectRoot: string, uploads: ReadinessUpload[], now: Date = new Date()): ReadinessReport {
  const notRead: ReadinessReport['notRead'] = [];
  const accepted: Array<{ name: string; bytes: Buffer }> = [];
  const seen = new Set<string>();
  uploads.forEach((upload, index) => {
    if (!READINESS_FILE.test(upload.name)) {
      notRead.push({ file: upload.name, reason: 'Only Tableau workbooks (.twb, .twbx) and Power BI files (.pbix, .pbit) are read here.' });
      return;
    }
    if (upload.bytes.length > MAX_READINESS_FILE_BYTES) {
      notRead.push({ file: upload.name, reason: `It is larger than ${MAX_READINESS_FILE_BYTES / 1024 / 1024} MB. Save a copy without its extract and upload that.` });
      return;
    }
    let name = safeName(upload.name, index);
    for (let copy = 2; seen.has(name.toLowerCase()); copy += 1) name = name.replace(/(\.[a-z]+)$/i, ` (${copy})$1`);
    seen.add(name.toLowerCase());
    accepted.push({ name, bytes: upload.bytes });
  });
  const empty: ReadinessReport = {
    readAt: now.toISOString(),
    files: [],
    counts: { files: 0, worksheets: 0, dashboards: 0, queries: 0, calculations: 0, becomeMetricDrafts: 0, leftOut: 0, advanced: 0, rowRules: 0, tablesWithoutSql: 0 },
    leftOut: [],
    rowRules: [],
    databases: [],
    notRead,
  };
  if (!accepted.length) return empty;
  const folder = join(projectRoot, '.dql', 'local', 'private', 'readiness', `r_${randomBytes(8).toString('hex')}`);
  mkdirSync(folder, { recursive: true });
  try {
    for (const file of accepted) writeFileSync(join(folder, file.name), file.bytes);
    const assessment = assessMigrationFolder(folder, { cwd: folder, now });
    const files: ReadinessFileSummary[] = assessment.files
      .filter((file) => file.tool !== 'sql')
      .map((file) => ({
        file: file.path,
        tool: file.tool as 'tableau' | 'powerbi',
        queries: file.queries,
        calculations: file.calculations,
        worksheets: file.pages.map((page) => ({ name: page.name, kind: pageKind(page.kind), marks: page.visuals })),
        dataSources: file.dataSources,
      }));
    const rowRules = assessment.calculations
      .filter((calculation) => ROW_RULE.test(calculation.formula))
      .map((calculation) => ({ name: calculation.name, formula: calculation.formula }));
    const leftOut = assessment.calculations
      .filter((calculation) => calculation.asMetric !== 'drafted' && calculation.asMetric !== 'reused')
      .map((calculation) => ({
        file: calculation.sourcePath,
        name: calculation.name,
        kind: calculation.kind,
        reason: calculation.metricReason || calculation.reason || 'It does not become a metric draft.',
      }));
    for (const item of assessment.leftOut) notRead.push({ file: item.sourcePath, reason: item.reason });
    return {
      readAt: assessment.readAt,
      files,
      counts: {
        files: files.length,
        worksheets: files.reduce((sum, file) => sum + file.worksheets.filter((page) => page.kind !== 'dashboard').length, 0),
        dashboards: files.reduce((sum, file) => sum + file.worksheets.filter((page) => page.kind === 'dashboard').length, 0),
        queries: assessment.queries.drafts,
        calculations: assessment.calculations.length,
        becomeMetricDrafts: assessment.calculations.filter((calculation) => calculation.asMetric === 'drafted' || calculation.asMetric === 'reused').length,
        leftOut: leftOut.length,
        advanced: assessment.calculations.filter((calculation) => calculation.kind === 'advanced').length,
        rowRules: rowRules.length,
        tablesWithoutSql: assessment.tablesWithoutSql,
      },
      leftOut,
      rowRules,
      databases: assessment.databases,
      notRead,
    };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

function pageKind(kind: string | undefined): 'worksheet' | 'dashboard' | 'page' {
  return kind === 'dashboard' ? 'dashboard' : kind === 'worksheet' ? 'worksheet' : 'page';
}
