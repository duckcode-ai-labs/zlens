import { test, expect } from '../support/test';

/**
 * Smoke journeys against the built `zlens notebook` CLI on the jaffle-supply-chain
 * fixture (seeded DuckDB, one added notebook and App). See ../global-setup.ts.
 */

// Ask replays model responses from the committed answerability cassettes. They
// are stale on main (readiness plan O3: every call is "No cassette for
// generate"), so the Ask journey cannot pass until O3 re-records them. Flip to
// true in the same change that lands the re-recorded cassettes.
const ASK_CASSETTES_FRESH = false;

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Ask', exact: true })).toBeVisible();
  // The app shows itself once every Inter file has loaded (src/interface-fonts.ts). Clicking while one is still
  // loading let Chromium wait forever on a font lookup on the 4-core CI runner, so the journeys start from there.
  await expect
    .poll(() => page.evaluate(() => {
      const inter = [...document.fonts].filter((face) => face.family.replace(/["']/g, '') === 'Inter');
      return inter.length > 0 && inter.every((face) => face.status === 'loaded');
    }), { message: 'every Inter font file has loaded' })
    .toBe(true);
});

test('opens the app and the runtime reports healthy', async ({ page, request }) => {
  const health = await request.get('/api/health');
  expect(health.ok()).toBe(true);
  expect((await health.json()).status).toBe('ok');
  await expect(page.getByRole('button', { name: 'Apps', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Saved queries', exact: true })).toBeVisible();
});

test('theme choice sets data-theme, persists dql-theme, and survives a reload', async ({ page }) => {
  // The theme is chosen in Settings › Appearance (it left the page header in V13).
  const chooseTheme = async (name: RegExp) => {
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('navigation', { name: 'Settings sections' }).getByRole('button', { name: 'Appearance', exact: true }).click();
    await page.getByRole('radiogroup', { name: 'Theme' }).getByRole('radio', { name }).click();
  };
  await expect(page.getByTitle(/^Theme:/)).toHaveCount(0);
  await chooseTheme(/Obsidian/);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'obsidian');
  expect(await page.evaluate(() => window.localStorage.getItem('dql-theme'))).toBe('obsidian');

  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'obsidian');

  await chooseTheme(/White/);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'white');
  expect(await page.evaluate(() => window.localStorage.getItem('dql-theme'))).toBe('white');
});

test('opens a notebook and runs its cell against the seeded warehouse', async ({ page }) => {
  await page.getByRole('button', { name: 'Notebooks', exact: true }).click();
  await page.getByText('smoke', { exact: false }).first().click();
  await page.getByRole('button', { name: 'Run all' }).click();
  // The cell prints "smoke-true" (count(*) > 0 over dev.dim_customers). That text
  // is not in the cell source, so seeing it means the query ran and returned a row.
  await expect(page.getByText('smoke-true')).toBeVisible();
});

test('leaving a notebook for Saved queries names Saved queries, not the notebook (V14)', async ({ page }) => {
  await page.getByRole('button', { name: 'Notebooks', exact: true }).click();
  await page.getByText('smoke', { exact: false }).first().click();
  await expect(page.getByTestId('header-file-kind')).toHaveText(/notebook/i);
  await page.getByRole('button', { name: 'Saved queries', exact: true }).first().click();
  // The notebook stays loaded behind Saved queries, but the header and the tab no longer name it.
  await expect(page.getByTestId('app-header')).toContainText('Saved queries');
  await expect(page.getByTestId('header-file-kind')).toHaveCount(0);
  await expect(page).toHaveTitle('Saved queries · ZLens');
});

test('Saved queries lists the certified saved queries', async ({ page }) => {
  await page.getByRole('button', { name: 'Saved queries', exact: true }).first().click();
  // Blocks are grouped by domain; the fixture's three blocks sit under "orders".
  await expect(page.getByText(/3 saved queries/)).toBeVisible();
  await page.getByRole('button', { name: /^orders\s*\d+$/ }).click();
  await expect(page.getByText('top_customers').first()).toBeVisible();
});

test("a saved query opens from its row's title, and Back to Saved queries returns to the list", async ({ page }) => {
  await page.getByRole('button', { name: 'Saved queries', exact: true }).first().click();
  const home = page.getByTestId('saved-queries-home');
  await home.getByRole('tab', { name: /^Certified/ }).click();
  // The title opens the query, as Open does (Power BI run 2).
  await home.getByTestId('saved-query-row-title').filter({ hasText: /^top_customers$/ }).click();
  await expect(home).toHaveCount(0);
  // One way back, found by its name, and it can be clicked (Power BI run 3).
  const back = page.getByRole('button', { name: 'Back to Saved queries' });
  await expect(back).toHaveCount(1);
  await back.click();
  await expect(page.getByTestId('saved-queries-home')).toBeVisible();
});

test('Lineage draws a graph', async ({ page }) => {
  await page.getByRole('button', { name: 'Lineage', exact: true }).click();
  // Lineage starts from a picked asset; tracing a block draws its graph.
  await page.getByRole('button', { name: 'top_customers', exact: true }).click();
  await expect(page.locator('.react-flow__node').first()).toBeVisible();
});

test('opens an App and shows its dashboard', async ({ page }) => {
  await page.getByRole('button', { name: 'Apps', exact: true }).click();
  await page.getByText('Smoke Orders').first().click();
  await expect(page.getByText('Orders overview').first()).toBeVisible();
});

test('an App viewer filter narrows the tile, shows a chip, and clears back to the whole page', async ({ page }) => {
  await page.getByRole('button', { name: 'Apps', exact: true }).click();
  await page.getByText('Smoke Orders').first().click();
  // Top customers lists every seeded customer (three); one customer is the concrete "after".
  await expect(page.getByText('Showing 1–3 of 3 rows')).toBeVisible({ timeout: 30_000 });

  await page.getByRole('combobox', { name: 'Filter this page by' }).selectOption('customer_name');
  // The values come from the server, searchable (Codex F02), not a sample of the tile's rows.
  await page.getByRole('button', { name: 'Customer Name: choose a value' }).click();
  const firstOption = page.getByRole('listbox', { name: 'Customer Name' }).getByRole('option').first();
  const firstCustomer = (await firstOption.innerText()).trim();
  expect(firstCustomer).toBeTruthy();
  await firstOption.click();
  await page.getByRole('button', { name: 'Apply', exact: true }).click();

  const chip = page.getByTestId('app-viewer-filter-chip');
  await expect(chip).toContainText('Customer Name:');
  await expect(chip).toContainText(firstCustomer!);
  await expect(chip).toContainText('Narrows 1 of 1 tile');
  await expect(page.getByText('Showing 1–1 of 1 row', { exact: true })).toBeVisible({ timeout: 30_000 });

  await page.getByRole('button', { name: 'Clear the Customer Name filter' }).click();
  await expect(chip).toHaveCount(0);
  await expect(page.getByText('Showing 1–3 of 3 rows')).toBeVisible({ timeout: 30_000 });
});

test('Ask a certified question and see the Certified label', async ({ page }) => {
  test.fixme(!ASK_CASSETTES_FRESH, 'Blocked on readiness plan O3: answerability cassettes are stale.');
  await page.getByRole('button', { name: 'Ask', exact: true }).first().click();
  await page.getByRole('textbox').first().fill('who are the top customers');
  await page.getByRole('button', { name: /^Ask$/ }).last().click();
  await expect(page.getByText('Certified', { exact: true }).first()).toBeVisible({ timeout: 45_000 });
});
