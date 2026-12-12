import React, { useEffect, useMemo, useState } from 'react';
import { ZLensMark } from '../shell/ZLensMark';
import { ArrowLeft, ArrowRight, Boxes, FileInput, FileText, LayoutDashboard, MessageCircleQuestion, Sparkles } from 'lucide-react';
import { POWERBI_MIGRATION_WORDS, requestPowerBiMigration } from '../block-studio/migration-start';
import { api, type ProviderSettings, type SetupLaunchResponse, type WaitingWarehouseDrafts, type WarehouseCatalogSummary, type WarehouseSetupStatus } from '../../api/client';
import { isSnowflakeApp } from '../../snowflake-app/snowflake-app-mode';
import { useNotebook } from '../../store/NotebookStore';
import { themes } from '../../themes/notebook-theme';
import { ConnectionPanel } from '../panels/ConnectionPanel';
import { ConnectionRuntimeSettings } from '../settings/SettingsPage';
import { DbtProjectEditor, type DbtProjectConfigured } from '../settings/DbtProjectEditor';
import { DraftMeaningsCard } from '../modeling/MeaningsPanel';
import { DraftModelsCard, ExistingProjectSyncCard, ModelSourceChooser } from './ModelSourceChooser';
import { SemanticViewImportCard } from './SemanticViewImportCard';
import {
  draftErrorMessage,
  draftOutcome,
  draftOutcomeFromChecks,
  draftsFromWarehouse,
  advancesAfterRead,
  existingProjectFromStatus,
  initialModelSource,
  modelingModeForSource,
  rememberProposalForModeling,
  rowsPrivacy,
  setupFinishTarget,
  setupStepTitles,
  type SetupStartTarget,
  stepOneBlocker,
  databaseOnlyUnavailable,
  stepTwoCopy,
  synchronizeExistingProject,
  type DraftOutcome,
  type ExistingProject,
  type ModelSource,
  type ProjectSyncStep,
} from './setup-model-source';
import { requestBuildNewApp } from '../apps/app-library-launch';
import { aiTurnedOff } from '../settings/provider-choices';

type SetupState = 'missing' | 'configured' | 'passed';
type SetupTarget = SetupStartTarget;

function hasRealConnection(connections: Record<string, unknown>): boolean {
  return Object.values(connections).some((value) => {
    if (!value || typeof value !== 'object') return false;
    const connection = value as Record<string, unknown>;
    const driver = String(connection.driver ?? connection.type ?? '').toLowerCase();
    if (driver !== 'duckdb') return Boolean(driver);
    const filepath = String(connection.filepath ?? connection.path ?? '').trim();
    return Boolean(filepath && filepath !== ':memory:');
  });
}

/** The default connection is a database file (DuckDB or SQLite with a path) or a folder of data files. */
function databaseFileConnection(info: { default?: string; connections?: Record<string, unknown> }): boolean {
  const connection = info.default ? info.connections?.[info.default] : undefined;
  if (!connection || typeof connection !== 'object') return false;
  const record = connection as Record<string, unknown>;
  const driver = String(record.driver ?? record.type ?? '').toLowerCase();
  const filepath = String(record.filepath ?? record.path ?? '').trim();
  if (driver === 'file') return String(record.dataFolder ?? '').trim() !== '';
  return (driver === 'duckdb' || driver === 'sqlite') && Boolean(filepath) && filepath !== ':memory:';
}

function providerSummary(provider: ProviderSettings | null): string {
  if (!provider) return 'No AI provider configured.';
  return `${provider.label}${provider.model ? ` · ${provider.model}` : ''}`;
}

export function SetupOnboarding({
  launch,
  onAcknowledged,
}: {
  launch?: SetupLaunchResponse;
  onAcknowledged?: () => void;
}) {
  const { state, dispatch } = useNotebook();
  const t = themes[state.themeMode];
  // The ZLens app for Snowflake (onboarding design P3, decision D1): its connection is set up and its AI is Cortex,
  // so the wizard asks only what ZLens reads (step 2), then where to start (step 4).
  const appSetup = Boolean(launch?.snowflakeAppManaged) || isSnowflakeApp();
  const [step, setStep] = useState(appSetup ? 2 : 1);
  // The person went Back from "Ready to ask" to "Choose your data" (A3, V18 p25).
  const [cameBackToChoose, setCameBackToChoose] = useState(false);
  const [readStatus, setReadStatus] = useState<WarehouseSetupStatus | null>(null);
  const [checkStarting, setCheckStarting] = useState(false);
  // "Show staging tables" as just ticked, before the checks it starts say so.
  const [stagingWanted, setStagingWanted] = useState<boolean | null>(null);
  const [loading, setLoading] = useState(true);
  const [projectState, setProjectState] = useState<SetupState>('missing');
  const [databaseState, setDatabaseState] = useState<SetupState>('missing');
  const [aiState, setAiState] = useState<SetupState>('missing');
  const [projectDetail, setProjectDetail] = useState('Choose a local dbt project or Git repository.');
  const [databaseDetail, setDatabaseDetail] = useState('Import a dbt profile or enter warehouse credentials.');
  const [aiProvider, setAiProvider] = useState<ProviderSettings | null>(null);
  const [aiSkipped, setAiSkipped] = useState(false);
  // This install allows no model at all (ZLENS_MODEL_PROVIDERS=none): there is nothing to connect later.
  const [aiOffHere, setAiOffHere] = useState(false);
  const [acknowledging, setAcknowledging] = useState(false);
  const [upgradeReapplied, setUpgradeReapplied] = useState(!launch?.requiresDbtReapply);
  const [acknowledgeError, setAcknowledgeError] = useState<string | null>(null);
  // Step 1, "Where does your data model live?" (RFC 0007 §8): dbt, the
  // database's own tables, both, or a project this folder already is.
  const [source, setSource] = useState<ModelSource | null>(null);
  const [existing, setExisting] = useState<ExistingProject | null>(null);
  const [connectionId, setConnectionId] = useState<string | null>(null);
  const [continuing, setContinuing] = useState(false);
  const [continueError, setContinueError] = useState<string | null>(null);
  const [catalogReady, setCatalogReady] = useState(false);
  const [drafting, setDrafting] = useState(false);
  const [draft, setDraft] = useState<DraftOutcome | null>(null);
  // Drafts are kept on the server until saved or discarded (new-user round 2, Q3).
  const [waitingDrafts, setWaitingDrafts] = useState<WaitingWarehouseDrafts | null>(null);
  const [includeStaging, setIncludeStaging] = useState(false);
  const [domainName, setDomainName] = useState<string | null>(null);
  // Value profiles on: the rows sentence says a few column values reach the AI provider.
  const [valueProfileOn, setValueProfileOn] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [syncSteps, setSyncSteps] = useState<ProjectSyncStep[] | null>(null);
  const [environment, setEnvironment] = useState<Array<{ name: string; set: boolean }>>([]);
  const requestedSource = state.setupModelSource;

  const requiresUpgradeReapply = Boolean(
    launch?.reason === 'version_upgrade'
    && launch.requiresDbtReapply
    && !upgradeReapplied,
  );

  useEffect(() => {
    setUpgradeReapplied(!launch?.requiresDbtReapply);
    setAcknowledgeError(null);
    if (launch?.requiresDbtReapply) {
      setStep(1);
      setSource('dbt');
    }
  }, [launch?.requiresDbtReapply, launch?.version]);

  useEffect(() => {
    let alive = true;
    void Promise.all([
      api.getOnboardingStatus().catch(() => null),
      api.getBlockStudioDbtStatus().catch(() => null),
      api.getConnections().catch(() => null),
      api.getProviderSettings().catch(() => null),
      api.getSetupProgress().catch(() => null),
      api.getWaitingWarehouseDrafts().catch(() => null),
    ]).then(([onboarding, dbt, connectionInfo, providerInfo, progress, waiting]) => {
      if (!alive) return;
      setWaitingDrafts(waiting);
      if (onboarding?.dbt?.configured || (dbt?.configured && dbt.artifacts.manifest.exists)) {
        setProjectState(onboarding?.modeling?.snapshotState === 'ready' ? 'passed' : 'configured');
        setProjectDetail(onboarding?.preparation?.message || onboarding?.dbt?.repoUrl || onboarding?.dbt?.projectDir || dbt?.projectPath || 'dbt project configured');
      }
      const realConnection = Boolean(connectionInfo && hasRealConnection(connectionInfo.connections ?? {}));
      if (connectionInfo && realConnection) {
        setDatabaseState('configured');
        const active = connectionInfo.connections?.[connectionInfo.default];
        const driver = active && typeof active === 'object'
          ? String((active as Record<string, unknown>).driver ?? (active as Record<string, unknown>).type ?? 'Database')
          : 'Database';
        setDatabaseDetail(`${driver} configured — test to verify reachability.`);
        setConnectionId(connectionInfo.default);
      }
      setEnvironment(connectionInfo?.environmentReferences ?? []);
      setAiOffHere(aiTurnedOff(providerInfo?.providers ?? []));
      setValueProfileOn(connectionInfo?.valueProfile === true);
      const catalog = (connectionInfo as { warehouseCatalog?: WarehouseCatalogSummary } | null)?.warehouseCatalog;
      if (catalog?.relations && !catalog.error) setCatalogReady(true);
      const project = existingProjectFromStatus(onboarding, realConnection ? connectionInfo : null);
      setExisting(project);
      // A restart resumes where setup was left (design D7), unless an update must reapply dbt first.
      const resume = progress && !launch?.requiresDbtReapply ? progress : null;
      if (appSetup) {
        setSource('warehouse');
        setProjectState('configured');
        setProjectDetail('Database only · no dbt project');
        if (resume?.step === 4) setStep(4);
        return;
      }
      setSource((current) => current ?? resume?.source ?? initialModelSource({
        requested: requestedSource,
        requiresDbtReapply: Boolean(launch?.requiresDbtReapply),
        existing: project,
        dbtProjectFound: Boolean(onboarding?.dbt?.projectFound),
        dbtManifestFound: Boolean(onboarding?.dbt?.manifestFound || dbt?.artifacts.manifest.exists),
        hasDomains: (onboarding?.domains?.count ?? 0) > 0,
        databaseFileConnection: Boolean(connectionInfo && databaseFileConnection(connectionInfo)),
      }));
      if (resume) {
        setStep(resume.step);
        if (resume.aiSkipped) setAiSkipped(true);
        if (resume.draft) setDraft(resume.draft);
        if (resume.source === 'warehouse') {
          setProjectState('configured');
          setProjectDetail('Database only · no dbt project');
        }
      }
      const provider = providerInfo?.providers.find((candidate) => candidate.active && candidate.configured)
        ?? providerInfo?.providers.find((candidate) => candidate.enabled && candidate.configured)
        ?? null;
      if (provider) {
        setAiProvider(provider);
        setAiState('configured');
      }
    }).finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, []);

  // Save the step and answers so a restart resumes here (design D7).
  useEffect(() => {
    if (loading) return;
    void api.saveSetupProgress({
      step: step as 1 | 2 | 3 | 4,
      ...(source ? { source } : {}),
      ...(aiSkipped ? { aiSkipped } : {}),
      ...(draft ? { draft } : {}),
    }).catch(() => undefined);
  }, [loading, step, source, aiSkipped, draft]);

  const acknowledge = async (): Promise<boolean> => {
    setAcknowledging(true);
    setAcknowledgeError(null);
    try {
      await api.acknowledgeSetupLaunch();
      onAcknowledged?.();
      return true;
    } catch (error) {
      setAcknowledgeError(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      setAcknowledging(false);
    }
  };
  const close = () => {
    if (acknowledging || requiresUpgradeReapply) return;
    void acknowledge().then((acknowledged) => {
      if (acknowledged) dispatch({ type: 'CLOSE_SETUP' });
    });
  };
  const finishTo = (target: SetupTarget) => {
    if (acknowledging || requiresUpgradeReapply) return;
    void acknowledge().then((acknowledged) => {
      if (!acknowledged) return;
      // "Build an App" opens the new App form, not only the library (new-user round 2, problem 10).
      if (target === 'apps') requestBuildNewApp();
      dispatch({ type: 'SET_MAIN_VIEW', view: target });
      if (target === 'notebook') dispatch({ type: 'OPEN_NEW_NOTEBOOK_MODAL' });
      dispatch({ type: 'CLOSE_SETUP' });
    });
  };
  // "Migrate a Power BI report" (M8): Import opens on Upload files for the .pbix.
  const finishToMigration = () => {
    if (acknowledging || requiresUpgradeReapply) return;
    void acknowledge().then((acknowledged) => {
      if (!acknowledged) return;
      requestPowerBiMigration();
      dispatch({ type: 'OPEN_BLOCK_IMPORT' });
      dispatch({ type: 'CLOSE_SETUP' });
    });
  };
  const onProjectConfigured = (project: DbtProjectConfigured) => {
    setUpgradeReapplied(true);
    setProjectState(project.readiness === 'ready' ? 'passed' : 'configured');
    setProjectDetail(project.readinessDetail || `${project.name} · ${project.summary}`);
  };
  const onProviderConfigured = (provider: ProviderSettings) => {
    setAiSkipped(false);
    setAiState('passed');
    setAiProvider(provider);
  };

  const chooseSource = (next: ModelSource) => {
    setSource(next);
    setContinueError(null);
  };
  const stepOneBlocked = stepOneBlocker({
    source,
    requiresDbtReapply: requiresUpgradeReapply,
    dbtConfigured: projectState !== 'missing',
    existing,
  });
  /** Leave step 1: turn on warehouse-first or hybrid modeling when the answer needs it. */
  const continueFromStepOne = async () => {
    if (!source || stepOneBlocked) return;
    const mode = modelingModeForSource(source);
    if (!mode) {
      setStep(2);
      return;
    }
    setContinuing(true);
    setContinueError(null);
    try {
      await api.enableWarehouseModeling(mode);
      if (source === 'warehouse') {
        setProjectState('configured');
        setProjectDetail('Database only · no dbt project');
      }
      setStep(2);
    } catch (error) {
      setContinueError(error instanceof Error ? error.message : String(error));
    } finally {
      setContinuing(false);
    }
  };
  const draftModels = async (options: { includeStaging?: boolean; domain?: string | null } = {}) => {
    const staging = options.includeStaging ?? includeStaging;
    const domain = options.domain === undefined ? domainName : options.domain;
    setDrafting(true);
    setDraft(null);
    try {
      const outcome = draftOutcome(await api.draftWarehouseModel({ validate: true, ...(staging ? { includeStaging: true } : {}), ...(domain ? { domain } : {}) }));
      if (outcome.proposalId) rememberProposalForModeling(outcome.proposalId);
      setDraft(outcome);
    } catch (error) {
      setDraft({ ok: false, message: draftErrorMessage(error) });
    } finally {
      setWaitingDrafts(await api.getWaitingWarehouseDrafts().catch(() => null));
      setDrafting(false);
    }
  };
  const toggleStaging = (include: boolean) => {
    setIncludeStaging(include);
    void draftModels({ includeStaging: include });
  };
  const renameDomain = (name: string) => {
    setDomainName(name);
    void draftModels({ domain: name });
  };
  const synchronize = async () => {
    if (!existing) return;
    setSyncing(true);
    setSyncSteps(null);
    try {
      const latest = await api.getConnections().catch(() => null);
      const references = latest?.environmentReferences ?? environment;
      setEnvironment(references);
      setSyncSteps(await synchronizeExistingProject(existing, latest?.default ?? connectionId, api, references));
    } finally {
      setSyncing(false);
    }
  };

  // Database only on a laptop (onboarding design D8): the same two stages as the app. Read these tables reads
  // names; the background checks draft the models, and this card follows them instead of drafting itself.
  const ossStaged = !appSetup && source === 'warehouse';
  const setupConnection = readStatus?.setup?.connectionId ?? connectionId;
  const checksRunning = ossStaged && readStatus?.stage === 'checking';
  useEffect(() => {
    if (!ossStaged || !setupConnection || readStatus?.stage !== 'checking') return;
    let alive = true;
    const timer = window.setInterval(() => {
      void api.getWarehouseSetup(setupConnection).then((next) => {
        if (!alive) return;
        setReadStatus(next);
      }).catch(() => undefined);
    }, 1_500);
    return () => { alive = false; window.clearInterval(timer); };
  }, [ossStaged, setupConnection, readStatus?.stage]);
  // New drafts from the checks: Modeling opens them for review, and the card counts what waits.
  const checkedProposal = ossStaged ? readStatus?.setup?.checks?.proposalId : undefined;
  useEffect(() => {
    if (!checkedProposal) return;
    let alive = true;
    rememberProposalForModeling(checkedProposal);
    void api.getWaitingWarehouseDrafts().then((waiting) => alive && setWaitingDrafts(waiting)).catch(() => undefined);
    return () => { alive = false; };
  }, [checkedProposal]);
  const checkDraft = ossStaged ? draftOutcomeFromChecks(readStatus?.setup?.checks) : null;
  const shownDraft = ossStaged ? checkDraft : draft;
  const stagedIncludeStaging = stagingWanted ?? readStatus?.setup?.draft?.includeStaging === true;
  /** Start the background checks again: Draft my models, Rename, Show staging tables (they resume from what is kept). */
  const recheck = async (options: { domain?: string; includeStaging?: boolean } = {}) => {
    if (!setupConnection) return;
    setCheckStarting(true);
    try {
      setReadStatus(await api.startSetupCheck(setupConnection, options));
    } catch (error) {
      setDraft({ ok: false, message: draftErrorMessage(error) });
    } finally {
      setCheckStarting(false);
    }
  };
  const drafted = Boolean(shownDraft?.proposalId || waitingDrafts) || checksRunning;
  const stepTwo = appSetup
    ? {
      title: 'Choose your data',
      description: 'Tick the schemas ZLens reads. It reads names, types, comments and keys first, with no table scanned, so you can ask within minutes; the data checks run in the background. You can add schemas later in Settings » Database.',
    }
    : stepTwoCopy(source, existing, valueProfileOn);
  const readRelations = readStatus?.setup?.read.relations;
  // Back from "Ready to ask" stays on "Choose your data" (A3): only a read started or watched there moves on again.
  const onReadReady = (status: WarehouseSetupStatus, watched: boolean) => {
    setReadStatus(status);
    setDatabaseState('passed');
    if (!advancesAfterRead({ watched, cameBack: cameBackToChoose })) return;
    setCameBackToChoose(false);
    setStep(4);
  };
  // On a laptop the wizard stays on this step: the drafts card follows the checks, and Continue moves on.
  const onOssReadReady = (status: WarehouseSetupStatus) => {
    setReadStatus(status);
    setDatabaseState('passed');
    setCatalogReady(true);
  };
  const hint = useMemo(() => {
    if (loading) return 'Loading existing project-local configuration…';
    if (step === 1) {
      if (requiresUpgradeReapply) return `Required for ZLens ${launch?.version}: Preview and Reapply the prefilled dbt project.`;
      if (stepOneBlocked) return stepOneBlocked;
      if (source === 'warehouse') return `Database only · ${rowsPrivacy(valueProfileOn, true)}`;
      if (source === 'existing') return `Existing project · ${existing?.label ?? 'configured'}`;
      return projectState === 'missing'
        ? 'Preview before applying; existing dbt settings stay untouched.'
        : `${projectState === 'passed' ? 'Ready' : 'Configured'} · ${projectDetail}`;
    }
    if (step === 2) {
      if (appSetup) return readStatus ? 'Ready to ask · the data checks run in the background.' : 'Read these tables to continue.';
      if (draftsFromWarehouse(source) && shownDraft?.ok && shownDraft.proposalId) return 'Models drafted · review and certify them in Modeling.';
      if (checksRunning) return 'Ready to ask · the data checks draft your models in the background.';
      return databaseState === 'passed' ? `Test passed · ${databaseDetail}` : databaseState === 'configured' ? databaseDetail : 'A failed test rolls back to the previous connection.';
    }
    if (step === 3) return aiSkipped ? 'AI skipped · connect a provider later in Settings.' : aiState === 'missing' ? 'Optional · skip for now or configure a provider.' : `${aiState === 'passed' ? 'Test passed' : 'Configured'} · ${providerSummary(aiProvider)}`;
    return 'Setup complete';
  }, [aiProvider, aiSkipped, aiState, appSetup, checksRunning, databaseDetail, databaseState, shownDraft, existing, launch?.version, loading, projectDetail, projectState, readStatus, requiresUpgradeReapply, source, step, stepOneBlocked, valueProfileOn]);

  const supportingText = t.textSecondary;
  const primaryButton: React.CSSProperties = {
    display: 'inline-flex', alignItems: 'center', gap: 7, height: 34, padding: '0 16px',
    borderRadius: 8, border: 'none', background: t.accent, color: '#fff', fontSize: 12.5,
    fontWeight: 700, cursor: 'pointer', fontFamily: t.font,
  };
  const secondaryButton: React.CSSProperties = {
    display: 'inline-flex', alignItems: 'center', gap: 7, height: 34, padding: '0 14px',
    borderRadius: 8, border: `1px solid ${t.headerBorder}`, background: t.cellBg,
    color: t.textSecondary, fontSize: 12.5, fontWeight: 650, cursor: 'pointer', fontFamily: t.font,
  };
  const launchTitle = launch?.reason === 'version_upgrade'
    ? `ZLens ${launch.version} update review`
    : launch?.reason === 'first_install'
      ? `Welcome to ZLens ${launch.version}`
      : 'Guided Setup';
  const launchNotice = launch?.reason === 'version_upgrade'
    ? requiresUpgradeReapply
      ? `ZLens was updated${launch.acknowledgedVersion ? ` from ${launch.acknowledgedVersion}` : ''} to ${launch.version}. Reapply the prefilled dbt project to rebuild its OSS governed snapshot with this version. Saved paths and credentials remain unchanged until Apply succeeds.`
      : `ZLens was updated${launch.acknowledgedVersion ? ` from ${launch.acknowledgedVersion}` : ''} to ${launch.version}. The dbt project was reapplied with this version; review the remaining saved connections before finishing.`
    : launch?.reason === 'first_install'
      ? appSetup
        ? 'ZLens is running in your Snowflake account. Choose the data it reads: it reads names first, so you can ask right away, and checks the data in the background.'
        : `ZLens ${launch.version} is installed. Tell it where your data model lives and connect the database before entering the workspace; AI remains optional.`
      : null;
  const nextDisabled = (step === 1 && (Boolean(stepOneBlocked) || continuing || loading)) || (appSetup && step === 2 && !readStatus);
  const nextLabel = step === 1
    ? (continuing ? 'Setting up…' : source === 'existing' ? 'Continue to credentials' : 'Continue to database')
    : step === 2 ? (appSetup ? 'Continue' : 'Continue to optional AI') : 'Continue to finish';
  // "Finish setup" goes where the highlighted start card says; in the app, Ask (names are read, Ask works).
  const finish = appSetup ? { target: 'ask' as SetupTarget, action: 'Open Ask' } : setupFinishTarget({ drafted });
  const finishTarget: SetupTarget = finish.target;
  const firstStep = appSetup ? 2 : 1;
  const shownSteps = appSetup ? [2, 4] : [1, 2, 3, 4];
  const shownStep = shownSteps.indexOf(step) + 1;

  return (
    <div role="dialog" aria-modal="true" aria-label="Guided Setup" style={{ position: 'fixed', inset: 0, zIndex: 1000, background: t.appBg, color: t.textPrimary, display: 'flex', flexDirection: 'column', fontFamily: t.font }}>
      <header style={{ height: 54, flexShrink: 0, borderBottom: `1px solid ${t.headerBorder}`, background: t.headerBg, display: 'flex', alignItems: 'center', gap: 11, padding: '0 20px' }}>
        <span style={{ display: 'inline-flex', color: t.textPrimary, flexShrink: 0 }}><ZLensMark size={27} /></span>
        <div>
          <div style={{ fontSize: 13.5, fontWeight: 700 }}>{launchTitle}</div>
          <div style={{ fontSize: 10.5, color: t.textMuted }}>{appSetup ? 'Choose your data → Start' : setupStepTitles(source)}</div>
        </div>
        <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 10 }}>
          <span style={{ fontSize: 11.5, color: t.textMuted }}>Step {shownStep} of {shownSteps.length}</span>
          <div style={{ display: 'flex', gap: 4 }} aria-hidden>
            {shownSteps.map((number) => <span key={number} style={{ width: 23, height: 4, borderRadius: 999, background: number <= step ? t.accent : t.pillBg }} />)}
          </div>
        </div>
      </header>

      <main style={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
        <div style={{ width: 'min(760px, calc(100% - 36px))', margin: '0 auto', padding: '26px 0 34px' }}>
          {launchNotice ? (
            <div style={{ marginBottom: 18, border: '1px solid var(--status-info-border)', background: 'var(--status-info-bg)', borderRadius: 10, padding: '11px 13px', color: supportingText, fontSize: 11.5, lineHeight: 1.55 }}>
              {launchNotice}
            </div>
          ) : null}
          {step === 1 ? (
            <SetupSection eyebrow="Step 1 of 4" title="Where does your data model live?" description="ZLens works on a dbt project or straight on your database. You can add the other later in Settings." t={t}>
              {loading ? null : (
                <ModelSourceChooser value={source} onChange={chooseSource} existing={existing} dbtOnly={requiresUpgradeReapply} t={t} />
              )}
              {source === 'dbt' || source === 'both' ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div>
                    <h3 style={{ margin: 0, fontSize: 14.5, fontWeight: 750, color: t.textPrimary }}>Connect your dbt project</h3>
                    <div style={{ marginTop: 4, fontSize: 11.5, color: supportingText, lineHeight: 1.55 }}>
                      {source === 'both'
                        ? "Preview a local project or Git repository and apply it. The next step adds the warehouse schemas dbt doesn't cover."
                        : 'Preview a local project or Git repository, then apply it only after the manifest is valid.'}
                    </div>
                  </div>
                  <DbtProjectEditor compact reapplyRequired={requiresUpgradeReapply} onConfigured={onProjectConfigured} />
                </div>
              ) : null}
              {source === 'warehouse' ? (
                <div style={{ border: `1px solid ${t.headerBorder}`, background: t.cellBg, borderRadius: 10, padding: '12px 13px', fontSize: 11.5, color: supportingText, lineHeight: 1.55 }}>
                  {databaseOnlyUnavailable(existing)
                    ? databaseOnlyUnavailable(existing)
                    : <><strong style={{ color: t.textPrimary }}>Next:</strong> connect your database, choose the schemas to model, then Read these tables. ZLens reads names first, then checks the data and drafts your models in the background. You review and certify the drafts in Modeling before Ask relies on them.</>}
                </div>
              ) : null}
              {continueError ? <div role="alert" style={{ color: 'var(--status-error)', fontSize: 11.5, lineHeight: 1.5 }}>{continueError}</div> : null}
            </SetupSection>
          ) : null}

          {step === 2 ? (
            <SetupSection eyebrow={`Step ${shownStep} of ${shownSteps.length}`} title={stepTwo.title} description={stepTwo.description} t={t}>
              <ConnectionPanel
                variant="setup"
                setupSource={source}
                {...(appSetup ? { stagedSetup: { onReady: onReadReady, credits: true } } : ossStaged ? { stagedSetup: { onReady: onOssReadReady, credits: false } } : {})}
                setupPrimaryAction={source === 'existing' && existing
                  ? <ExistingProjectSyncCard project={existing} busy={syncing} steps={syncSteps} environment={environment} onSync={() => void synchronize()} t={t} />
                  : undefined}
                onConfigured={(detail) => {
                  setDatabaseState('passed');
                  setDatabaseDetail(detail);
                }}
                onMetadataSynced={(result) => {
                  if (result.warehouseCatalog?.relations && !result.warehouseCatalog.error) setCatalogReady(true);
                }}
              />
              {/* The app for Snowflake only (D14): next to reading tables, import the semantic views a customer already has. */}
              {appSetup ? <SemanticViewImportCard t={t} /> : null}
              {ossStaged ? (
                <DraftModelsCard
                  staged
                  busy={checksRunning || checkStarting || readStatus?.stage === 'reading'}
                  canDraft={Boolean(readStatus?.setup && readStatus.stage !== 'failed' && readStatus.stage !== 'stopped' && readStatus.stage !== 'reading')}
                  outcome={shownDraft ?? (draft && !draft.ok ? draft : null)}
                  progress={checksRunning ? readStatus?.operation?.message ?? 'Checking keys and joins on the data.' : null}
                  onDraft={() => void recheck()}
                  waiting={waitingDrafts}
                  includeStaging={stagedIncludeStaging}
                  onToggleStaging={(include) => { setStagingWanted(include); void recheck({ includeStaging: include }); }}
                  onRename={(name) => void recheck({ domain: name })}
                  t={t}
                />
              ) : draftsFromWarehouse(source) && !appSetup ? (
                <DraftModelsCard
                  busy={drafting}
                  canDraft={catalogReady}
                  outcome={draft}
                  onDraft={() => void draftModels()}
                  waiting={waitingDrafts}
                  includeStaging={includeStaging}
                  onToggleStaging={toggleStaging}
                  onRename={renameDomain}
                  t={t}
                />
              ) : null}
            </SetupSection>
          ) : null}

          {step === 3 ? (
            <SetupSection eyebrow="Step 3 of 4" title="Set up an AI provider" description="Optional. AI answers questions and helps you build. You can run queries and build Apps without AI." badge="Optional" t={t}>
              <ConnectionRuntimeSettings embedded includeMemory={false} section="providers" editorMode="setup" onProviderConfigured={onProviderConfigured} />
              <div style={{ border: '1px solid var(--status-info-border)', background: 'var(--status-info-bg)', borderRadius: 10, padding: '11px 13px', display: 'flex', alignItems: 'center', gap: 12 }}>
                <div style={{ flex: 1, fontSize: 11.5, color: supportingText, lineHeight: 1.5 }}>{aiOffHere ? 'Continue without AI.' : 'Continue without AI. You can connect a provider later in Settings.'}</div>
                <button type="button" onClick={() => { setAiSkipped(true); setStep(4); }} style={secondaryButton}>{aiOffHere ? 'Continue' : 'Skip AI for now'}</button>
              </div>
            </SetupSection>
          ) : null}

          {step === 4 ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
              <div style={{ textAlign: 'center' }}>
                <div style={{ fontSize: 11, fontWeight: 750, letterSpacing: '0.06em', textTransform: 'uppercase', color: t.accent }}>Step {shownStep} of {shownSteps.length} · {appSetup ? 'Ready to ask' : 'Setup complete'}</div>
                <h2 style={{ margin: '7px 0 0', fontSize: 22, color: t.textPrimary }}>Where do you want to start?</h2>
                {appSetup ? (
                  <div style={{ fontSize: 12, color: t.textMuted, marginTop: 7, lineHeight: 1.55 }}>
                    {typeof readRelations === 'number' ? `ZLens read ${readRelations.toLocaleString('en-US')} table${readRelations === 1 ? '' : 's'}. ` : ''}
                    Answers are labeled AI-generated until you review the drafted models. {readStatus?.setup?.check === false
                      ? 'The data checks are off: start them from the strip at the top when you want drafts to review.'
                      : 'The data checks run in the background: follow them in the strip at the top or in Background tasks.'}
                  </div>
                ) : (
                  <>
                    {checksRunning ? <div style={{ fontSize: 12, color: t.textMuted, marginTop: 7, lineHeight: 1.55 }}>The data checks are drafting your models in the background: follow them in Background tasks, then review the drafts in Modeling.</div> : null}
                    {aiState === 'missing' || aiSkipped ? <div style={{ fontSize: 12, color: t.textMuted, marginTop: 7 }}>AI is not set up. You can run queries and build Apps without it; connect a provider in Settings when you want Ask.</div> : null}
                  </>
                )}
              </div>
              {draftsFromWarehouse(source) && !appSetup && aiState !== 'missing' && !aiSkipped ? <DraftMeaningsCard t={t} quiet /> : null}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 11 }}>
                {drafted ? (
                  <StartCard icon={<Boxes size={17} />} title="Review drafted models" body={checksRunning && !shownDraft?.proposalId && !waitingDrafts ? 'The drafts land in Modeling when the checks finish: certify the ones that are right, then Ask.' : 'Check the drafted models and joins, certify the ones that are right, then Ask.'} action="Open Modeling" onClick={() => finishTo('domains')} t={t} primary={finishTarget === 'domains'} />
                ) : null}
                <StartCard icon={<LayoutDashboard size={17} />} title="Build a dashboard" body="Pick a table from your database and publish a page with live, checked numbers." action="Build an App" onClick={() => finishTo('apps')} t={t} primary={finishTarget === 'apps'} />
                <StartCard icon={<FileInput size={17} />} title={POWERBI_MIGRATION_WORDS.title} body={POWERBI_MIGRATION_WORDS.body} action={POWERBI_MIGRATION_WORDS.action} onClick={finishToMigration} t={t} />
                {drafted ? null : (
                  <StartCard icon={<Boxes size={17} />} title="Build your domain" body="Add models, relationships, business terms, and skills." action="Open Modeling" onClick={() => finishTo('domains')} t={t} />
                )}
                <StartCard icon={<MessageCircleQuestion size={17} />} title="Ask" body={appSetup ? 'Ask a business question about the tables ZLens read. Answers get better as the checks land.' : aiState === 'missing' || aiSkipped ? 'Ask needs an AI provider. Connect one in Settings to get answers.' : 'Ask a business question grounded in your governed context.'} action="Open Ask" onClick={() => finishTo('ask')} t={t} primary={finishTarget === 'ask'} />
                <StartCard icon={<FileText size={17} />} title="Research notebook" body="Work with SQL, DQL, and charts, then save reusable queries." action="New notebook" onClick={() => finishTo('notebook')} t={t} />
              </div>
            </div>
          ) : null}
        </div>
      </main>

      <footer style={{ flexShrink: 0, minHeight: 58, borderTop: `1px solid ${t.headerBorder}`, background: t.headerBg, display: 'flex', alignItems: 'center', gap: 10, padding: '11px 22px' }}>
        {step > firstStep ? <button type="button" onClick={() => { if (appSetup) setCameBackToChoose(true); setStep((current) => (appSetup ? 2 : Math.max(1, current - 1))); }} style={secondaryButton}><ArrowLeft size={13} /> Back</button> : null}
        <div style={{ flex: 1 }} />
        <span title={hint} style={{ fontSize: 11, color: t.textMuted, maxWidth: 420, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{hint}</span>
        {acknowledgeError ? <span role="alert" style={{ fontSize: 11, color: 'var(--status-error)', maxWidth: 320 }}>{acknowledgeError}</span> : null}
        <button type="button" disabled={acknowledging || requiresUpgradeReapply} onClick={close} style={{ ...secondaryButton, opacity: acknowledging || requiresUpgradeReapply ? 0.5 : 1, cursor: acknowledging || requiresUpgradeReapply ? 'not-allowed' : 'pointer' }}>
          {acknowledging
            ? 'Saving review…'
            : requiresUpgradeReapply
              ? 'Reapply required'
            : launch?.reason === 'version_upgrade'
              ? 'Close update review'
              : projectState === 'missing' && databaseState === 'missing'
                ? 'Skip setup'
                : 'Close setup'}
        </button>
        {step < 4 ? (
          <button type="button" disabled={nextDisabled} onClick={() => { if (step === 1) void continueFromStepOne(); else setStep((current) => (appSetup ? 4 : Math.min(4, current + 1))); }} style={{ ...primaryButton, opacity: nextDisabled ? 0.5 : 1, cursor: nextDisabled ? 'not-allowed' : 'pointer' }}>
            {nextLabel} <ArrowRight size={13} />
          </button>
        ) : (
          <button type="button" disabled={acknowledging} onClick={() => finishTo(finishTarget)} style={{ ...primaryButton, opacity: acknowledging ? 0.65 : 1 }}><Sparkles size={13} /> Finish setup · {finish.action}</button>
        )}
      </footer>
    </div>
  );
}

function SetupSection({
  eyebrow,
  title,
  description,
  badge,
  children,
  t,
}: {
  eyebrow: string;
  title: string;
  description: string;
  badge?: string;
  children: React.ReactNode;
  t: (typeof themes)[keyof typeof themes];
}) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 17 }}>
      <div>
        <div style={{ fontSize: 11, fontWeight: 750, letterSpacing: '0.06em', textTransform: 'uppercase', color: t.accent }}>{eyebrow}</div>
        <h2 style={{ margin: '6px 0 0', fontSize: 21, fontWeight: 750, color: t.textPrimary, display: 'flex', alignItems: 'center', gap: 8 }}>
          {title}
          {badge ? <span style={{ border: `1px solid ${t.headerBorder}`, color: t.textMuted, borderRadius: 999, padding: '2px 9px', fontSize: 10, fontWeight: 750 }}>{badge}</span> : null}
        </h2>
        <div style={{ marginTop: 6, fontSize: 12.5, color: t.textSecondary, lineHeight: 1.55 }}>{description}</div>
      </div>
      {children}
    </div>
  );
}

function StartCard({
  icon,
  title,
  body,
  action,
  onClick,
  primary = false,
  t,
}: {
  icon: React.ReactNode;
  title: string;
  body: string;
  action: string;
  onClick: () => void;
  primary?: boolean;
  t: (typeof themes)[keyof typeof themes];
}) {
  return (
    <button type="button" onClick={onClick} style={{ border: `1.5px solid ${primary ? t.accent : t.headerBorder}`, borderRadius: 12, background: primary ? 'var(--accent-dim)' : t.cellBg, padding: 17, textAlign: 'left', cursor: 'pointer', fontFamily: t.font, minHeight: 170, display: 'flex', flexDirection: 'column' }}>
      <span style={{ width: 34, height: 34, borderRadius: 9, color: primary ? t.accent : t.textSecondary, background: primary ? t.cellBg : t.appBg, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>{icon}</span>
      <span style={{ marginTop: 12, fontSize: 13.5, fontWeight: 750, color: t.textPrimary }}>{title}</span>
      <span style={{ marginTop: 6, fontSize: 11.5, color: t.textSecondary, lineHeight: 1.5 }}>{body}</span>
      <span style={{ marginTop: 'auto', paddingTop: 12, fontSize: 11.5, fontWeight: 700, color: primary ? t.accent : t.textSecondary }}>{action} →</span>
    </button>
  );
}
