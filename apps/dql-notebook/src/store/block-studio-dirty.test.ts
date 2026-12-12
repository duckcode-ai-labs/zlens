import { beforeEach, describe, expect, it } from 'vitest';
import { useNotebookStore } from './NotebookStore';
import type { BlockStudioMetadata, BlockStudioOpenPayload } from './types';

const SOURCE = `block "Total net sales" {
  type = "semantic"
  status = "certified"
  owner = "DATA_LEAD"
  metrics = ["total_net_sales"]
  dimensions = []
}
`;

const METADATA: BlockStudioMetadata = {
  name: 'Total net sales',
  path: 'blocks/total_net_sales.dql',
  domain: 'uncategorized',
  description: '',
  owner: 'DATA_LEAD',
  tags: [],
  reviewStatus: 'certified',
};

function open(): void {
  const payload: BlockStudioOpenPayload = {
    path: 'blocks/total_net_sales.dql',
    source: SOURCE,
    metadata: METADATA,
    companionPath: null,
    validation: { valid: true, diagnostics: [], semanticRefs: { metrics: [], dimensions: [], segments: [] }, executableSql: null },
  };
  useNotebookStore.getState().dispatch({
    type: 'OPEN_BLOCK_STUDIO',
    file: { name: 'total_net_sales.dql', path: payload.path, type: 'block', folder: 'blocks' },
    payload,
  });
}

const dispatch = (action: Parameters<ReturnType<typeof useNotebookStore.getState>['dispatch']>[0]) =>
  useNotebookStore.getState().dispatch(action);
const dirty = () => useNotebookStore.getState().blockStudioDirty;

describe('unsaved changes on Saved queries (run 25, bug 12)', () => {
  beforeEach(open);

  it('opening a saved query and writing back what it already holds is not a change', () => {
    expect(dirty()).toBe(false);
    dispatch({ type: 'SET_BLOCK_STUDIO_DRAFT', draft: SOURCE });
    expect(dirty()).toBe(false);
    dispatch({ type: 'SET_BLOCK_STUDIO_METADATA', metadata: { ...METADATA, tags: [] } });
    expect(dirty()).toBe(false);
  });

  it('an edit is a change, and undoing it leaves nothing to save', () => {
    const edited = SOURCE.replace('dimensions = []', 'dimensions = ["channel"]');
    dispatch({ type: 'SET_BLOCK_STUDIO_DRAFT', draft: edited });
    expect(dirty()).toBe(true);
    dispatch({ type: 'SET_BLOCK_STUDIO_DRAFT', draft: SOURCE });
    expect(dirty()).toBe(false);

    dispatch({ type: 'SET_BLOCK_STUDIO_METADATA', metadata: { ...METADATA, description: 'Net sales' } });
    expect(dirty()).toBe(true);
    dispatch({ type: 'SET_BLOCK_STUDIO_METADATA', metadata: METADATA });
    expect(dirty()).toBe(false);
  });

  it('after a save, the saved text is the new starting point', () => {
    const edited = SOURCE.replace('dimensions = []', 'dimensions = ["channel"]');
    dispatch({ type: 'SET_BLOCK_STUDIO_DRAFT', draft: edited });
    expect(dirty()).toBe(true);
    dispatch({ type: 'BLOCK_CERTIFICATION_ACCEPTED', source: edited });
    expect(dirty()).toBe(false);
    dispatch({ type: 'SET_BLOCK_STUDIO_DRAFT', draft: edited });
    expect(dirty()).toBe(false);
    dispatch({ type: 'SET_BLOCK_STUDIO_DRAFT', draft: SOURCE });
    expect(dirty()).toBe(true);
  });
});
