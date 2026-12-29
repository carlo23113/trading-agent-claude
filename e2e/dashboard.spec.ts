import { expect, test, type Page } from '@playwright/test';
import { E2E_OWNER } from '../playwright.config.js';

async function signIn(page: Page): Promise<void> {
  await page.goto('/');
  await expect(page).toHaveURL(/\/login$/);
  // Wait for hydration, or the form would submit natively.
  await page.waitForLoadState('networkidle');
  await page.getByLabel('Email').fill(E2E_OWNER.email);
  await page.getByLabel('Password').fill(E2E_OWNER.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'XAUUSD desk' })).toBeVisible();
}

test('refuses a wrong password and shows the mode before sign-in', async ({ page }) => {
  await page.goto('/login');
  await page.waitForLoadState('networkidle');
  await expect(page.getByTestId('mode-banner')).toContainText('PAPER');
  await page.getByLabel('Email').fill(E2E_OWNER.email);
  await page.getByLabel('Password').fill('wrong');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('alert')).toContainText('incorrect');
});

test('overview shows simulated PAPER, service health and no invented figures', async ({ page }) => {
  await signIn(page);
  const banner = page.getByTestId('mode-banner');
  await expect(banner).toContainText('PAPER');
  await expect(banner).toContainText('Simulated execution');
  await expect(banner).toContainText('paused');
  for (const check of ['database', 'redis', 'analysis'])
    await expect(page.getByTestId(`check-${check}`)).toHaveText('up');
  await expect(page.getByTestId('quote')).toContainText(/\d{4}\.\d{2} \/ \d{4}\.\d{2}/);
  await expect(page.getByText('Unavailable', { exact: true })).toHaveCount(3);

  await page.route('**/api/v1/ready', (route) => route.abort());
  await page.getByRole('button', { name: 'Check again' }).click();
  await expect(page.getByTestId('check-database')).toHaveText('unknown');
});

test('chart draws stored bars and labels their origin', async ({ page }) => {
  await signIn(page);
  await page.getByRole('link', { name: 'Chart' }).click();
  await expect(page.getByTestId('origin')).toContainText('Simulated prices');
  for (const tf of ['M5', 'H4', 'M15']) {
    await page.getByText(tf, { exact: true }).click();
    await expect(page.getByTestId('last-bar')).toContainText(`Last closed ${tf} bar`);
    await expect(page.getByTestId('missing')).toHaveText('No bars missing in this range');
  }
  await expect(page.locator('canvas').first()).toBeVisible();

  const manila = await page.getByTestId('last-bar').textContent();
  await page.getByText('UTC', { exact: true }).click();
  await expect(page.getByTestId('last-bar')).not.toHaveText(manila!);
});

test('chart withdraws the price when the server stops answering', async ({ page }) => {
  await signIn(page);
  await page.goto('/chart');
  await expect(page.getByTestId('quote')).toBeVisible();
  await page.route('**/market/snapshot/latest**', (route) => route.abort());
  await expect(page.getByTestId('market-health')).toContainText('Unknown');
  await expect(page.getByTestId('quote')).toHaveCount(0);
});

test('offers no way to trade or enable live mode', async ({ page }) => {
  await signIn(page);
  for (const path of ['/', '/chart']) {
    await page.goto(path);
    await expect(page.getByText(/\blive\b/i)).toHaveCount(0);
    await expect(page.getByRole('button', { name: /buy|sell|start|trade/i })).toHaveCount(0);
  }
});

test('signing out ends the session', async ({ page }) => {
  await signIn(page);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/\/login$/);
  expect((await page.request.get('/api/v1/market/snapshot/latest')).status()).toBe(401);
});
