import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { certifiedSourceSha256 } from '@zlens/core';
import { BREAKDOWN_COMPARISON, dayWords, type InvestigationFrameV1, type InvestigationReportV1 } from '@zlens/agent';
import { dump as dumpYaml, load as loadYaml } from 'js-yaml';
import { buildCertificationReceipt, type CertificationReceipt } from './certification-receipt.js';

/**
 * CERTIFY THE RECIPE, SIGN THE FINDING (advanced analytics Phase 1, decision D3). Both versions: nothing calls this
 * unless the server's gate for the new answers is on (`analysisAnswersEnabled`, on unless a test turns it off).
 *
 * - A **breakdown recipe** is what a named person approves: the metric, the dimensions to break it down by, and
 *   what it is compared with. It is a small file with the same certification receipt a saved query keeps (who,
 *   when, through which surface, and a hash of exactly what was approved), so an edit shows "Changed since
 *   certified", as for saved queries.
 * - A **signed finding** is one result a named person reviewed, with the reason in their own words. It is never
 *   written or edited by a language model: the reason comes only from the person's own request.
 *
 * Both live under `semantic-layer/analysis/`, which History keeps, so every approval and signature is a version
 * in History and a row in its log. The semantic layer's own loader reads only its known folders, never this one.
 */
export const ANALYSIS_DIR = 'semantic-layer/analysis';
export const RECIPE_DIR = `${ANALYSIS_DIR}/breakdowns`;
export const FINDING_DIR = `${ANALYSIS_DIR}/findings`;
/** The only comparison a breakdown makes today: the period before, and the same change a year earlier. */
export const BREAKDOWN_COMPARE = BREAKDOWN_COMPARISON;
/** A reason is a few sentences in the person's own words. */
export const MAX_REASON_CHARS = 600;

export interface BreakdownRecipeV1 {
  version: 1;
  kind: 'breakdown_recipe';
  metric: { ref: string; label: string };
  dimensions: Array<{ ref: string; label: string }>;
  /** What the change is compared with; today always BREAKDOWN_COMPARE. An edit to it shows "Changed since certified". */
  compare: string;
}

export type RecipeState = 'certified' | 'changed' | 'uncertified';

export interface RecipeRecord {
  path: string;
  recipe: BreakdownRecipeV1;
  state: RecipeState;
  certification?: CertificationReceipt;
}

export interface SignedFindingV1 {
  version: 1;
  kind: 'signed_finding';
  metric: { ref: string; label: string };
  periods: { current: { start: string; end: string; label: string }; prior: { start: string; end: string; label: string } };
  /** The restrictions the finding was measured under, as stable JSON. */
  filters: string;
  /** The figures the person signed, exact decimals as text. */
  figures: { current: string; prior: string; delta: string };
  /** The finding as ZLens wrote it from the computed facts when it was signed. */
  finding: string;
  /** The reason, in the signer's own words. Never written or edited by a language model. */
  reason?: string;
  signedBy: string;
  signedByName?: string;
  signedAt: string;
  via: 'ask';
  runId: string;
  /** sha256 of everything above but this field: an edit to the file shows. */
  sourceSha256: string;
}

export interface SignedFindingRecord {
  path: string;
  finding: SignedFindingV1;
  /** The file was edited after it was signed. */
  changed: boolean;
}

const slug = (text: string) => text.toLowerCase().replace(/^(?:metric|dimension|column|block):/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'metric';

/** The text a recipe's receipt fingerprints: what was approved, in a fixed order. Labels are words, not the recipe. */
export function recipeSource(recipe: Pick<BreakdownRecipeV1, 'metric' | 'dimensions' | 'compare'>): string {
  return JSON.stringify({ version: 1, kind: 'breakdown_recipe', metric: recipe.metric.ref, dimensions: recipe.dimensions.map((dimension) => dimension.ref), compare: recipe.compare });
}

export function recipePath(metricRef: string): string {
  return `${RECIPE_DIR}/${slug(metricRef)}.yaml`;
}

function writeAtomically(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, text, 'utf-8');
  renameSync(temp, path);
}

function readYaml(path: string): Record<string, unknown> | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const parsed = loadYaml(readFileSync(path, 'utf-8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

const recordOf = (value: unknown): Record<string, unknown> | undefined => (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined);
const text = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
const timestamp = (value: unknown): string | undefined => (value instanceof Date ? value.toISOString() : text(value));

function receiptOf(value: unknown): CertificationReceipt | undefined {
  const record = recordOf(value);
  const certifiedBy = text(record?.certifiedBy);
  const certifiedAt = timestamp(record?.certifiedAt);
  const sourceSha256 = text(record?.sourceSha256);
  if (!record || !certifiedBy || !certifiedAt || !sourceSha256) return undefined;
  return { ...(record as unknown as CertificationReceipt), certifiedBy, certifiedAt, sourceSha256 };
}

/** A recipe's state: certified while its receipt fingerprints exactly what the file says now. */
export function recipeStateOf(recipe: BreakdownRecipeV1, certification: CertificationReceipt | undefined): RecipeState {
  if (!certification) return 'uncertified';
  return certification.sourceSha256 === certifiedSourceSha256(recipeSource(recipe)) ? 'certified' : 'changed';
}

/** A recipe file's text, read leniently: anything that is not a recipe is none. */
export function parseRecipe(textOfFile: string): { recipe: BreakdownRecipeV1; certification?: CertificationReceipt } | undefined {
  let parsed: unknown;
  try { parsed = loadYaml(textOfFile); } catch { return undefined; }
  const record = recordOf(parsed);
  const metric = recordOf(record?.metric);
  if (!record || record.kind !== 'breakdown_recipe' || !text(metric?.ref)) return undefined;
  const dimensions = (Array.isArray(record.dimensions) ? record.dimensions : [])
    .map(recordOf)
    .filter((dimension): dimension is Record<string, unknown> => Boolean(dimension && text(dimension.ref)))
    .map((dimension) => ({ ref: text(dimension.ref)!, label: text(dimension.label) ?? text(dimension.ref)! }));
  const recipe: BreakdownRecipeV1 = {
    version: 1, kind: 'breakdown_recipe',
    metric: { ref: text(metric!.ref)!, label: text(metric!.label) ?? text(metric!.ref)! },
    dimensions,
    compare: typeof record.compare === 'string' ? record.compare : BREAKDOWN_COMPARE,
  };
  const certification = receiptOf(record.certification);
  return { recipe, ...(certification ? { certification } : {}) };
}

/** Whether a file's text is an approved recipe as it stands: History marks such a version certified. */
export function isCertifiedRecipeText(textOfFile: string | null | undefined): boolean {
  if (!textOfFile) return false;
  const parsed = parseRecipe(textOfFile);
  return Boolean(parsed && recipeStateOf(parsed.recipe, parsed.certification) === 'certified');
}

export function readRecipe(projectRoot: string, metricRef: string): RecipeRecord | undefined {
  const path = recipePath(metricRef);
  const absolute = join(projectRoot, path);
  if (!existsSync(absolute)) return undefined;
  const parsed = parseRecipe(readFileSync(absolute, 'utf-8'));
  if (!parsed || parsed.recipe.metric.ref !== metricRef) return undefined;
  return { path, recipe: parsed.recipe, state: recipeStateOf(parsed.recipe, parsed.certification), ...(parsed.certification ? { certification: parsed.certification } : {}) };
}

/** Approve a recipe: the file with its receipt, replacing any earlier one for the metric. */
export function certifyRecipe(projectRoot: string, input: {
  recipe: Omit<BreakdownRecipeV1, 'version' | 'kind' | 'compare'>;
  certifiedBy: string | undefined | null;
  certifiedByName?: string | undefined | null;
  now?: Date;
}): RecipeRecord {
  const recipe: BreakdownRecipeV1 = { version: 1, kind: 'breakdown_recipe', metric: input.recipe.metric, dimensions: input.recipe.dimensions, compare: BREAKDOWN_COMPARE };
  const certification = buildCertificationReceipt({
    source: recipeSource(recipe),
    certifiedBy: input.certifiedBy,
    certifiedByName: input.certifiedByName,
    via: 'ask',
    checks: ['metric', 'dimensions', 'comparison'],
    ...(input.now ? { now: input.now } : {}),
  });
  const path = recipePath(recipe.metric.ref);
  const body = {
    title: `Breakdown recipe: ${recipe.metric.label}`,
    ...recipe,
    status: 'certified',
    certification,
  };
  writeAtomically(join(projectRoot, path), `# A breakdown recipe a person approved in ZLens. Editing it shows "Changed since certified".\n${dumpYaml(body, { lineWidth: 200, noRefs: true })}`);
  return { path, recipe, state: 'certified', certification };
}

/** The restrictions a frame was measured under, as stable JSON. */
export function frameFilters(frame: Pick<InvestigationFrameV1, 'baseFilters'>): string {
  const filters = [...(frame.baseFilters ?? [])].map((filter) => ({ ref: filter.ref, op: filter.op, values: filter.values })).sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
  return JSON.stringify(filters);
}

/** One file per metric, pair of periods and set of restrictions: signing again records a new version of it. */
export function findingPath(frame: Pick<InvestigationFrameV1, 'metric' | 'windows' | 'baseFilters'>): string {
  const filters = frameFilters(frame);
  const restricted = filters === '[]' ? '' : `-${createHash('sha256').update(filters).digest('hex').slice(0, 8)}`;
  return `${FINDING_DIR}/${slug(frame.metric.ref)}-${slug(frame.windows.current.start)}-vs-${slug(frame.windows.prior.start)}${restricted}.yaml`;
}

/** A reason as the person typed it: control characters and surrounding space removed, kept to a few sentences. */
export function cleanReason(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').replace(/[ \t]+/g, ' ').trim();
  return cleaned ? cleaned.slice(0, MAX_REASON_CHARS) : undefined;
}

const findingFingerprint = (finding: Omit<SignedFindingV1, 'sourceSha256'>) => certifiedSourceSha256(JSON.stringify(finding));

/** Sign one finding of an answered investigation, with the reason in the person's own words. */
export function signFinding(projectRoot: string, input: {
  report: InvestigationReportV1;
  runId: string;
  reason?: unknown;
  signedBy: string | undefined | null;
  signedByName?: string | undefined | null;
  now?: Date;
}): SignedFindingRecord {
  const { report } = input;
  const { frame } = report;
  if (report.status !== 'answered' || !report.headline.current || !report.headline.prior || !report.headline.delta) {
    throw new Error('Only a finding that measured both periods can be signed.');
  }
  const reason = cleanReason(input.reason);
  const signedByName = input.signedByName?.replace(/[\r\n]/g, ' ').trim();
  const unsigned: Omit<SignedFindingV1, 'sourceSha256'> = {
    version: 1, kind: 'signed_finding',
    metric: { ref: frame.metric.ref, label: frame.metric.label },
    periods: {
      current: { start: frame.windows.current.start, end: frame.windows.current.end, label: frame.windows.current.label },
      prior: { start: frame.windows.prior.start, end: frame.windows.prior.end, label: frame.windows.prior.label },
    },
    filters: frameFilters(frame),
    figures: { current: report.headline.current.value, prior: report.headline.prior.value, delta: report.headline.delta.value },
    finding: report.headline.text,
    ...(reason ? { reason } : {}),
    signedBy: input.signedBy?.trim() || 'local',
    ...(signedByName && signedByName !== input.signedBy?.trim() ? { signedByName } : {}),
    signedAt: (input.now ?? new Date()).toISOString(),
    via: 'ask',
    runId: input.runId,
  };
  const finding: SignedFindingV1 = { ...unsigned, sourceSha256: findingFingerprint(unsigned) };
  const path = findingPath(frame);
  writeAtomically(join(projectRoot, path), `# A finding a person signed in ZLens. The reason is theirs; ZLens never writes or edits it.\n${dumpYaml({ title: `Signed finding: ${frame.metric.label}, ${frame.windows.current.label}`, ...finding }, { lineWidth: 200, noRefs: true })}`);
  return { path, finding, changed: false };
}

function parseFinding(record: Record<string, unknown>): SignedFindingV1 | undefined {
  const metric = recordOf(record.metric);
  const periods = recordOf(record.periods);
  const current = recordOf(periods?.current);
  const prior = recordOf(periods?.prior);
  const figures = recordOf(record.figures);
  if (record.kind !== 'signed_finding' || !text(metric?.ref) || !current || !prior || !figures || !text(record.signedBy) || !timestamp(record.signedAt)) return undefined;
  const period = (value: Record<string, unknown>) => ({ start: String(value.start ?? ''), end: String(value.end ?? ''), label: String(value.label ?? '') });
  return {
    version: 1, kind: 'signed_finding',
    metric: { ref: text(metric!.ref)!, label: text(metric!.label) ?? text(metric!.ref)! },
    periods: { current: period(current), prior: period(prior) },
    filters: typeof record.filters === 'string' ? record.filters : '[]',
    figures: { current: String(figures.current ?? ''), prior: String(figures.prior ?? ''), delta: String(figures.delta ?? '') },
    finding: typeof record.finding === 'string' ? record.finding : '',
    ...(typeof record.reason === 'string' && record.reason.trim() ? { reason: record.reason } : {}),
    signedBy: text(record.signedBy)!,
    ...(text(record.signedByName) ? { signedByName: text(record.signedByName) } : {}),
    signedAt: timestamp(record.signedAt)!,
    via: 'ask',
    runId: String(record.runId ?? ''),
    sourceSha256: String(record.sourceSha256 ?? ''),
  };
}

/** The finding signed for the same metric, the same two periods and the same restrictions, when there is one. */
export function signedFindingFor(projectRoot: string, frame: Pick<InvestigationFrameV1, 'metric' | 'windows' | 'baseFilters'>): SignedFindingRecord | undefined {
  const path = findingPath(frame);
  const record = readYaml(join(projectRoot, path));
  const finding = record ? parseFinding(record) : undefined;
  if (!finding) return undefined;
  const same = finding.metric.ref === frame.metric.ref
    && finding.periods.current.start === frame.windows.current.start && finding.periods.current.end === frame.windows.current.end
    && finding.periods.prior.start === frame.windows.prior.start && finding.periods.prior.end === frame.windows.prior.end
    && finding.filters === frameFilters(frame);
  if (!same) return undefined;
  const { sourceSha256, ...unsigned } = finding;
  return { path, finding, changed: sourceSha256 !== findingFingerprint(unsigned) };
}

/**
 * THE STORED ANSWER KEEPS WHAT A PERSON DID FROM IT (test 1, B3). An approval or a signature made from an answer is
 * written into that answer's stored analysis too, so a reload shows it as the click did; before, the answer offered
 * "Approve" and "Sign" again while History had both. Only the chosen artifact's `analysis` changes.
 */
export function withAnalysisFields<R extends { artifacts: Array<{ payload?: unknown }> }>(
  run: R,
  pick: (payload: Record<string, unknown>) => boolean,
  fields: Record<string, unknown>,
): R {
  return {
    ...run,
    artifacts: run.artifacts.map((artifact) => {
      const payload = artifact.payload as Record<string, unknown> | undefined;
      const analysis = payload?.analysis;
      if (!payload || !analysis || typeof analysis !== 'object' || !pick(payload)) return artifact;
      return { ...artifact, payload: { ...payload, analysis: { ...(analysis as Record<string, unknown>), ...fields } } };
    }),
  };
}

/** "3 Dec 2026", the way a byline reads: on the reader's calendar when their zone is known, else the host's (B4). */
export function bylineDate(iso: string, timeZone?: string): string {
  return dayWords(iso, timeZone) ?? iso;
}

/**
 * A FORECAST RECIPE (advanced analytics Phase 2, decision D4): what a named person may approve for a forecast, the
 * metric, its grain and horizon, the method and the range's level. The approval is a receipt like a breakdown
 * recipe's (who, when, a hash of exactly what was approved), but it never makes a forecast Certified: the number keeps
 * its forecast label, and History does not mark the file certified (only breakdown recipes are). An edit to the file,
 * or a forecast whose checks now choose another method, shows "changed since approved".
 */
export const FORECAST_RECIPE_DIR = `${ANALYSIS_DIR}/forecasts`;

export interface ForecastRecipeV1 {
  version: 1;
  kind: 'forecast_recipe';
  metric: { ref: string; label: string };
  grain: string;
  horizon: number;
  method: string;
  methodLabel?: string;
  level: number;
  /** The restrictions the forecast was measured under, as stable JSON. */
  filters: string;
}

export interface ForecastRecipeRecord {
  path: string;
  recipe: ForecastRecipeV1;
  /** `approved` while the receipt fingerprints exactly what the file says now. */
  state: 'approved' | 'changed';
  approval?: CertificationReceipt;
}

/** The text a forecast recipe's receipt fingerprints: what was approved, in a fixed order. */
export function forecastRecipeSource(recipe: Pick<ForecastRecipeV1, 'metric' | 'grain' | 'horizon' | 'method' | 'level' | 'filters'>): string {
  return JSON.stringify({ version: 1, kind: 'forecast_recipe', metric: recipe.metric.ref, grain: recipe.grain, horizon: recipe.horizon, method: recipe.method, level: recipe.level, filters: recipe.filters });
}

export function forecastRecipePath(metricRef: string): string {
  return `${FORECAST_RECIPE_DIR}/${slug(metricRef)}.yaml`;
}

export function readForecastRecipe(projectRoot: string, metricRef: string): ForecastRecipeRecord | undefined {
  const path = forecastRecipePath(metricRef);
  const record = readYaml(join(projectRoot, path));
  const metric = recordOf(record?.metric);
  if (!record || record.kind !== 'forecast_recipe' || text(metric?.ref) !== metricRef) return undefined;
  const horizon = Number(record.horizon);
  const level = Number(record.level);
  if (!text(record.grain) || !Number.isInteger(horizon) || !Number.isFinite(level) || !text(record.method)) return undefined;
  const recipe: ForecastRecipeV1 = {
    version: 1, kind: 'forecast_recipe',
    metric: { ref: metricRef, label: text(metric!.label) ?? metricRef },
    grain: text(record.grain)!, horizon, method: text(record.method)!, ...(text(record.methodLabel) ? { methodLabel: text(record.methodLabel) } : {}),
    level, filters: typeof record.filters === 'string' ? record.filters : '[]',
  };
  const approval = receiptOf(record.approval);
  const state = approval && approval.sourceSha256 === certifiedSourceSha256(forecastRecipeSource(recipe)) ? 'approved' : 'changed';
  return { path, recipe, state, ...(approval ? { approval } : {}) };
}

/** Approve a forecast recipe: the file with its receipt, replacing any earlier one for the metric. */
export function approveForecastRecipe(projectRoot: string, input: {
  recipe: Omit<ForecastRecipeV1, 'version' | 'kind'>;
  approvedBy: string | undefined | null;
  approvedByName?: string | undefined | null;
  now?: Date;
}): ForecastRecipeRecord {
  const recipe: ForecastRecipeV1 = { version: 1, kind: 'forecast_recipe', ...input.recipe };
  const approval = buildCertificationReceipt({
    source: forecastRecipeSource(recipe),
    certifiedBy: input.approvedBy,
    certifiedByName: input.approvedByName,
    via: 'ask',
    checks: ['metric', 'grain', 'horizon', 'method', 'level'],
    ...(input.now ? { now: input.now } : {}),
  });
  const path = forecastRecipePath(recipe.metric.ref);
  const body = { title: `Forecast recipe: ${recipe.metric.label}`, ...recipe, status: 'approved', approval };
  writeAtomically(join(projectRoot, path), `# A forecast recipe a person approved in ZLens. It never makes a forecast Certified. Editing it shows "Changed since approved".\n${dumpYaml(body, { lineWidth: 200, noRefs: true })}`);
  return { path, recipe, state: 'approved', approval };
}
