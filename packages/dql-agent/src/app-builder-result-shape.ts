import { datasetPhysicalFields } from '@zlens/core';
import type { AppSourceCatalogRecord } from './app-source-catalog.js';

/**
 * How a saved query's result, shown as it is, reads best on an App tile (V18 p8: Describe with AI drew a Bar
 * for a one-number query, "This chart has no value to show: its data has no number column", and a table for
 * another; neither was a KPI).
 *
 * - one number and no label column: a KPI of that number;
 * - one label column and one or more numbers: a bar (a line when the label is a time), by the label;
 * - anything else: a table.
 *
 * Read from what the catalog knows of the result: its output columns (`NATION AS "Nation"` is "Nation"), the
 * outputs it computes with an aggregate (its measures), and, when a run has typed them, its result fields.
 * Undefined when the result's columns are not known, or for a field Dataset (Show Me decides those).
 */
export interface AsIsResultShape {
  view: 'kpi' | 'bar' | 'line' | 'table';
  /** The label column a bar or line is drawn by. */
  x?: string;
  /** The number a KPI shows, or a bar or line draws. */
  y?: string;
  /** No label column: the result is one row, so its tile needs no more than a KPI's height. */
  oneRow?: boolean;
}

const TIME_LABEL = /(?:^|[_\s-])(?:date|day|week|month|quarter|year|period|time|timestamp)s?$/i;

export function asIsResultShape(candidate: Pick<AppSourceCatalogRecord, 'capabilities'>): AsIsResultShape | undefined {
  const capabilities = candidate.capabilities;
  const descriptor = capabilities.dataset;
  if (descriptor && !descriptor.result) return undefined;
  if (capabilities.semanticModelId) return undefined;
  const fields = descriptor ? datasetPhysicalFields(descriptor) : [];
  const fieldByName = new Map(fields.map((field) => [field.name.toLowerCase(), field]));
  const outputs = (capabilities.outputs.length ? capabilities.outputs : fields.map((field) => field.name))
    .map((name) => name.trim())
    .filter(Boolean);
  if (outputs.length === 0) return undefined;
  const measures = new Set(capabilities.measures.map((name) => name.trim().toLowerCase()));
  // A declared measure or dimension the outputs do not list means they are not the whole result: say nothing.
  const listed = new Set(outputs.map((name) => name.toLowerCase()));
  if ([...measures, ...capabilities.dimensions.map((name) => name.trim().toLowerCase())].some((name) => name && !listed.has(name))) return undefined;
  const isNumber = (name: string) => {
    if (measures.has(name.toLowerCase())) return true;
    const field = fieldByName.get(name.toLowerCase());
    return field?.type === 'number' && field.role === 'attribute';
  };
  const values = outputs.filter(isNumber);
  const labels = outputs.filter((name) => !isNumber(name));
  if (labels.length === 0 && values.length === 1) return { view: 'kpi', y: values[0]!, oneRow: true };
  if (labels.length === 0) return { view: 'table', oneRow: true };
  if (labels.length === 1 && values.length >= 1) {
    const label = labels[0]!;
    const field = fieldByName.get(label.toLowerCase());
    const time = field?.role === 'time' || TIME_LABEL.test(label);
    return { view: time ? 'line' : 'bar', x: label, y: values[0]! };
  }
  return { view: 'table' };
}
