import { describe, expect, it, vi } from 'vitest';
import type { ContextAuthoringProposalV1, DbtOnboardingStatusResponse, WarehouseDiscoveryReport } from '../../api/client';
import {
  advancesAfterRead,
  MODEL_SOURCE_OPTIONS,
  ROWS_PRIVACY,
  ROWS_PRIVACY_SHORT,
  rowsPrivacy,
  VALUE_PROFILES_ON,
  setupFinishTarget,
  DATABASE_ONLY_DBT_PROJECT,
  databaseOnlyUnavailable,
  draftErrorMessage,
  draftOutcome,
  draftOutcomeFromChecks,
  draftsFromWarehouse,
  existingProjectFromStatus,
  existingRefreshLabel,
  initialModelSource,
  missingEnvironment,
  modelingModeForSource,
  PROPOSAL_HANDOFF_KEY,
  rememberProposalForModeling,
  setupStepTitles,
  stepOneBlocker,
  stepTwoCopy,
  synchronizeExistingProject,
  type ProjectSyncApi,
} from './setup-model-source';

const fresh: DbtOnboardingStatusResponse = { dbt: { configured: false, projectFound: false }, modeling: { enabled: false } };
const dbtProject: DbtOnboardingStatusResponse = { dbt: { configured: true, projectDir: '../jaffle-shop', projectFound: true }, modeling: { enabled: false } };
const warehouseProject: DbtOnboardingStatusResponse = { dbt: { configured: false }, modeling: { enabled: true, mode: 'warehouse-first' } };
const hybridProject: DbtOnboardingStatusResponse = { dbt: { configured: true, projectDir: '.' }, modeling: { enabled: true, mode: 'hybrid' } };
const connections = { default: 'warehouse', connections: { warehouse: { driver: 'postgres', password: '${PG_PASSWORD}' } } };

function report(overrides: Partial<WarehouseDiscoveryReport> = {}): WarehouseDiscoveryReport {
  return {
    catalogFingerprint: 'abc',
    capturedAt: '2026-10-15T00:00:00Z',
    relations: 6,
    domains: [{ id: 'main', name: 'main', existing: false }],
    entities: [
      { id: 'customers', domain: 'main', relation: 'main.customers', grain: 'customer_id' },
      { id: 'orders', domain: 'main', relation: 'main.orders', grain: 'order_id' },
      { id: 'items', domain: 'main', relation: 'main.items', existing: 'items' },
    ],
    relationships: [{ id: 'orders_customers', domain: 'main', from: 'orders', to: 'customers', keys: [{ from: 'customer_id', to: 'customer_id' }], cardinality: 'many_to_one', evidence: [] }],
    existingRelationships: 0,
    validated: true,
    ...overrides,
  };
}

describe('where the data model lives', () => {
  it('a fresh folder asks; a detected dbt project keeps the dbt card', () => {
    expect(existingProjectFromStatus(fresh)).toBeNull();
    expect(initialModelSource({ existing: null })).toBeNull();
    expect(initialModelSource({ existing: null, dbtProjectFound: true })).toBe('dbt');
  });

  it('dbt project: a configured dbt project not built yet sees the dbt card, and continuing turns nothing on', () => {
    const existing = existingProjectFromStatus(dbtProject, connections);
    expect(existing).toMatchObject({ mode: 'dbt-first', label: 'dbt project', dbtConfigured: true, warehouseModeling: false });
    expect(existing?.detail).toBe('dbt project at ../jaffle-shop · connection "warehouse" (postgres)');
    expect(initialModelSource({ existing })).toBe('dbt');
    expect(initialModelSource({ existing, dbtManifestFound: false })).toBe('dbt');
    expect(modelingModeForSource('dbt')).toBeNull();
    expect(draftsFromWarehouse('dbt')).toBe(false);
    expect(stepTwoCopy('dbt', existing).title).toBe('Connect your database');
  });

  it('Database only turns on warehouse-first, reads names first and drafts in the background (onboarding D8)', () => {
    expect(modelingModeForSource('warehouse')).toBe('warehouse-first');
    expect(draftsFromWarehouse('warehouse')).toBe(true);
    expect(stepOneBlocker({ source: 'warehouse', requiresDbtReapply: false, dbtConfigured: false })).toBeNull();
    expect(stepTwoCopy('warehouse', null).description).toContain('then Read these tables');
    expect(stepTwoCopy('warehouse', null).description).toContain('drafts your models in the background');
    expect(stepTwoCopy('warehouse', null).description).not.toContain('Apply and synchronize');
    const existing = existingProjectFromStatus(warehouseProject);
    expect(existing).toMatchObject({ mode: 'warehouse-first', label: 'Database only', warehouseModeling: true });
    expect(initialModelSource({ existing })).toBe('warehouse');
  });

  it('pre-selects the card from what the folder holds (D7)', () => {
    const warehouse = existingProjectFromStatus(warehouseProject);
    // A new Database only project (zlens init found a DuckDB file) opens on Database only…
    expect(initialModelSource({ existing: warehouse, hasDomains: false })).toBe('warehouse');
    // …one whose model is already written opens as an existing project.
    expect(initialModelSource({ existing: warehouse, hasDomains: true })).toBe('existing');
    // A folder with only a database connection and no dbt project: Database only.
    expect(initialModelSource({ existing: null, databaseFileConnection: true })).toBe('warehouse');
    // A configured dbt project not built yet keeps #143's card, even with Domains or a database file.
    expect(initialModelSource({ existing: existingProjectFromStatus(dbtProject), hasDomains: true, databaseFileConnection: true })).toBe('dbt');
    expect(initialModelSource({ existing: null, dbtProjectFound: true, databaseFileConnection: true })).toBe('dbt');
  });

  it('a configured, built dbt project (the Jaffle sample) opens as an existing project (Codex F01)', () => {
    const sample = existingProjectFromStatus({ ...dbtProject, dbt: { ...dbtProject.dbt, projectDir: '.', manifestFound: true } } as typeof dbtProject, connections);
    expect(sample?.detail).toContain('dbt project in this folder');
    expect(initialModelSource({ existing: sample, dbtProjectFound: true, dbtManifestFound: true, hasDomains: true, databaseFileConnection: true })).toBe('existing');
    // dbt + database too, once its dbt project is built.
    expect(initialModelSource({ existing: existingProjectFromStatus(hybridProject), dbtManifestFound: true })).toBe('existing');
    // A detected dbt project that ZLens does not configure yet still opens on dbt.
    expect(initialModelSource({ existing: null, dbtProjectFound: true, dbtManifestFound: true })).toBe('dbt');
    // An update that must reapply the project still wins.
    expect(initialModelSource({ existing: sample, dbtManifestFound: true, requiresDbtReapply: true })).toBe('dbt');
    // Step 2 names the refresh in plain words.
    expect(existingRefreshLabel(sample)).toBe('Refresh dbt data');
    expect(existingRefreshLabel(existingProjectFromStatus(warehouseProject))).toBe('Refresh warehouse tables');
    expect(existingRefreshLabel(existingProjectFromStatus(hybridProject))).toBe('Refresh dbt and warehouse data');
    const copy = stepTwoCopy('existing', sample);
    expect(copy.title).toBe('Check the connection');
    expect(copy.description).toContain('refresh dbt data');
    expect(`${copy.title} ${copy.description}`).not.toMatch(/synchroniz|candidate/i);
  });

  it('Database only is unavailable for a folder that already reads dbt, and says to choose Both', () => {
    const dbtExisting = existingProjectFromStatus(dbtProject);
    const hybridExisting = existingProjectFromStatus(hybridProject);
    const warehouseExisting = existingProjectFromStatus(warehouseProject);
    expect(databaseOnlyUnavailable(null)).toBeNull();
    expect(databaseOnlyUnavailable(warehouseExisting)).toBeNull();
    expect(databaseOnlyUnavailable(dbtExisting)).toBe(DATABASE_ONLY_DBT_PROJECT);
    expect(databaseOnlyUnavailable(hybridExisting)).toBe(DATABASE_ONLY_DBT_PROJECT);
    expect(DATABASE_ONLY_DBT_PROJECT).toContain('Choose Both');
    expect(DATABASE_ONLY_DBT_PROJECT).toContain('create-zlens-app my-analytics --warehouse');
    expect(stepOneBlocker({ source: 'warehouse', requiresDbtReapply: false, dbtConfigured: true, existing: dbtExisting })).toBe(DATABASE_ONLY_DBT_PROJECT);
    expect(stepOneBlocker({ source: 'warehouse', requiresDbtReapply: false, dbtConfigured: false, existing: warehouseExisting })).toBeNull();
    // Both stays the way to add warehouse tables to a dbt project.
    expect(stepOneBlocker({ source: 'both', requiresDbtReapply: false, dbtConfigured: true, existing: dbtExisting })).toBeNull();
  });

  it('Both turns on hybrid, only once the dbt project is applied', () => {
    expect(modelingModeForSource('both')).toBe('hybrid');
    expect(draftsFromWarehouse('both')).toBe(true);
    expect(stepOneBlocker({ source: 'both', requiresDbtReapply: false, dbtConfigured: false })).toMatch(/Apply the dbt project first/);
    expect(stepOneBlocker({ source: 'both', requiresDbtReapply: false, dbtConfigured: true })).toBeNull();
    const existing = existingProjectFromStatus(hybridProject);
    expect(existing).toMatchObject({ mode: 'hybrid', label: 'dbt project and database', dbtConfigured: true, warehouseModeling: true });
    expect(initialModelSource({ existing })).toBe('both');
  });

  it('Open an existing project asks for credentials and skips modeling', () => {
    const existing = existingProjectFromStatus(warehouseProject, connections);
    expect(initialModelSource({ requested: 'existing', existing })).toBe('existing');
    expect(modelingModeForSource('existing')).toBeNull();
    expect(draftsFromWarehouse('existing')).toBe(false);
    expect(setupStepTitles('existing')).toBe('Data model → Connection → optional AI → Finish');
    const copy = stepTwoCopy('existing', existing);
    expect(copy.title).toBe('Check the connection');
    expect(copy.description).toContain('${NAME}');
    // Nothing to open in a folder without a data model: fall back to asking.
    expect(initialModelSource({ requested: 'existing', existing: null })).toBeNull();
  });

  it('an update that must reapply dbt stays on the dbt card', () => {
    expect(initialModelSource({ requiresDbtReapply: true, requested: 'warehouse', existing: null })).toBe('dbt');
    expect(stepOneBlocker({ source: 'dbt', requiresDbtReapply: true, dbtConfigured: true })).toMatch(/Reapply/);
    expect(stepOneBlocker({ source: null, requiresDbtReapply: false, dbtConfigured: false })).toBe('Choose where your data model lives.');
  });
});

describe('Draft my models', () => {
  it('describes a drafted proposal and hands it to Modeling', () => {
    const outcome = draftOutcome({ report: report(), proposal: { id: 'proposal-1' } as ContextAuthoringProposalV1 });
    expect(outcome).toEqual({
      ok: true,
      proposalId: 'proposal-1',
      message: 'Drafted 2 models and 1 join from 6 tables, each join checked on the data. Not saved yet: review and save them in Modeling.',
      domain: 'main',
    });
    const storage = { setItem: vi.fn() };
    rememberProposalForModeling('proposal-1', storage);
    expect(storage.setItem).toHaveBeenCalledWith(PROPOSAL_HANDOFF_KEY, 'proposal-1');
  });

  it('names the new Domain and the staging copies it left out (new-user round 2, Q3)', () => {
    const outcome = draftOutcome({
      report: report({
        domains: [{ id: 'sales', name: 'Sales', existing: true }, { id: 'jaffle_shop', name: 'Jaffle shop', existing: false }],
        stagingHidden: [{ relation: 'dev.stg_customers', finalRelation: 'dev.customers' }],
      }),
      proposal: { id: 'proposal-2' } as ContextAuthoringProposalV1,
    });
    expect(outcome).toMatchObject({ domain: 'Jaffle shop', stagingHidden: [{ relation: 'dev.stg_customers', finalRelation: 'dev.customers' }] });
  });

  it('says which large lake tables were checked on a sample of their files, and lists the notes (open-formats L4)', () => {
    const outcome = draftOutcome({
      report: report({
        validated: true,
        readNotes: [
          { relation: 'memory.main.eth_transactions', kind: 'sampled', text: 'eth_transactions: checked on 6 of 4,130 files spread across it, about 5.3 million of 3.7 billion rows. What the draft says of it holds in that sample.' },
          { relation: 'memory.main.eth_transactions', kind: 'skipped', text: 'eth_transactions: 2 checks that look values up in it skipped.' },
        ],
      }),
      proposal: { id: 'proposal-3' } as ContextAuthoringProposalV1,
    });
    expect(outcome.message).toMatch(/, each join checked on the data \(1 large table on a sample of its files\)\. Not saved yet/);
    expect(outcome.readNotes).toHaveLength(2);
  });

  it('says the same of the drafts the background checks wrote (onboarding design D8)', () => {
    const outcome = draftOutcomeFromChecks({
      state: 'done',
      proposalId: 'proposal-4',
      drafted: 2,
      summary: {
        models: 2,
        joins: 1,
        relations: 6,
        validated: true,
        sampled: 1,
        domain: 'Jaffle shop',
        stagingHidden: [{ relation: 'dev.stg_customers', finalRelation: 'dev.customers' }],
        readNotes: ['ORDERS: checked on a block sample of about 10 million of 1.2 billion rows.'],
      },
    });
    expect(outcome).toEqual({
      ok: true,
      proposalId: 'proposal-4',
      message: 'Drafted 2 models and 1 join from 6 tables, each join checked on the data (1 large table on a sample of its rows). Not saved yet: review and save them in Modeling.',
      domain: 'Jaffle shop',
      stagingHidden: [{ relation: 'dev.stg_customers', finalRelation: 'dev.customers' }],
      readNotes: ['ORDERS: checked on a block sample of about 10 million of 1.2 billion rows.'],
    });
    // Nothing yet while the checks run, or when they are off; plain words when they stop or fail.
    expect(draftOutcomeFromChecks({ state: 'running' })).toBeNull();
    expect(draftOutcomeFromChecks({ state: 'off' })).toBeNull();
    expect(draftOutcomeFromChecks(undefined)).toBeNull();
    expect(draftOutcomeFromChecks({ state: 'stopped' })).toEqual({ ok: true, message: 'The data checks were stopped. Draft my models carries on from where they stopped.' });
    expect(draftOutcomeFromChecks({ state: 'failed', error: 'warehouse suspended' })).toEqual({ ok: false, message: 'The data checks did not finish: warehouse suspended. Draft my models tries again from where they stopped.' });
    expect(draftOutcomeFromChecks({ state: 'done', summary: { models: 0, joins: 0, relations: 6, validated: true, sampled: 0 } })).toEqual({ ok: true, message: 'Nothing new to draft: the 6 tables read and their joins are already modeled.' });
    // Over the draft budget: says how many tables wait for Modeling.
    expect(draftOutcomeFromChecks({ state: 'done', proposalId: 'p', summary: { models: 150, joins: 200, relations: 1005, validated: true, sampled: 0, leftOut: 855 } })?.message)
      .toBe('Drafted 150 models and 200 joins from 1005 tables, each join checked on the data. 855 tables were not drafted this time: draft them from Modeling. Not saved yet: review and save them in Modeling.');
    // A state written before the summary existed still says what was drafted.
    expect(draftOutcomeFromChecks({ state: 'done', proposalId: 'p', drafted: 3 })?.message).toBe('Drafted 3 models, each join checked on the data. Not saved yet: review and save them in Modeling.');
  });

  it('says honestly what ZLens does with rows, and never "never their rows"', () => {
    expect(ROWS_PRIVACY).toBe('ZLens reads table structure and counts rows to check keys. Sample rows are shown only to you, on this computer. Nothing is sent anywhere unless you turn on value profiles for AI answers.');
    expect(stepTwoCopy('warehouse', null).description).toContain(ROWS_PRIVACY);
    expect(ROWS_PRIVACY_SHORT).toBe('Reads structure and counts rows to check keys; sample rows stay on this computer. Nothing is sent unless you turn on value profiles.');
    expect(rowsPrivacy()).toBe(ROWS_PRIVACY);
    expect(rowsPrivacy(false, true)).toBe(ROWS_PRIVACY_SHORT);
  });

  it('says what is sent when value profiles are on', () => {
    expect(rowsPrivacy(true)).toBe('ZLens reads table structure and counts rows to check keys. Sample rows are shown only to you, on this computer. Value profiles are on: a few column values are sent to your AI provider.');
    expect(rowsPrivacy(true, true)).toBe('Reads structure and counts rows to check keys; sample rows stay on this computer. Value profiles are on: a few column values are sent to your AI provider.');
    expect(stepTwoCopy('warehouse', null, true).description).toContain(VALUE_PROFILES_ON);
    expect(stepTwoCopy('warehouse', null, true).description).not.toContain('Nothing is sent');
    for (const option of MODEL_SOURCE_OPTIONS) expect(option.body).not.toMatch(/never (their )?rows/);
  });

  it('says when there is nothing new to draft', () => {
    expect(draftOutcome({ report: report({ relations: 1 }), proposal: null }).message).toBe('Nothing new to draft: the 1 table in the warehouse catalog and their joins are already modeled.');
  });

  it('turns a missing catalog into the next step', () => {
    expect(draftErrorMessage(Object.assign(new Error('x'), { code: 'WAREHOUSE_CATALOG_MISSING' }))).toBe('Choose schemas and Apply and synchronize first; drafting reads the synchronized tables.');
    expect(draftErrorMessage(new Error('boom'))).toBe('boom');
  });
});

describe('synchronize an existing project', () => {
  const scope = (mode: 'dbt_relations' | 'selected_scopes' | 'dbt_plus_selected', schemas: string[]) => ({
    scope: { version: 1 as const, connectionId: 'warehouse', driver: 'postgres', mode, scopes: schemas.length ? [{ catalogOrDatabase: 'analytics', schemas }] : [], relations: [], scopeFingerprint: 'f' },
    status: { state: 'ready' as const, relationCount: 12, columnCount: 80, scopes: [] },
  });
  const fakeApi = (overrides: Partial<ProjectSyncApi> = {}): ProjectSyncApi => ({
    previewDbtOnboarding: vi.fn(async () => ({ fingerprint: 'fp', counts: { models: 9 } })),
    refreshDbtOnboarding: vi.fn(async () => ({})),
    getConnectionMetadataScope: vi.fn(async () => scope('selected_scopes', ['sales'])),
    refreshConnectionMetadata: vi.fn(async () => ({ status: scope('selected_scopes', ['sales']).status, warehouseCatalog: { path: '.dql/warehouse-catalog.json', relations: 12 } })),
    ...overrides,
  });

  it('a warehouse-first project re-reads its saved schemas only', async () => {
    const syncApi = fakeApi();
    const steps = await synchronizeExistingProject(existingProjectFromStatus(warehouseProject)!, 'warehouse', syncApi);
    expect(steps).toEqual([{ kind: 'warehouse', ok: true, message: 'Warehouse tables refreshed · 12 tables and views.' }]);
    expect(syncApi.previewDbtOnboarding).not.toHaveBeenCalled();
    expect(syncApi.refreshConnectionMetadata).toHaveBeenCalledWith('warehouse');
  });

  it('a dbt project rebuilds its snapshot from the configured project', async () => {
    const syncApi = fakeApi();
    const steps = await synchronizeExistingProject(existingProjectFromStatus(dbtProject)!, 'warehouse', syncApi);
    expect(steps).toEqual([{ kind: 'dbt', ok: true, message: 'dbt data refreshed · 9 models. Search indexes update in the background.' }]);
    expect(syncApi.refreshDbtOnboarding).toHaveBeenCalledWith({ expectedFingerprint: 'fp' });
    expect(syncApi.refreshConnectionMetadata).not.toHaveBeenCalled();
  });

  it('a hybrid project does both, and one failure does not hide the other', async () => {
    const syncApi = fakeApi({ previewDbtOnboarding: vi.fn(async () => { throw new Error('dbt manifest.json is missing'); }) });
    const steps = await synchronizeExistingProject(existingProjectFromStatus(hybridProject)!, 'warehouse', syncApi);
    expect(steps).toEqual([
      { kind: 'dbt', ok: false, message: 'dbt project: dbt manifest.json is missing' },
      { kind: 'warehouse', ok: true, message: 'Warehouse tables refreshed · 12 tables and views.' },
    ]);
  });

  it('asks for schemas when none are saved yet', async () => {
    const syncApi = fakeApi({ getConnectionMetadataScope: vi.fn(async () => scope('selected_scopes', [])) });
    const steps = await synchronizeExistingProject(existingProjectFromStatus(warehouseProject)!, 'warehouse', syncApi);
    expect(steps[0]).toMatchObject({ kind: 'warehouse', ok: false });
    expect(steps[0]!.message).toContain('Apply and synchronize');
    expect(syncApi.refreshConnectionMetadata).not.toHaveBeenCalled();
  });

  it('asks for unset environment variables before reading anything', async () => {
    const syncApi = fakeApi();
    const steps = await synchronizeExistingProject(existingProjectFromStatus(warehouseProject)!, 'warehouse', syncApi, [
      { name: 'PGHOST', set: true },
      { name: 'PGPASSWORD', set: false },
    ]);
    expect(steps).toEqual([{ kind: 'warehouse', ok: false, message: 'Set PGPASSWORD in the shell that starts zlens notebook, restart it, then refresh.' }]);
    expect(syncApi.getConnectionMetadataScope).not.toHaveBeenCalled();
    expect(missingEnvironment([{ name: 'A', set: true }, { name: 'B', set: false }])).toEqual(['B']);
    expect(missingEnvironment(undefined)).toEqual([]);
  });

  it('needs a connection for the warehouse part', async () => {
    const steps = await synchronizeExistingProject(existingProjectFromStatus(warehouseProject)!, null, fakeApi());
    expect(steps).toEqual([{ kind: 'warehouse', ok: false, message: 'Add and test a database connection first.' }]);
  });
});

describe('where Finish setup goes', () => {
  it('goes where the highlighted start card says: Apps unless models were drafted', () => {
    expect(setupFinishTarget({ drafted: false })).toEqual({ target: 'apps', action: 'Build an App' });
    expect(setupFinishTarget({ drafted: true })).toEqual({ target: 'domains', action: 'Open Modeling' });
  });
});

describe('Back from "Ready to ask" in the app\'s setup (A3, V18 p25)', () => {
  it('stays on "Choose your data" for the read already done; a read started or watched there moves on', () => {
    // Back: the read card opens again, finds the same read done, and setup must not jump back.
    expect(advancesAfterRead({ watched: false, cameBack: true })).toBe(false);
    // A new read after Back moves on when it is done.
    expect(advancesAfterRead({ watched: true, cameBack: true })).toBe(true);
    // Setup opened (or reloaded) with the read done, or the read run on this page: it moves on, as before.
    expect(advancesAfterRead({ watched: false, cameBack: false })).toBe(true);
    expect(advancesAfterRead({ watched: true, cameBack: false })).toBe(true);
  });
});
