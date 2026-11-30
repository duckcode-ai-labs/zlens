import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MODULE_FILE = fileURLToPath(import.meta.url);
/** The notebook app (the React bundle): always dist/assets/dql-notebook in a built CLI. */
export const NOTEBOOK_APP_DIR = resolve(dirname(MODULE_FILE), '../assets/dql-notebook');

/**
 * What to do when the notebook app is not in this install. There is no
 * fallback page any more: the old plain-JS notebook-browser was removed.
 */
export function notebookAppMissingMessage(appDir: string = NOTEBOOK_APP_DIR): string {
  return [
    `The ZLens notebook app is missing from this install (no ${join(appDir, 'index.html')}).`,
    '  Installed from npm: reinstall with  npm i -g @zlens/cli  (or npm i -D @zlens/cli in the project).',
    '  From a source checkout: build the CLI with the app, from the repository root:',
    '    pnpm -r --filter "@zlens/cli..." --filter "@zlens/notebook-app..." run build',
  ].join('\n');
}

export function hasNotebookApp(appDir: string = NOTEBOOK_APP_DIR): boolean {
  return existsSync(join(appDir, 'index.html'));
}

/**
 * `zlens notebook` needs the app's page. Run from source (`tsx src/index.ts`)
 * the page comes from the Vite dev server instead (apps/dql-notebook proxies
 * /api to the CLI), so only a built CLI refuses to start without it.
 */
export function assertNotebookAppBundled(appDir: string = NOTEBOOK_APP_DIR, fromSource = MODULE_FILE.endsWith('.ts')): void {
  if (fromSource || hasNotebookApp(appDir)) return;
  throw new Error(notebookAppMissingMessage(appDir));
}
