import { readFileSync } from 'node:fs';
import { extractPowerBiModelJson, extractPowerBiTemplate, extractPowerBiTmdl } from './powerbi.js';
import { extractPowerBiReportFile } from './powerbi-report.js';
import { readPowerBiProjectZip, type BiFilePart } from './powerbi-project-zip.js';
import type { BiReadOptions } from './powerbi-whole-report.js';
import { extractTableauPackagedWorkbook, extractTableauWorkbook } from './tableau.js';
import type { ExtractedBiFile } from './types.js';
import { decodeModelText } from './zip.js';

export type { ExtractedBiFile, ExtractedSqlSource } from './types.js';
export type { BiFilePart } from './powerbi-project-zip.js';
export type { BiReadOptions } from './powerbi-whole-report.js';

/**
 * Import SQL reads BI files as well as .sql: Tableau workbooks (.twb, .twbx)
 * and Power BI templates (.pbit), projects (model.bim, a TMDL folder) and
 * reports (.pbix: its visuals, each a question drafted once its table is
 * matched; its compressed model is not read yet).
 */

/**
 * Files the import reads besides .sql. A .tmdl file is read with the rest of
 * its folder. With the whole-report import, a .zip of Power BI projects too.
 */
export function isBiImportFile(fileName: string, options: BiReadOptions = {}): boolean {
  if (options.powerBiWholeReport && /\.zip$/i.test(fileName)) return true;
  return /\.(?:twb|twbx|pbit|pbix|tmdl)$/i.test(fileName) || /(?:^|[\\/])model\.bim$/i.test(fileName);
}

export function biSourceKind(fileName: string): 'tableau-workbook' | 'powerbi-project' | null {
  if (/\.(?:twb|twbx)$/i.test(fileName)) return 'tableau-workbook';
  if (/\.(?:pbit|pbix|pbip|tmdl|bim)$/i.test(fileName) || /\.SemanticModel$/i.test(fileName)) return 'powerbi-project';
  return null;
}

/** One BI file's queries and what it leaves out. Binary files (.twbx, .pbit) come as bytes. */
export function readBiFile(content: Buffer, displayPath: string, options: BiReadOptions = {}): ExtractedBiFile {
  const lower = displayPath.toLowerCase();
  if (lower.endsWith('.twb')) return extractTableauWorkbook(content.toString('utf8'), displayPath);
  if (lower.endsWith('.twbx')) return extractTableauPackagedWorkbook(content, displayPath);
  if (lower.endsWith('.pbit')) return extractPowerBiTemplate(content, displayPath, options);
  if (lower.endsWith('.pbix')) return extractPowerBiReportFile(content, displayPath, options);
  if (lower.endsWith('model.bim')) return extractPowerBiModelJson(decodeModelText(content), displayPath, options);
  if (lower.endsWith('.tmdl')) return extractPowerBiTmdl([{ path: displayPath, text: decodeModelText(content) }], displayPath, options);
  return { sources: [], skipped: [] };
}

/**
 * A BI file as the parts the import reads one by one: a .zip of Power BI
 * projects (whole-report import only) gives a part per model and per report;
 * any other file is one part.
 */
export function readBiFileParts(content: Buffer, displayPath: string, options: BiReadOptions = {}): BiFilePart[] {
  if (options.powerBiWholeReport && /\.zip$/i.test(displayPath)) return readPowerBiProjectZip(content, displayPath, options);
  return [{ displayPath, extracted: readBiFile(content, displayPath, options) }];
}

/** A PBIP model's TMDL folder (`…/definition`): its tables and shared expressions read together. */
export function readTmdlFolder(files: Array<{ absolutePath: string; displayPath: string }>, folderDisplayPath: string, options: BiReadOptions = {}): ExtractedBiFile {
  return extractPowerBiTmdl(files.map((file) => ({ path: file.displayPath, text: decodeModelText(readFileSync(file.absolutePath)) })), folderDisplayPath, options);
}

/** A BI file that could not be read, as a left-out entry instead of failing the whole import. */
export function unreadableBiFile(displayPath: string, error: unknown): ExtractedBiFile {
  return {
    sources: [],
    skipped: [{
      sourcePath: displayPath,
      kind: 'unreadable',
      reason: `ZLens could not read this file: ${error instanceof Error ? error.message : String(error)}`,
      sql: displayPath.split('/').pop() ?? displayPath,
    }],
  };
}
