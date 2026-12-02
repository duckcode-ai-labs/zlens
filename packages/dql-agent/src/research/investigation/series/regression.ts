/**
 * LEAST SQUARES ON A LEVEL, A TREND AND A SEASON. The "unusual" baseline and
 * the level-shift test fit the same small linear model: a constant, a
 * straight-line trend, and one effect per period of the season. The fit is a
 * QR factorization by modified Gram-Schmidt (orthogonalized twice), so a
 * column that adds nothing is dropped instead of breaking the solve.
 */

export interface DesignOptions {
  seasonLength: number;
  trend: boolean;
  /** A curved trend: the trend's square as one more column. */
  curve?: boolean;
}

/**
 * The columns for points 0..count-1. The trend is centred and scaled to
 * about -0.5..0.5 so its square stays well conditioned. Season effects are
 * one column per period of the season except the first (the constant holds
 * it); a point's period of the season is its index modulo the length.
 */
export function designColumns(count: number, options: DesignOptions): number[][] {
  return designRows(Array.from({ length: count }, (_, index) => index), count, options).reduce<number[][]>((columns, row) => {
    row.forEach((value, column) => { (columns[column] ??= []).push(value); });
    return columns;
  }, []);
}

/** The design row of the point at `index`, for a model fitted on `count` points (index may be beyond them). */
export function designRow(index: number, count: number, options: DesignOptions): number[] {
  const row = [1];
  const center = (count - 1) / 2;
  const scale = Math.max(1, count);
  const trend = (index - center) / scale;
  if (options.trend) row.push(trend);
  if (options.curve) row.push(trend * trend);
  for (let slot = 1; slot < options.seasonLength; slot += 1) row.push(index % options.seasonLength === slot ? 1 : 0);
  return row;
}

function designRows(indexes: number[], count: number, options: DesignOptions): number[][] {
  return indexes.map((index) => designRow(index, count, options));
}

export interface LeastSquaresFit {
  /** Orthonormal columns spanning the kept design columns, one array per column. */
  q: number[][];
  /** Upper-triangular R over the kept columns: design = Q R. */
  r: number[][];
  /** Which design columns were kept (independent of the ones before them). */
  kept: number[];
  coefficients: number[];
  fitted: number[];
  residuals: number[];
  rss: number;
  /** Points minus kept columns. */
  degreesOfFreedom: number;
}

const dot = (left: readonly number[], right: readonly number[]): number => {
  let total = 0;
  for (let index = 0; index < left.length; index += 1) total += left[index]! * right[index]!;
  return total;
}

/** Least squares of `y` on `columns` (each the length of y). */
export function leastSquares(columns: number[][], y: readonly number[]): LeastSquaresFit {
  const n = y.length;
  const q: number[][] = [];
  const kept: number[] = [];
  const rColumns: number[][] = [];
  columns.forEach((column, columnIndex) => {
    const original = Math.sqrt(dot(column, column));
    if (original === 0) return;
    const v = [...column];
    const coefficients = new Array<number>(q.length).fill(0);
    // Orthogonalize twice: one pass loses orthogonality on near-dependent columns.
    for (let pass = 0; pass < 2; pass += 1) {
      for (let index = 0; index < q.length; index += 1) {
        const projection = dot(q[index]!, v);
        coefficients[index]! += projection;
        for (let row = 0; row < n; row += 1) v[row]! -= projection * q[index]![row]!;
      }
    }
    const norm = Math.sqrt(dot(v, v));
    if (norm <= 1e-10 * original) return;
    q.push(v.map((value) => value / norm));
    kept.push(columnIndex);
    rColumns.push([...coefficients, norm]);
  });
  const p = q.length;
  // R as rows: r[i][j] for j >= i.
  const r: number[][] = Array.from({ length: p }, () => new Array<number>(p).fill(0));
  rColumns.forEach((column, j) => { column.forEach((value, i) => { r[i]![j] = value; }); });
  const qty = q.map((column) => dot(column, y));
  const coefficients = new Array<number>(p).fill(0);
  for (let i = p - 1; i >= 0; i -= 1) {
    let value = qty[i]!;
    for (let j = i + 1; j < p; j += 1) value -= r[i]![j]! * coefficients[j]!;
    coefficients[i] = value / r[i]![i]!;
  }
  const fitted = new Array<number>(n).fill(0);
  for (let i = 0; i < p; i += 1) for (let row = 0; row < n; row += 1) fitted[row]! += qty[i]! * q[i]![row]!;
  const residuals = y.map((value, row) => value - fitted[row]!);
  return { q, r, kept, coefficients, fitted, residuals, rss: dot(residuals, residuals), degreesOfFreedom: n - p };
}

/** The fit's prediction at a design row, and the row's leverage x'(X'X)^-1 x. */
export function predictRow(fit: LeastSquaresFit, row: readonly number[]): { value: number; leverage: number } {
  const x = fit.kept.map((column) => row[column]!);
  const value = dot(x, fit.coefficients);
  // Solve R' z = x; the leverage is |z|^2.
  const p = x.length;
  const z = new Array<number>(p).fill(0);
  for (let i = 0; i < p; i += 1) {
    let value_ = x[i]!;
    for (let j = 0; j < i; j += 1) value_ -= fit.r[j]![i]! * z[j]!;
    z[i] = value_ / fit.r[i]![i]!;
  }
  return { value, leverage: dot(z, z) };
}
