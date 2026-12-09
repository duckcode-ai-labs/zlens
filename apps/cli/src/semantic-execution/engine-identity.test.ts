/**
 * AW2 part F: the engine an Athena workgroup last reported joins the target identity, so a result or receipt from
 * engine v3 is never taken for one from the DuckDB engine. The dialect stays the driver, so dbt-profile and stored
 * targets (MetricFlow, dbt Cloud) still compare equal; other drivers' identities do not change.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { compareWarehouseTargets, createWarehouseTargetIdentity } from '@zlens/core';
import { recordObservedSqlEngine, resetObservedSqlEngines, type ConnectionConfig, type QueryExecutor } from '@zlens/connectors';
import { saveTestedSemanticRuntimeSettings } from '../semantic-runtime-settings.js';
import { configuredWarehouseTargetIdentity, connectionReference, observeWarehouseTargetIdentity, targetEngineUnknown } from './connection-identity.js';
import { assertSemanticExecutionTarget } from './target-binding.js';

const athena = { driver: 'athena', region: 'us-east-1', workgroup: 'example-wg', database: 'sales' } as ConnectionConfig;
/** Nothing may run to learn the identity of an Athena connection. */
const noStatements = { executePositional: async () => { throw new Error('no statement may run'); } } as unknown as QueryExecutor;

const roots: string[] = [];
afterEach(() => {
  resetObservedSqlEngines();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('an Athena target identity names its engine', () => {
  it('is keyed by the engine the workgroup last reported, and is today\'s identity while it is unknown', async () => {
    const unknown = await observeWarehouseTargetIdentity(noStatements, athena);
    expect(unknown.engine).toBeUndefined();
    expect(unknown.identityFingerprint).toBe(configuredWarehouseTargetIdentity(athena).identityFingerprint);
    expect(unknown.identityFingerprint).toBe(createWarehouseTargetIdentity({
      connectionRef: connectionReference(athena), driver: 'athena', dialect: 'athena', redactedContext: { database: 'sales' },
    }).identityFingerprint);

    recordObservedSqlEngine(athena, 'trino');
    const v3 = await observeWarehouseTargetIdentity(noStatements, athena);
    recordObservedSqlEngine(athena, 'duckdb');
    const duckdb = await observeWarehouseTargetIdentity(noStatements, athena);

    expect(v3.engine).toBe('trino');
    expect(duckdb.engine).toBe('duckdb');
    // A v3 result is never served as a DuckDB one: caches and receipts compare this fingerprint.
    expect(new Set([unknown.identityFingerprint, v3.identityFingerprint, duckdb.identityFingerprint]).size).toBe(3);
    // The dialect stays the driver and the connection reference is the same.
    expect([v3.dialect, duckdb.dialect]).toEqual(['athena', 'athena']);
    expect(duckdb.connectionRef).toBe(v3.connectionRef);
    expect(compareWarehouseTargets(v3, duckdb)).toEqual([]);
  });

  it('keeps a Dataset result out of the cache until the engine is known, on Athena only', async () => {
    expect(targetEngineUnknown(athena, await observeWarehouseTargetIdentity(noStatements, athena))).toBe(true);
    recordObservedSqlEngine(athena, 'trino');
    expect(targetEngineUnknown(athena, await observeWarehouseTargetIdentity(noStatements, athena))).toBe(false);
    const postgres = { driver: 'postgresql', host: 'db.example.test', database: 'sales' } as ConnectionConfig;
    expect(targetEngineUnknown(postgres, await observeWarehouseTargetIdentity(noStatements, postgres))).toBe(false);
  });

  it('does not change for any other driver, whatever engine was recorded', async () => {
    const postgres = { driver: 'postgresql', host: 'db.example.test', database: 'sales', schema: 'public' } as ConnectionConfig;
    const before = await observeWarehouseTargetIdentity(noStatements, postgres);
    recordObservedSqlEngine(postgres, 'duckdb');
    const after = await observeWarehouseTargetIdentity(noStatements, postgres);
    expect(after.engine).toBeUndefined();
    expect(after.identityFingerprint).toBe(before.identityFingerprint);
    expect(after).not.toHaveProperty('engine');
  });

  it('still matches a MetricFlow dbt-profile target that knows no engine', async () => {
    recordObservedSqlEngine(athena, 'duckdb');
    const observed = await observeWarehouseTargetIdentity(noStatements, athena);
    const profileTarget = createWarehouseTargetIdentity({ connectionRef: 'dbt-profile', driver: 'athena', redactedContext: { database: 'sales' } });
    const root = mkdtempSync(join(tmpdir(), 'zlens-engine-identity-'));
    roots.push(root);
    expect(assertSemanticExecutionTarget({
      projectRoot: root,
      adapterId: 'metricflow-cli',
      executionTarget: observed,
      metricFlow: { expectedTarget: profileTarget },
    })).toBe(profileTarget);
  });

  it('still matches a dbt Cloud target stored before the engine was known, and one stored on the other engine', async () => {
    const root = mkdtempSync(join(tmpdir(), 'zlens-engine-identity-'));
    roots.push(root);
    const settings = { preference: 'dbt-cloud' as const, dbtCloud: { host: 'semantic-layer.cloud.getdbt.com', environmentId: '99', serviceToken: 'test-token' } };
    saveTestedSemanticRuntimeSettings(root, settings, { ok: true, message: 'ok', dialect: 'athena' }, await observeWarehouseTargetIdentity(noStatements, athena));
    recordObservedSqlEngine(athena, 'duckdb');
    const known = await observeWarehouseTargetIdentity(noStatements, athena);
    expect(() => assertSemanticExecutionTarget({ projectRoot: root, adapterId: 'dbt-cloud', executionTarget: known })).not.toThrow();

    recordObservedSqlEngine(athena, 'trino');
    saveTestedSemanticRuntimeSettings(root, settings, { ok: true, message: 'ok', dialect: 'athena' }, await observeWarehouseTargetIdentity(noStatements, athena));
    recordObservedSqlEngine(athena, 'duckdb');
    const duckdb = await observeWarehouseTargetIdentity(noStatements, athena);
    expect(() => assertSemanticExecutionTarget({ projectRoot: root, adapterId: 'dbt-cloud', executionTarget: duckdb })).not.toThrow();
  });
});

