/**
 * GENERATED DATA WITH A KNOWN ANSWER, for checking the scan: rows drawn from
 * a seeded generator, each with a member per dimension and an event drawn at
 * a stated rate, and a reading runner that counts them the way a warehouse
 * would (GROUP BY the reading's dimensions, its member filters applied). The
 * same seed always gives the same rows. Nothing in the product uses it.
 */
import type { PatternReadingOutcomeV1, PatternReadingV1 } from './types.js';

/** A seeded generator of numbers in [0, 1) (mulberry32). */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface SyntheticDimensionV1 {
  ref: string;
  /** The members; null is an empty value. Drawn evenly unless `weights` or `draw` says otherwise. */
  members: Array<string | null>;
  weights?: number[];
  /** Draw this dimension's member from the members already drawn for the row (dimensions are drawn in order). */
  draw?: (row: Readonly<Record<string, string | null>>, next: () => number) => string | null;
}

export interface SyntheticDataV1 {
  dimensions: Array<{ ref: string; members: Array<string | null> }>;
  /** Per dimension, each row's member index. */
  index: Int32Array[];
  events: Uint8Array;
  rows: number;
}

/**
 * Rows with an event chance per row: a number for one rate everywhere, or a
 * function of the row's members for planted effects.
 */
export function syntheticData(input: {
  rows: number;
  seed: number;
  dimensions: SyntheticDimensionV1[];
  rate: number | ((row: Readonly<Record<string, string | null>>) => number);
}): SyntheticDataV1 {
  const next = seededRandom(input.seed);
  const index = input.dimensions.map(() => new Int32Array(input.rows));
  const events = new Uint8Array(input.rows);
  const needsRow = typeof input.rate === 'function' || input.dimensions.some((dimension) => dimension.draw);
  const cumulative = input.dimensions.map((dimension) => {
    const weights = dimension.weights ?? dimension.members.map(() => 1);
    const total = weights.reduce((sum, value) => sum + value, 0);
    let running = 0;
    return weights.map((weight) => (running += weight / total));
  });
  const positions = input.dimensions.map((dimension) => new Map(dimension.members.map((member, position) => [member, position])));
  for (let r = 0; r < input.rows; r += 1) {
    const row: Record<string, string | null> = {};
    input.dimensions.forEach((dimension, d) => {
      let position: number;
      if (dimension.draw) {
        const member = dimension.draw(row, next);
        const found = positions[d]!.get(member);
        if (found === undefined) throw new Error(`${dimension.ref}: drew ${String(member)}, which is not a member`);
        position = found;
      } else {
        const u = next();
        const steps = cumulative[d]!;
        position = steps.findIndex((step) => u < step);
        if (position < 0) position = steps.length - 1;
      }
      index[d]![r] = position;
      if (needsRow) row[dimension.ref] = dimension.members[position]!;
    });
    const chance = typeof input.rate === 'function' ? input.rate(row) : input.rate;
    events[r] = next() < chance ? 1 : 0;
  }
  return { dimensions: input.dimensions.map(({ ref, members }) => ({ ref, members })), index, events, rows: input.rows };
}

const leaf = (ref: string) => ref.replace(/^[a-z_]+:/i, '').split('.').pop() ?? ref;

/**
 * A reading runner over generated rows: rows and events grouped by the
 * reading's dimensions, its `in` filters on those dimensions applied. Columns
 * are named by each ref's last part, with the ref recorded as the pipeline
 * records it. More groups than `maxRows` come back cut short, as the pipeline
 * returns them.
 */
export function syntheticReadingRunner(data: SyntheticDataV1, options: { maxRows?: number } = {}): (reading: PatternReadingV1) => Promise<PatternReadingOutcomeV1> {
  const maxRows = options.maxRows ?? 10_000;
  return async (reading) => {
    const positions = reading.dimensions.map((ref) => {
      const position = data.dimensions.findIndex((dimension) => dimension.ref === ref);
      if (position < 0) throw new Error(`no generated dimension ${ref}`);
      return position;
    });
    const allowed = positions.map((position, slot) => {
      const filter = reading.intent.filters.find((predicate) => predicate.ref === reading.dimensions[slot] && predicate.op === 'in');
      if (!filter) return undefined;
      const values = new Set(filter.values.map(String));
      return new Set(data.dimensions[position]!.members.map((member, index) => (member !== null && values.has(member) ? index : -1)).filter((index) => index >= 0));
    });
    const sizes = positions.map((position) => data.dimensions[position]!.members.length);
    const cells = sizes.reduce((product, size) => product * size, 1);
    const rows = new Float64Array(cells);
    const events = new Float64Array(cells);
    outer: for (let r = 0; r < data.rows; r += 1) {
      let key = 0;
      for (let slot = 0; slot < positions.length; slot += 1) {
        const member = data.index[positions[slot]!]![r]!;
        if (allowed[slot] && !allowed[slot]!.has(member)) continue outer;
        key = key * sizes[slot]! + member;
      }
      rows[key] += 1;
      events[key] += data.events[r]!;
    }
    const columns = [...reading.dimensions.map(leaf), 'rows', 'events'];
    const out: Array<Record<string, unknown>> = [];
    for (let key = 0; key < cells; key += 1) {
      if (rows[key] === 0 && positions.length > 0) continue;
      const row: Record<string, unknown> = {};
      let rest = key;
      for (let slot = positions.length - 1; slot >= 0; slot -= 1) {
        const member = rest % sizes[slot]!;
        rest = Math.floor(rest / sizes[slot]!);
        row[leaf(reading.dimensions[slot]!)] = data.dimensions[positions[slot]!]!.members[member];
      }
      row.rows = rows[key];
      row.events = events[key];
      out.push(row);
    }
    const truncated = out.length > maxRows;
    return {
      status: 'answered',
      id: reading.id,
      rows: {
        columns,
        rows: truncated ? out.slice(0, maxRows) : out,
        rowCount: truncated ? maxRows : out.length,
        ...(truncated ? { truncated: true } : {}),
        columnsMeta: reading.dimensions.map((ref) => ({ name: leaf(ref), ref, kind: 'text' as const })),
      },
    };
  };
}
