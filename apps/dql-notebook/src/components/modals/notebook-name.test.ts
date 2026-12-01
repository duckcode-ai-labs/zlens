import { afterEach, describe, expect, it } from 'vitest';
import { useNotebookStore } from '../../store/NotebookStore';
import type { NotebookFile } from '../../store/types';
import { notebookBreadcrumbParts, notebookRowTooltip } from '../../snowflake-app/snowflake-app-words';
import { filterNotebookFiles, notebookDisplayName } from '../panels/notebook-sidebar';
import { notebookFileStem } from './artifact-location';
import { notebookTitleFor } from './NewNotebookModal';

/**
 * New-user test V18 p8: a notebook named "p8 chart check" showed as "p8-chart-check" in the header (the slug
 * the create call sent as its name) and "p8_chart_check" in the breadcrumb and list (its file name).
 */
const TYPED = 'p8 chart check';
const file: NotebookFile = { name: 'p8_chart_check.dqlnb', path: 'notebooks/p8_chart_check.dqlnb', type: 'notebook', folder: 'notebooks' };

/** The server's file name for a new notebook's name (POST /api/notebooks). */
const serverStem = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'notebook';

afterEach(() => useNotebookStore.getState().dispatch({ type: 'SET_FILES', files: [] }));

describe('a notebook shows the name the person typed', () => {
  it('creates the notebook under the typed name; the file name is the same slug as before', () => {
    expect(notebookTitleFor(`  ${TYPED}  `)).toBe(TYPED);
    expect(notebookTitleFor('Revenue   review')).toBe('Revenue review');
    expect(notebookTitleFor('x'.repeat(80))).toHaveLength(64);
    expect(serverStem(notebookTitleFor(TYPED))).toBe('p8_chart_check');
    expect(notebookFileStem('p8-chart-check')).toBe(serverStem(TYPED));
  });

  it('the breadcrumb ends with the name, in the app for Snowflake and outside it', () => {
    expect(notebookBreadcrumbParts(file.path, true, TYPED)).toEqual(['Notebooks', TYPED]);
    expect(notebookBreadcrumbParts(file.path, false, TYPED)).toEqual(['notebooks', TYPED]);
    expect(notebookBreadcrumbParts(file.path, true, '  ')).toEqual(['Notebooks', 'p8_chart_check']);
  });

  it('the list shows and finds the name, and falls back to the file name', () => {
    expect(notebookDisplayName({ ...file, title: TYPED })).toBe(TYPED);
    expect(notebookDisplayName(file)).toBe('p8_chart_check');
    expect(filterNotebookFiles([{ ...file, title: TYPED }], 'chart check')).toHaveLength(1);
    expect(notebookRowTooltip({ ...file, title: TYPED }, true)).toBe(TYPED);
  });

  it('opening a notebook names its row in the list, and a fresh file list keeps the name', () => {
    const { dispatch } = useNotebookStore.getState();
    dispatch({ type: 'SET_FILES', files: [file, { name: 'welcome.dqlnb', path: 'notebooks/welcome.dqlnb', type: 'notebook', folder: 'notebooks' }] });
    dispatch({ type: 'OPEN_FILE', file, cells: [], title: TYPED });
    let state = useNotebookStore.getState();
    expect(state.notebookTitle).toBe(TYPED);
    expect(state.activeFile?.title).toBe(TYPED);
    expect(state.files.map(notebookDisplayName)).toEqual([TYPED, 'welcome']);
    // The server's list names files only.
    dispatch({ type: 'SET_FILES', files: [{ ...file }, { name: 'welcome.dqlnb', path: 'notebooks/welcome.dqlnb', type: 'notebook', folder: 'notebooks' }] });
    state = useNotebookStore.getState();
    expect(state.files.map(notebookDisplayName)).toEqual([TYPED, 'welcome']);
  });
});
