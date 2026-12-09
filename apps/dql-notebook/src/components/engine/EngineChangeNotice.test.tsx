import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EngineBlockNote, EngineChangeNotice, resetEngineChangesForTests } from './EngineChangeNotice';

vi.mock('../../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/client')>();
  return { ...actual, api: { getEngineChanges: vi.fn(async () => ({ notices: [], blocks: {} })), recheckEngine: vi.fn(), dismissEngineChange: vi.fn() } };
});

afterEach(() => resetEngineChangesForTests());

const changed = {
  notices: [{
    connection: 'lake', from: 'trino', to: 'duckdb', at: '2026-12-09T10:00:00.000Z', blocks: ['failed_share', 'revenue'],
    text: 'This Athena workgroup now runs on the DuckDB engine. 2 certified blocks were last checked on engine v3.', action: 'Re-check them',
  }],
  blocks: {
    failed_share: { connection: 'lake', state: 'differs' as const, engine: 'duckdb', text: 'Differs on the DuckDB engine: needs its owner (ops-team).', detail: 'failed_share: differs from engine v3 at row 1.' },
    revenue: { connection: 'lake', state: 'unchecked' as const, engine: 'duckdb', text: 'Not yet checked on the DuckDB engine.' },
  },
};

describe('the engine-change notice on Ask and Apps', () => {
  it('says what changed and how many certified blocks a re-check runs', () => {
    resetEngineChangesForTests(changed);
    const html = renderToStaticMarkup(<EngineChangeNotice />);
    expect(html).toContain('This Athena workgroup now runs on the DuckDB engine. 2 certified blocks were last checked on engine v3.');
    expect(html).toContain('Re-check them (2 blocks)');
    expect(html).toContain('Dismiss');
  });

  it('shows nothing when no workgroup changed engine', () => {
    expect(renderToStaticMarkup(<EngineChangeNotice />)).toBe('');
  });
});

describe('the note beside a certified block\'s badge', () => {
  it('says it is not yet checked on the new engine, or that it differs there', () => {
    resetEngineChangesForTests(changed);
    expect(renderToStaticMarkup(<EngineBlockNote name="revenue" />)).toContain('Not yet checked on the DuckDB engine.');
    const differs = renderToStaticMarkup(<EngineBlockNote name="failed_share" />);
    expect(differs).toContain('Differs on the DuckDB engine: needs its owner (ops-team).');
    expect(differs).toContain('title="failed_share: differs from engine v3 at row 1."');
    expect(renderToStaticMarkup(<EngineBlockNote name="orders" />)).toBe('');
  });
});
