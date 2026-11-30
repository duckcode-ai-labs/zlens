import { readFileSync } from 'node:fs';
import { parse, NodeKind } from '@zlens/core';

/**
 * Static DQL dashboards are deprecated (dashboard review R4a, 30 Nov 2026).
 *
 * They are the `dashboard`, `workbook`, `digest` and standalone `chart` files
 * that `@zlens/dql-compiler` builds to HTML with Vega-Lite: `zlens build`,
 * `preview` and `serve`, and their `@schedule`s in `zlens schedule`. Apps
 * replace them, so ZLens keeps one chart engine. The commands still work and
 * print this note; DQL for blocks and queries is not affected. Notes go to
 * stderr, so `--format json` output stays one JSON document.
 */
export const APPS_GUIDE_URL = 'https://docs.zlens.app/apps/build/';

/** The kinds of top-level statement that make a static dashboard. */
const STATIC_DASHBOARD_KINDS: ReadonlySet<string> = new Set([
  NodeKind.Dashboard,
  NodeKind.Workbook,
  NodeKind.Digest,
  NodeKind.ChartCall,
]);

export function staticDashboardDeprecationLines(command: string): string[] {
  return [
    `Deprecated: ${command} is for static DQL dashboards (dashboard, workbook, digest and chart files built to HTML).`,
    'They will be removed in a later release. DQL blocks and queries stay.',
    `Build dashboards as Apps instead: run zlens notebook and open Apps. Guide: ${APPS_GUIDE_URL}`,
  ];
}

export function scheduledStaticDashboardLines(names: string[]): string[] {
  return [
    names.length === 1
      ? 'Deprecated: this schedule is on a static DQL dashboard file (a dashboard, workbook, digest or chart):'
      : `Deprecated: these ${names.length} schedules are on static DQL dashboard files (dashboards, workbooks, digests or charts):`,
    ...names.map((name) => `  ${name}`),
    'They keep running and sending for now, and will be removed in a later release.',
    `Move each one to an App with a schedule: run zlens notebook and open Apps. Guide: ${APPS_GUIDE_URL}`,
  ];
}

export function printDeprecation(lines: string[], write: (line: string) => void = (line) => console.error(line)): void {
  write('');
  lines.forEach((line, index) => write(`${index === 0 ? '  ⚠ ' : '    '}${line}`));
}

export function warnStaticDashboardCommand(command: string, write?: (line: string) => void): void {
  printDeprecation(staticDashboardDeprecationLines(command), write);
}

/**
 * True when DQL source declares a static dashboard: a `dashboard`, `workbook`,
 * `digest` or standalone `chart` statement. A file of blocks is not one, and
 * neither is source that does not parse (the compiler reports that itself).
 */
export function declaresStaticDashboard(source: string): boolean {
  try {
    return parse(source).statements.some((statement) => STATIC_DASHBOARD_KINDS.has(statement.kind));
  } catch {
    return false;
  }
}

export function fileDeclaresStaticDashboard(path: string): boolean {
  try {
    return declaresStaticDashboard(readFileSync(path, 'utf-8'));
  } catch {
    return false;
  }
}
