import { expect, test, type Page } from '@playwright/test';
import { stepAt, totp } from '../apps/api/src/modules/auth/totp.js';
import { E2E_OWNER } from '../playwright.config.js';

/** Sign-in is rate limited, so most tests share one session. */
let session: Awaited<ReturnType<ReturnType<Page['context']>['cookies']>> = [];
async function signIn(page: Page, fresh = false): Promise<void> {
  if (session.length && !fresh) {
    await page.context().addCookies(session);
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'XAUUSD desk' })).toBeVisible();
    await page.waitForLoadState('domcontentloaded');
    return;
  }
  await page.goto('/');
  await expect(page).toHaveURL(/\/login$/);
  // Wait for hydration, or the form would submit natively.
  await page.waitForLoadState('networkidle');
  await page.getByLabel('Email').fill(E2E_OWNER.email);
  await page.getByLabel('Password').fill(E2E_OWNER.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'XAUUSD desk' })).toBeVisible();
  if (!fresh) session = await page.context().cookies();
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
  test.setTimeout(120_000);
  await signIn(page);
  const banner = page.getByTestId('mode-banner');
  await expect(banner).toContainText('PAPER');
  await expect(banner).toContainText('Simulated execution');
  await expect(banner).toContainText('New entries are paused.');
  for (const check of ['database', 'redis', 'analysis'])
    await expect(page.getByTestId(`check-${check}`)).toHaveText('up');
  // Every run starts empty, and the worker loads its history before the first quote.
  await expect(page.getByTestId('quote')).toContainText(/\d{4}\.\d{2} \/ \d{4}\.\d{2}/, {
    timeout: 90_000,
  });
  await expect(page.getByTestId('figure')).toHaveText(['$10000.00', '$0.00', '0.00%']);

  await page.route('**/api/v1/ready', (route) => route.abort());
  await page.getByRole('button', { name: 'Check again' }).click();
  await expect(page.getByTestId('check-database')).toHaveText('unknown');
});

test('a backtest can be started, and only one at a time', async ({ page }) => {
  await signIn(page);
  await page.getByRole('link', { name: 'Backtests' }).click();
  await expect(page.getByTestId('backtest-origin')).toContainText('random');
  await page.waitForLoadState('networkidle');
  const press = page.getByRole('button', { name: 'Run backtest' });
  await page.getByLabel('First day (UTC)').fill('2026-09-01');
  await page.getByLabel('Last day (UTC)').fill('2026-09-10');
  await press.click();
  await expect(page.getByRole('alert')).toContainText('28 to 366 days');
  // It works in the background while the other tests run. The last test reads the result.
  await page.getByLabel('Last day (UTC)').fill('2026-09-28');
  await press.click();
  await expect(page.getByTestId('backtests')).toContainText(/Waiting|Running/);
  await expect(press).toBeDisabled();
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
  await expect(page.getByTestId('sources').getByText('working')).toHaveCount(2, {
    timeout: 20_000,
  });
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

test('an operator can start, pause, halt and review, and the server confirms each', async ({
  page,
}) => {
  await signIn(page);
  await page.getByRole('link', { name: 'Trading' }).click();
  await expect(page.getByTestId('trading-origin')).toContainText('Pretend money');
  await expect(page.getByTestId('ledger')).toContainText('$10000.00');
  const state = page.getByTestId('run-state');
  const banner = page.getByTestId('run-banner');
  const press = (name: string) => page.getByRole('button', { name, exact: true }).click();
  await expect(state).toContainText('paused');
  if (process.env['SHOT'])
    await page.screenshot({ path: `${process.env['SHOT']}-trading.png`, fullPage: true });

  // The simulated market also has weekends, when entries cannot start.
  const start = page.getByRole('button', { name: 'Start entries' });
  await expect(page.getByTestId('blockers').or(start)).not.toHaveCount(0);
  if (await start.isEnabled()) {
    await start.click();
    await page.getByLabel('Your password').fill('not the password');
    await press('Confirm start');
    await expect(page.getByRole('alert')).toContainText('incorrect');
    await expect(state).toContainText('paused');
    await page.getByLabel('Your password').fill(E2E_OWNER.password);
    await press('Confirm start');
    await expect(state).toContainText('running');
    await expect(banner).toContainText('running');
    await press('Pause entries');
    await expect(state).toContainText('paused');
  } else await expect(page.getByTestId('blockers')).toContainText('market is closed');

  await press('Halt');
  await expect(state).toContainText('Halted');
  await expect(banner).toContainText('Halted');
  await page.reload();
  await expect(state).toContainText('Halted');
  await press('Review halt');
  await page.getByLabel('What you found').fill('Halted by the browser test.');
  await page.getByLabel('Your password').fill(E2E_OWNER.password);
  await press('End the halt');
  await expect(state).toContainText('paused');
  await press('Close all positions');
  await press('Confirm close all');
  await expect(state).toContainText('paused');
});

test('offers no way to trade or enable live mode', async ({ page }) => {
  await signIn(page);
  await page.goto('/trading');
  await expect(page.getByTestId('ledger')).toBeVisible();
  await expect(page.getByText(/\blive\b/i)).toHaveCount(0);
  await expect(page.getByRole('button', { name: /buy|sell|order/i })).toHaveCount(0);
  for (const path of [
    '/',
    '/chart',
    '/proposals',
    '/decisions',
    '/backtests',
    '/calendar',
    '/account',
  ]) {
    await page.goto(path);
    await expect(page.getByText(/\blive\b/i)).toHaveCount(0);
    await expect(page.getByRole('button', { name: /buy|sell|start|trade/i })).toHaveCount(0);
  }
});

test('a finished backtest is explained, with its limits and downloads', async ({ page }) => {
  test.setTimeout(240_000);
  await signIn(page);
  await page.goto('/backtests');
  const report = page.getByRole('link', { name: '1 Sept 2026 to 28 Sept 2026' });
  await expect(report).toBeVisible({ timeout: 200_000 });
  await report.click();
  await expect(page.getByTestId('warnings')).toContainText('randomly generated');
  await expect(page.getByTestId('compare').getByRole('row')).toHaveCount(3);
  await expect(page.getByTestId('stress').getByRole('row')).toHaveCount(6);
  await page.getByText('First half', { exact: true }).click();
  await expect(page.getByRole('heading', { name: /^First half/ })).toBeVisible();
  await page.getByRole('img', { name: /Simulated equity/ }).hover();
  await expect(page.getByTestId('equity-readout')).toContainText('$');
  if (process.env['SHOT'])
    await page.screenshot({ path: `${process.env['SHOT']}-backtest.png`, fullPage: true });
  const csv = await page.getByRole('link', { name: 'Trades (CSV)' }).getAttribute('href');
  expect(await (await page.request.get(csv!)).text()).toMatch(/^segment,chooser,ordinal,side/);
});

test('two-step sign-in can be turned on, used and turned off', async ({ page }) => {
  await signIn(page, true);
  await page.getByRole('link', { name: 'Account' }).click();
  await expect(page.getByTestId('mfa-state')).toContainText('Off');
  await page.waitForLoadState('networkidle');
  await page.getByLabel('Your password').fill(E2E_OWNER.password);
  await page.getByRole('button', { name: 'Set up' }).click();
  await expect(page.getByRole('img', { name: /QR code/ })).toBeVisible();
  if (process.env['SHOT']) await page.screenshot({ path: `${process.env['SHOT']}-account.png` });
  const shown = (await page.getByTestId('mfa-secret').textContent())!.replace(/\s/g, '');
  const bits = [...shown]
    .map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0'))
    .join('');
  const secret = Buffer.from(bits.match(/.{8}/g)!.map((b) => Number.parseInt(b, 2)));
  await page.getByLabel('Code from the app').fill(totp(secret, stepAt(Date.now())));
  await page.getByRole('button', { name: 'Turn on' }).click();
  const codes = page.getByTestId('recovery-codes').getByRole('listitem');
  await expect(codes).toHaveCount(10);
  const recovery = (await codes.first().textContent())!.trim();
  await page.getByRole('button', { name: 'I have saved them' }).click();
  await expect(page.getByTestId('mfa-state')).toContainText('10 of 10');

  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/\/login$/);
  await page.getByLabel('Email').fill(E2E_OWNER.email);
  await page.getByLabel('Password').fill(E2E_OWNER.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  const code = page.getByLabel(/Code from your authenticator app/);
  await code.fill('nonsense');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('alert')).toContainText('incorrect');
  // The next code, since the current one was spent on turning this on.
  await code.fill(totp(secret, stepAt(Date.now()) + 1));
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'XAUUSD desk' })).toBeVisible();

  await page.goto('/trading');
  await page.getByRole('button', { name: 'Halt', exact: true }).click();
  await page.getByRole('button', { name: 'Review halt' }).click();
  await expect(page.getByLabel(/Code from your authenticator app/)).toBeVisible();

  await page.goto('/account');
  await page.waitForLoadState('networkidle');
  await page.getByLabel('Your password').fill(E2E_OWNER.password);
  await page.getByLabel('Authenticator or recovery code').fill(recovery);
  await page.getByRole('button', { name: 'Turn off' }).click();
  await expect(page.getByTestId('mfa-state')).toContainText('Off');

  // With this off, the password is enough again.
  await page.goto('/trading');
  await page.getByRole('button', { name: 'Review halt' }).click();
  await page.waitForLoadState('networkidle');
  await expect(page.getByLabel(/Code from your authenticator app/)).toHaveCount(0);
  await page.getByLabel('What you found').fill('Halted by the browser test.');
  await page.getByLabel('Your password').fill(E2E_OWNER.password);
  await page.getByRole('button', { name: 'End the halt' }).click();
  await expect(page.getByTestId('run-state')).toContainText('paused');
});

test('signing out ends the session', async ({ page }) => {
  await signIn(page, true);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/\/login$/);
  expect((await page.request.get('/api/v1/market/snapshot/latest')).status()).toBe(401);
});
