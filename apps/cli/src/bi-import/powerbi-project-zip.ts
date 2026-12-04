import { extractPowerBiModel, readPowerBiModelJson, readPowerBiReportDefinition, readPowerBiReportLayout, readPowerBiTmdl, type PowerBiModel } from './powerbi.js';
import { joinReportToModel } from './powerbi-join.js';
import { liveConnection, questionWords, readPowerBiLayoutQuestions, readPowerBiReportQuestions, reportQuestionPath, thinReportReason } from './powerbi-report.js';
import type { BiReadOptions } from './powerbi-whole-report.js';
import type { BiReport, BiReportPage, ExtractedBiFile } from './types.js';
import { decodeModelText, listZipEntries, readZipEntry, type ZipEntry } from './zip.js';

/**
 * Power BI projects (PBIP) packed in a .zip, as a repository download or a
 * zipped project folder is: each `<name>.SemanticModel` (TMDL under
 * `definition/`, or `model.bim`) and each `<name>.Report` (PBIR under
 * `definition/`, or the older `report.json`), paired by the report's
 * `definition.pbir`. A report that points at a published model
 * (`byConnection`) is named as having none of its own. Whole-report import
 * only (the `powerBiWholeReport` switch).
 *
 * Each model is read once, as its own part; each report is a part of its own
 * with its visuals, so a model two reports share gives its queries and
 * measures once.
 */

export interface BiFilePart {
  /** `<zip>/<folder>`: where its drafts and left-out entries say they came from. */
  displayPath: string;
  extracted: ExtractedBiFile;
  /** A report part: its model, read, when the project has it. */
  model?: PowerBiModel;
}

/** A project zip holds a few thousand files at most; more is not one. */
const MAX_ENTRIES = 50_000;

interface ProjectFolder {
  /** The folder's path in the zip, with its trailing slash: `src/Sales.Report/`. */
  prefix: string;
  /** `Sales.Report`. */
  name: string;
  entries: ZipEntry[];
}

function folders(entries: ZipEntry[], suffix: RegExp): ProjectFolder[] {
  const found = new Map<string, ProjectFolder>();
  for (const entry of entries) {
    const path = entry.name.replace(/\\/g, '/');
    // A project's local cache (.pbi) is not its definition.
    if (/(?:^|\/)\.pbi\//.test(path)) continue;
    const match = new RegExp(`^(.*?)([^/]+${suffix.source})/`, 'i').exec(path);
    if (!match) continue;
    const prefix = `${match[1]}${match[2]}/`;
    const folder = found.get(prefix) ?? { prefix, name: match[2]!, entries: [] };
    folder.entries.push(entry);
    found.set(prefix, folder);
  }
  return [...found.values()].sort((a, b) => a.prefix.localeCompare(b.prefix));
}

function relative(folder: ProjectFolder, entry: ZipEntry): string {
  return entry.name.replace(/\\/g, '/').slice(folder.prefix.length);
}

/** A model folder's model: its TMDL, else its model.bim. */
function readModelFolder(zip: Buffer, folder: ProjectFolder): PowerBiModel | undefined {
  const tmdl = folder.entries.filter((entry) => /^definition\/(?:tables\/[^/]+|roles\/[^/]+|relationships|expressions|model)\.tmdl$/i.test(relative(folder, entry)));
  if (tmdl.length) return readPowerBiTmdl(tmdl.map((entry) => ({ path: entry.name, text: decodeModelText(readZipEntry(zip, entry)) })));
  const bim = folder.entries.find((entry) => /^model\.bim$/i.test(relative(folder, entry)));
  return bim ? readPowerBiModelJson(decodeModelText(readZipEntry(zip, bim))) : undefined;
}

/** A report folder's visuals and pages: PBIR, else the older report.json. */
function readReportFolder(zip: Buffer, folder: ProjectFolder): { report: BiReport; pages: BiReportPage[] } | undefined {
  const definition = folder.entries
    .filter((entry) => /^definition\/.+\.json$/i.test(relative(folder, entry)))
    .map((entry) => ({ path: relative(folder, entry), text: decodeModelText(readZipEntry(zip, entry)) }));
  if (definition.length) return { report: readPowerBiReportQuestions(definition, { fields: true }), pages: readPowerBiReportDefinition(definition) };
  const legacy = folder.entries.find((entry) => /^report\.json$/i.test(relative(folder, entry)));
  if (!legacy) return undefined;
  const text = decodeModelText(readZipEntry(zip, legacy));
  return { report: readPowerBiLayoutQuestions(text, { fields: true }), pages: readPowerBiReportLayout(text) };
}

/** The model folder a report's `definition.pbir` points at with `byPath` (`../Sales.SemanticModel`). */
function modelPathOf(pbir: string): string | undefined {
  try {
    const path = (JSON.parse(pbir) as { datasetReference?: { byPath?: { path?: string } } }).datasetReference?.byPath?.path;
    return typeof path === 'string' && path.trim() ? path.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** `path` from the report folder its definition.pbir is in: `../Sales.SemanticModel` is the report's sibling. */
function resolveFolder(from: string, path: string): string {
  const parts = from.replace(/\/$/, '').split('/').filter(Boolean);
  for (const part of path.replace(/\\/g, '/').split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return `${parts.join('/')}/`.replace(/^\//, '');
}

/** The parts of a project zip; a zip with no Power BI project in it gives one left-out entry. */
export function readPowerBiProjectZip(zip: Buffer, displayPath: string, options: BiReadOptions = {}): BiFilePart[] {
  const fileName = displayPath.split('/').pop() ?? displayPath;
  const leftOut = (reason: string): BiFilePart[] => [{ displayPath, extracted: { sources: [], skipped: [{ sourcePath: displayPath, kind: 'unreadable', reason, sql: fileName }] } }];
  let entries: ZipEntry[];
  try {
    entries = listZipEntries(zip);
  } catch (error) {
    return leftOut(`ZLens could not read this zip: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (entries.length > MAX_ENTRIES) return leftOut(`This zip holds ${entries.length} files, more than a Power BI project has.`);
  const models = folders(entries, /\.(?:SemanticModel|Dataset)/);
  const reports = folders(entries, /\.Report/);
  if (!models.length && !reports.length) return leftOut('This zip holds no Power BI project: no <name>.SemanticModel or <name>.Report folder.');

  const parts: BiFilePart[] = [];
  const read = new Map<string, PowerBiModel | undefined>();
  const extractedModels = new Map<string, ExtractedBiFile>();
  for (const folder of models) {
    const shown = `${displayPath}/${folder.name}`;
    try {
      const model = readModelFolder(zip, folder);
      read.set(folder.prefix.toLowerCase(), model);
      if (!model) {
        parts.push({ displayPath: shown, extracted: { sources: [], skipped: [{ sourcePath: shown, kind: 'unreadable', reason: 'This model folder has no TMDL definition and no model.bim.', sql: folder.name }] } });
        continue;
      }
      const extracted = extractPowerBiModel(model, shown, options);
      extractedModels.set(folder.prefix.toLowerCase(), extracted);
      parts.push({ displayPath: shown, extracted, model });
    } catch (error) {
      read.set(folder.prefix.toLowerCase(), undefined);
      parts.push({ displayPath: shown, extracted: { sources: [], skipped: [{ sourcePath: shown, kind: 'unreadable', reason: `ZLens could not read this model: ${error instanceof Error ? error.message : String(error)}`, sql: folder.name }] } });
    }
  }
  for (const folder of reports) {
    const shown = `${displayPath}/${folder.name}`;
    const skipped: ExtractedBiFile['skipped'] = [];
    const pbirEntry = folder.entries.find((entry) => /^definition\.pbir$/i.test(relative(folder, entry)));
    const pbir = pbirEntry ? decodeModelText(readZipEntry(zip, pbirEntry)) : '';
    const modelPath = pbir ? modelPathOf(pbir) : undefined;
    const modelPrefix = modelPath ? resolveFolder(folder.prefix, modelPath).toLowerCase() : undefined;
    const model = modelPrefix ? read.get(modelPrefix) : undefined;
    const connection = pbir && !modelPath ? liveConnection(pbir) : undefined;
    if (connection) skipped.push({ sourcePath: shown, kind: 'unreadable', reason: thinReportReason(connection), sql: `${folder.name} (live connection)` });
    else if (modelPath && !read.has(modelPrefix!)) {
      skipped.push({ sourcePath: shown, kind: 'unreadable', reason: `Its model (${modelPath}) is not in this zip, so its measures and relationships are not known.`, sql: folder.name });
    }
    let part: ReturnType<typeof readReportFolder>;
    try {
      part = readReportFolder(zip, folder);
    } catch (error) {
      skipped.push({ sourcePath: shown, kind: 'unreadable', reason: `ZLens could not read this report: ${error instanceof Error ? error.message : String(error)}`, sql: folder.name });
    }
    if (!part) {
      if (!skipped.length) skipped.push({ sourcePath: shown, kind: 'unreadable', reason: 'This report folder has no definition/ (PBIR) and no report.json.', sql: folder.name });
      parts.push({ displayPath: shown, extracted: { sources: [], skipped } });
      continue;
    }
    // Its visuals on measures and relationships, joined through the project's model.
    const extractedModel = modelPrefix ? extractedModels.get(modelPrefix) : undefined;
    if (extractedModel) joinReportToModel(part.report, extractedModel);
    for (const item of part.report.questions) {
      if (!item.leftOut) continue;
      item.leftOut = projectLeftOut(item.leftOut, { model: Boolean(model), thin: Boolean(connection) });
      skipped.push({ sourcePath: reportQuestionPath(shown, item), kind: 'visual', reason: item.leftOut, sql: questionWords(item) });
    }
    parts.push({
      displayPath: shown,
      extracted: { sources: [], skipped, inventory: { tool: 'powerbi', dataSources: [], calculations: [], tablesWithoutSql: 0, pages: part.pages }, report: part.report },
      ...(model ? { model } : {}),
    });
  }
  return parts;
}

/** A visual's reason in a project: its model is a folder beside it (or a published model), never a compressed .pbix model. */
function projectLeftOut(reason: string, known: { model: boolean; thin: boolean }): string {
  const where = known.thin ? 'in the published model this report connects to, not in this project' : known.model ? "read from the project's model; ZLens does not draft a visual on them yet" : 'in a model that is not in this zip';
  return reason
    .replace(/A \.pbix keeps its measures in its compressed model, which ZLens does not read yet\./g, `Its measures are ${where}.`)
    .replace(/Joining them needs the report's relationships, which are in its compressed model\./g, `Joining them needs the relationships, which are ${where}.`)
    .replace(/reaches it through a relationship in the report's compressed model, which ZLens does not read yet\./g, `reaches it through a relationship ${where}.`);
}
