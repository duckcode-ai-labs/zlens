import type { BlockStudioOpenPayload, NotebookAction, NotebookState } from '../../store/types';
import { setBlockStringField } from '../../utils/block-studio';

/**
 * A STATUS CHANGE IS NOT AN EDIT (run 27, bug 1). Deprecate and Move to draft are written by the server, straight
 * into the saved query's file. The page set the status into its text as if someone had typed it, so it said "This
 * saved query has unsaved changes" and leaving asked to save, with nothing edited. It also kept the fingerprint of
 * the file as it was opened, so a later Certify was refused as "changed after it was opened".
 *
 * Now the page shows the new status at once, then reads the file again: that file is its saved state. Edits made
 * before the change stay unsaved, with the new status in them. Both editions: it was a plain bug in each.
 */
export async function applyBlockStatusChange(input: {
  path: string;
  status: string;
  getState: () => Pick<NotebookState, 'blockStudioDraft'>;
  dispatch: (action: NotebookAction) => void;
  reopen: (path: string) => Promise<BlockStudioOpenPayload>;
}): Promise<void> {
  const changed = (payload?: BlockStudioOpenPayload): NotebookAction => ({
    type: 'BLOCK_STUDIO_STATUS_CHANGED',
    path: input.path,
    status: input.status,
    draft: setBlockStringField(input.getState().blockStudioDraft, 'status', input.status),
    ...(payload ? { payload } : {}),
  });
  input.dispatch(changed());
  const payload = await input.reopen(input.path).catch(() => undefined);
  if (payload) input.dispatch(changed(payload));
}
