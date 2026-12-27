import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useNotebookStore } from '../../store/NotebookStore';
import type { BlockStudioMetadata, BlockStudioOpenPayload, NotebookAction } from '../../store/types';
import { applyBlockStatusChange } from './block-status-change';

/**
 * Deprecate (and Move to draft) on a saved query's page (run 27, bug 1). The server writes the new status into the
 * file; nothing was edited. The page said "This saved query has unsaved changes" and leaving asked "Save your changes
 * before leaving?". A status change alone must never make the page unsaved, in the app for Snowflake or the standard
 * edition. Made-up names.
 */
const PATH = 'blocks/partner_net_sales_2024.dql';
const source = (status: string) => `block "Partner net sales in 2024" {
  type = "custom"
  status = "${status}"
  owner = "JSMITH"
  query = """
    SELECT SUM(net_sales) AS net_sales FROM sales WHERE channel = 'Partner'
  """
}
`;
const METADATA: BlockStudioMetadata = {
  name: 'Partner net sales in 2024',
  path: PATH,
  domain: 'sales',
  description: '',
  owner: 'JSMITH',
  tags: [],
  reviewStatus: 'certified',
  sourceFingerprint: 'fingerprint-certified',
};
const payload = (status: string, fingerprint: string, extra: Partial<BlockStudioMetadata> = {}): BlockStudioOpenPayload => ({
  path: PATH,
  source: source(status),
  metadata: { ...METADATA, reviewStatus: status, sourceFingerprint: fingerprint, ...extra },
  companionPath: null,
  validation: { valid: true, diagnostics: [], semanticRefs: { metrics: [], dimensions: [], segments: [] }, executableSql: null },
});

const store = () => useNotebookStore.getState();
const dispatch = (action: NotebookAction) => store().dispatch(action);

function open(status = 'certified', fingerprint = 'fingerprint-certified'): void {
  const opened = payload(status, fingerprint);
  dispatch({ type: 'OPEN_BLOCK_STUDIO', file: { name: 'partner_net_sales_2024.dql', path: PATH, type: 'block', folder: 'blocks' }, payload: opened });
}

/** The page after the server wrote `status`: what the page does, with the file as the server now has it. */
async function changeStatus(status: string, reopened: BlockStudioOpenPayload | Error) {
  const reopen = vi.fn(async () => {
    if (reopened instanceof Error) throw reopened;
    return reopened;
  });
  const done = applyBlockStatusChange({ path: PATH, status, getState: store, dispatch, reopen });
  return { reopen, done };
}

describe('a status change is not an edit (run 27, bug 1)', () => {
  beforeEach(() => open());

  it('Deprecate shows at once and never makes the page unsaved; the page then holds the file the server wrote', async () => {
    const { reopen, done } = await changeStatus('deprecated', payload('deprecated', 'fingerprint-deprecated', { deprecatedOn: '2026-12-16' }));
    // At once, before the file is read again: the new status, nothing to save.
    expect(store().blockStudioMetadata?.reviewStatus).toBe('deprecated');
    expect(store().blockStudioDirty).toBe(false);
    await done;
    expect(reopen).toHaveBeenCalledWith(PATH);
    expect(store().blockStudioDirty).toBe(false);
    expect(store().blockStudioDraft).toBe(source('deprecated'));
    expect(store().blockStudioMetadata).toMatchObject({ reviewStatus: 'deprecated', deprecatedOn: '2026-12-16' });
    // Writing back what the page holds is still nothing to save.
    dispatch({ type: 'SET_BLOCK_STUDIO_DRAFT', draft: source('deprecated') });
    expect(store().blockStudioDirty).toBe(false);
  });

  it('after Deprecate and Move to draft, the page carries the file\'s own fingerprint, so Certify is not refused as changed', async () => {
    await (await changeStatus('deprecated', payload('deprecated', 'fingerprint-deprecated'))).done;
    await (await changeStatus('draft', payload('draft', 'fingerprint-draft'))).done;
    expect(store().blockStudioDirty).toBe(false);
    expect(store().blockStudioMetadata).toMatchObject({ reviewStatus: 'draft', sourceFingerprint: 'fingerprint-draft' });
    expect(store().blockStudioDraft).toBe(source('draft'));
  });

  it('an edit made before the change stays unsaved, with the new status in it; undoing the edit leaves nothing to save', async () => {
    const edited = source('certified').replace("'Partner'", "'Online'");
    dispatch({ type: 'SET_BLOCK_STUDIO_DRAFT', draft: edited });
    expect(store().blockStudioDirty).toBe(true);
    await (await changeStatus('deprecated', payload('deprecated', 'fingerprint-deprecated'))).done;
    expect(store().blockStudioDirty).toBe(true);
    expect(store().blockStudioDraft).toBe(edited.replace('status = "certified"', 'status = "deprecated"'));
    expect(store().blockStudioMetadata).toMatchObject({ reviewStatus: 'deprecated', sourceFingerprint: 'fingerprint-deprecated' });
    // Undone: the page is the file again.
    dispatch({ type: 'SET_BLOCK_STUDIO_DRAFT', draft: source('deprecated') });
    expect(store().blockStudioDirty).toBe(false);
  });

  it('when the file cannot be read again, the page still shows the new status and stays saved', async () => {
    await (await changeStatus('deprecated', new Error('offline'))).done;
    expect(store().blockStudioDirty).toBe(false);
    expect(store().blockStudioMetadata?.reviewStatus).toBe('deprecated');
    expect(store().blockStudioDraft).toBe(source('deprecated'));
  });

  it('a page that moved to another saved query meanwhile is left alone', async () => {
    const { done } = await changeStatus('deprecated', payload('deprecated', 'fingerprint-deprecated'));
    dispatch({ type: 'OPEN_BLOCK_STUDIO', file: { name: 'other.dql', path: 'blocks/other.dql', type: 'block', folder: 'blocks' }, payload: { ...payload('draft', 'fingerprint-other'), path: 'blocks/other.dql', metadata: { ...METADATA, name: 'Other', path: 'blocks/other.dql', reviewStatus: 'draft' } } });
    await done;
    expect(store().activeBlockPath).toBe('blocks/other.dql');
    expect(store().blockStudioMetadata).toMatchObject({ name: 'Other', reviewStatus: 'draft' });
    expect(store().blockStudioDirty).toBe(false);
  });

  it('Certify was already right: the certified file it reconciles to is the saved state', () => {
    dispatch({ type: 'BLOCK_CERTIFICATION_ACCEPTED', source: source('draft') });
    const certified = payload('certified', 'fingerprint-recertified');
    dispatch({ type: 'RECONCILE_BLOCK_CERTIFICATION', outcome: 'certified', oldPath: PATH, draftPath: PATH, payload: certified });
    expect(store().blockStudioDirty).toBe(false);
    expect(store().blockStudioMetadata).toMatchObject({ reviewStatus: 'certified', sourceFingerprint: 'fingerprint-recertified' });
  });
});
