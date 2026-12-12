import { afterEach, describe, expect, it } from 'vitest';
import { agentToolsListLine, agentToolsTime } from './agent-tools';
import { keepRightDay, keepRightLastCheckLine } from './keep-right';
import { localDay, localDayTime } from './local-time';

/**
 * Times on the app's screens are on the reader's own clock, as everywhere else in the app (new-user test, run 25:
 * Saved queries and Use in your agents said "11 Dec 2026, 11:58 UTC"). The same moment reads differently in Chicago
 * and in Tokyo, and never says UTC.
 */
const readerClock = process.env.TZ;
afterEach(() => { if (readerClock === undefined) delete process.env.TZ; else process.env.TZ = readerClock; });

describe('a time on the reader\'s clock', () => {
  it('is the day and time where the reader is, with no UTC', () => {
    process.env.TZ = 'America/Chicago';
    expect(localDayTime('2026-12-12T00:55:00.000Z')).toBe('11 Dec 2026, 18:55');
    expect(localDay('2026-12-12T00:55:00.000Z')).toBe('11 Dec 2026');
    expect(localDayTime('2026-12-12T00:55:40.000Z', { seconds: true })).toBe('11 Dec 2026, 18:55:40');
    process.env.TZ = 'Asia/Tokyo';
    expect(localDayTime('2026-12-12T00:55:00.000Z')).toBe('12 Dec 2026, 09:55');
    expect(localDay(undefined)).toBeNull();
    expect(localDayTime('not a time')).toBeNull();
  });

  it('on Use in your agents and the keep-right check', () => {
    process.env.TZ = 'America/Chicago';
    expect(agentToolsTime('2026-12-11T11:58:00.000Z')).toBe('11 Dec 2026, 05:58');
    expect(agentToolsListLine({ state: 'written', answers: 3, offered: 2, lastWrittenAt: '2026-12-12T00:55:00.000Z', current: { answers: 3, offered: 2 } }))
      .toBe('3 certified answers in the list, 2 offered to agents. Last written 11 Dec 2026, 18:55.');
    expect(keepRightDay('2026-12-14T03:30:00.000Z')).toBe('13 Dec 2026');
    const run = { startedAt: '2026-12-14T05:59:50.000Z', endedAt: '2026-12-14T06:00:04.000Z', trigger: 'daily', onlyName: null, lookedAt: 12, rerun: 3, held: 1, noted: 0, elapsedMs: 14_000, queryMs: 8_400, stoppedEarly: false, tokenError: null, error: null };
    expect(keepRightLastCheckLine({ lastRun: run, running: false, read: 'ok' })).toBe('Last check 14 Dec 2026, 00:00: 12 answers looked at, 3 re-run, 8 s on the warehouse.');
  });
});
