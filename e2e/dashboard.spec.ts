import { expect, test } from '@playwright/test';

test('shows simulated PAPER, real service health and no invented figures', async ({ page }) => {
  await page.goto('/');
  const banner = page.getByTestId('mode-banner');
  await expect(banner).toContainText('PAPER');
  await expect(banner).toContainText('Simulated execution');
  await expect(banner).toContainText('paused');
  for (const check of ['database', 'redis', 'analysis'])
    await expect(page.getByTestId(`check-${check}`)).toHaveText('up');
  await expect(page.getByText('Unavailable', { exact: true })).toHaveCount(4);
});

test('offers no way to enable live trading', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByText(/live/i)).toHaveCount(0);
  await expect(page.getByRole('button')).toHaveText(['Check again']);
});

test('shows service state as unknown when a check cannot be made', async ({ page }) => {
  await page.goto('/');
  await page.route('**/api/v1/ready', (route) => route.abort());
  await page.getByRole('button', { name: 'Check again' }).click();
  for (const check of ['database', 'redis', 'analysis'])
    await expect(page.getByTestId(`check-${check}`)).toHaveText('unknown');
});

test('the API is reachable only through the same-origin proxy and still needs a session', async ({
  request,
}) => {
  expect((await request.get('/api/v1/auth/me')).status()).toBe(401);
  expect((await request.post('/api/v1/auth/login', { data: {} })).status()).toBe(403);
});
