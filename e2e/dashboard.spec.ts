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

test('proposals lists the checks the worker stored, with a reason for each refusal', async ({
  page,
}) => {
  await signIn(page);
  await page.getByRole('link', { name: 'Proposals' }).click();
  await page.getByText('All checks', { exact: true }).click();
  // Written by the real worker and analysis service moments after start.
  const row = page.getByTestId('evaluations').getByRole('row').first();
  await expect(row).toContainText(/No setup|Not allowed|Buy|Sell/);
});

test('calendar lists releases from both sources and says it is simulated', async ({ page }) => {
  await signIn(page);
  await page.getByRole('link', { name: 'Calendar' }).click();
  await expect(page.getByTestId('calendar-origin')).toContainText('invented');
  await expect(page.getByTestId('sources').getByText('working')).toHaveCount(2);
  await expect(
    page.getByRole('region', { name: 'Past two weeks' }).getByRole('row'),
  ).not.toHaveCount(0);
  const first = page.getByRole('cell').first();
  const manila = await first.textContent();
  await page.getByText('UTC', { exact: true }).click();
  await expect(first).not.toHaveText(manila!);
  if (process.env['SHOT'])
    await page.screenshot({ path: `${process.env['SHOT']}-calendar.png`, fullPage: true });
  await page.route('**/calendar/status', (route) => route.abort());
  await expect(page.getByTestId('news-state')).toContainText('unknown', { timeout: 15_000 });
});

test('chart shows a proposal with its levels and evidence', async ({ page }) => {
  await signIn(page);
  // The simulated market rarely holds a setup, so this one answer is supplied by the test.
  const id = '00000000-0000-7000-8000-000000000001';
  const bar = new Date(Math.floor(Date.now() / 300_000) * 300_000 - 3_600_000);
  const at = (minutes: number) => new Date(+bar + minutes * 60_000).toISOString();
  const item = {
    id,
    snapshotId: id,
    asOf: at(0),
    barCloseAt: at(0),
    source: 'SIMULATED',
    evaluation: {
      strategyId: 'trend_pullback_v1',
      strategyVersion: '1.0.0',
      outcome: 'CANDIDATE',
      reasons: [],
      candidates: [
        {
          side: 'BUY',
          entryMin: '4000.00',
          entryMax: '4000.20',
          stopLoss: '3995.20',
          takeProfit: '4012.70',
          expiresAt: at(1.5),
        },
      ],
      evidence: [
        {
          evidenceId: 'm15-stop',
          kind: 'STOP_LEVEL',
          timeframe: 'M15',
          barOpenAt: at(-60),
          availableAt: at(-15),
          price: '3996',
          features: [],
        },
      ],
    },
  };
  await page.route('**/evaluations?**', (route) =>
    route.fulfill({ json: { items: [item], nextCursor: null } }),
  );
  await page.route(`**/evaluations/${id}`, (route) => route.fulfill({ json: item }));
  await page.goto('/proposals');
  await expect(page.getByTestId('evaluations')).toContainText('4000.00 to 4000.20');
  await page.getByRole('link', { name: 'Show on chart' }).click();
  await expect(page.getByRole('heading', { name: /Buy proposal/ })).toBeVisible();
  await expect(page.getByTestId('proposal-state')).toContainText('No order was placed');
  await expect(page.getByTestId('proposal-state')).toContainText('Expired');
  await expect(page.getByTestId('evidence')).toContainText('Stop level, M15');
  await expect(page.getByTestId('last-bar')).toContainText('M5');
  if (process.env['SHOT'])
    await page.screenshot({ path: `${process.env['SHOT']}-chart.png`, fullPage: true });
});

test('decisions are recorded, explained and labelled as a fake model', async ({ page }) => {
  await signIn(page);
  await page.getByRole('link', { name: 'Decisions' }).click();
  await expect(page.getByTestId('decision-origin')).toContainText('fixed rule');
  // Recorded by the real worker for the snapshot it took on starting.
  await page.getByText('All decisions', { exact: true }).click();
  await expect(page.getByTestId('decisions').getByRole('row').first()).toBeVisible({
    timeout: 25_000,
  });
  if (process.env['SHOT'])
    await page.screenshot({ path: `${process.env['SHOT']}-decisions.png`, fullPage: true });
});

test('offers no way to trade or enable live mode', async ({ page }) => {
  await signIn(page);
  for (const path of ['/', '/chart', '/proposals', '/decisions', '/calendar']) {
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
