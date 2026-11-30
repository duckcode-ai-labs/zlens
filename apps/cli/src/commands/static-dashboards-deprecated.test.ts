import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { discoverScheduledBlocks } from '../schedule/discovery.js';
import { runSchedule } from './schedule.js';
import {
  APPS_GUIDE_URL,
  declaresStaticDashboard,
  printDeprecation,
  scheduledStaticDashboardLines,
  staticDashboardDeprecationLines,
} from './static-dashboards-deprecated.js';

const DASHBOARD = `dashboard "Revenue" {
  chart.bar(SELECT 'a' AS segment, 1 AS revenue, x = segment, y = revenue)
}`;
const WORKBOOK = `workbook "Review" {
  page "Summary" {
    chart.kpi(SELECT 1 AS total, metrics = ["total"])
  }
}`;
const DIGEST = `digest "Weekly" {
  narrative { prompt = "Summarize the movement" sources = [ref("Revenue")] }
  chart.line(SELECT 1 AS week, 2 AS revenue, x = week, y = revenue)
}`;
const CHART = `chart.bar(SELECT 'a' AS segment, 1 AS revenue, x = segment, y = revenue)`;
const BLOCK = `block "Probe" {
  domain = "general"
  type = "custom"
  query = """SELECT 1 AS ok"""
}`;

describe('static DQL dashboards are deprecated (R4a)', () => {
  const dirs: string[] = [];
  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('knows a dashboard, workbook, digest or chart file from a file of blocks', () => {
    expect(declaresStaticDashboard(DASHBOARD)).toBe(true);
    expect(declaresStaticDashboard(WORKBOOK)).toBe(true);
    expect(declaresStaticDashboard(DIGEST)).toBe(true);
    expect(declaresStaticDashboard(CHART)).toBe(true);
    expect(declaresStaticDashboard(BLOCK)).toBe(false);
    expect(declaresStaticDashboard('this is not { DQL')).toBe(false);
  });

  it('names the command, says blocks stay, and points to Apps', () => {
    const lines: string[] = [];
    printDeprecation(staticDashboardDeprecationLines('zlens build'), (line) => lines.push(line));
    const text = lines.join('\n');
    expect(text).toContain('⚠ Deprecated: zlens build is for static DQL dashboards');
    expect(text).toContain('DQL blocks and queries stay');
    expect(text).toContain('run zlens notebook and open Apps');
    expect(text).toContain(APPS_GUIDE_URL);
    expect(text).not.toMatch(/—/);
  });

  it('marks scheduled dashboard files, keeps running them, and warns on stderr only', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'zlens-static-schedule-'));
    dirs.push(projectRoot);
    writeFileSync(join(projectRoot, 'dql.config.json'), JSON.stringify({ project: 'deprecation' }));
    mkdirSync(join(projectRoot, 'dashboards'));
    mkdirSync(join(projectRoot, 'blocks'));
    writeFileSync(join(projectRoot, 'dashboards', 'weekly.dql'), `@schedule(daily, "9:00 AM")\n${DASHBOARD}\n`);
    writeFileSync(join(projectRoot, 'blocks', 'probe.dql'), `@schedule(daily, "9:00 AM")\n${BLOCK}\n`);

    const found = discoverScheduledBlocks(projectRoot);
    expect(found.map((entry) => [entry.name, entry.staticDashboard === true]).sort()).toEqual([
      ['blocks/probe', false],
      ['dashboards/weekly', true],
    ]);

    vi.spyOn(process, 'cwd').mockReturnValue(projectRoot);
    const stdout: string[] = [];
    const stderr: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { stdout.push(String(line)); });
    vi.spyOn(console, 'error').mockImplementation((line: unknown) => { stderr.push(String(line)); });

    await runSchedule('list', [], { format: 'json' } as never);
    // Both schedules are still listed; JSON on stdout stays one document.
    const listed = JSON.parse(stdout.join('\n')) as { blocks: Array<{ name: string }> };
    expect(listed.blocks.map((entry) => entry.name).sort()).toEqual(['blocks/probe', 'dashboards/weekly']);
    const note = stderr.join('\n');
    expect(note).toContain('this schedule is on a static DQL dashboard file');
    expect(note).toContain('dashboards/weekly');
    expect(note).not.toContain('blocks/probe');
    expect(note).toContain('They keep running and sending for now');
  });

  it('counts several scheduled dashboard files in one note', () => {
    const lines = scheduledStaticDashboardLines(['dashboards/a', 'digests/b']);
    expect(lines[0]).toContain('these 2 schedules are on static DQL dashboard files');
    expect(lines).toContain('  digests/b');
  });
});
