// @ts-check
const { test, expect } = require('@playwright/test');
const AxeBuilder = require('@axe-core/playwright').default;

/**
 * Accessibility e2e checks (#2218).
 *
 * Scans the key routes with axe-core and fails the run on any `serious` or
 * `critical` violation. API calls are mocked through `page.route` so the
 * suite can run against a production build without a backend.
 */

const FAILING_IMPACTS = ['serious', 'critical'];

/**
 * Run axe on the current page and assert there are no serious/critical
 * violations. Returns the full results for debugging.
 *
 * @param {import('@playwright/test').Page} page
 * @param {string} label
 */
async function expectNoSeriousA11yViolations(page, label) {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();

  const blocking = results.violations.filter((violation) =>
    FAILING_IMPACTS.includes(violation.impact || '')
  );

  const summary = blocking
    .map((violation) => {
      const nodes = violation.nodes
        .map((node) => `    - ${node.target.join(' ')}: ${node.failureSummary}`)
        .join('\n');
      return `  [${violation.impact}] ${violation.id}: ${violation.help}\n${nodes}`;
    })
    .join('\n');

  expect(
    blocking,
    `Accessibility violations on ${label}:\n${summary}`
  ).toEqual([]);

  return results;
}

/**
 * Mock the common API endpoints the app calls on load so pages render
 * deterministically without a backend.
 *
 * @param {import('@playwright/test').Page} page
 */
async function mockApi(page) {
  await page.route('**/api/**', async (route) => {
    const url = route.request().url();
    const method = route.request().method();

    // Auth / session endpoints
    if (/\/api\/auth\//.test(url)) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ user: { id: 'test-user', role: 'parent' } }),
      });
    }

    // Payments
    if (/\/api\/payments/.test(url)) {
      if (method === 'GET') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ payments: [], total: 0 }),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true }),
      });
    }

    // Students
    if (/\/api\/students/.test(url)) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ students: [] }),
      });
    }

    // Payment links
    if (/\/api\/pay\/link/.test(url) || /\/api\/payment-links/.test(url)) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          token: 'test-token',
          amount: 100,
          currency: 'USD',
          studentName: 'Test Student',
          status: 'pending',
        }),
      });
    }

    // Default: empty success payload
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({}),
    });
  });
}

test.describe('Accessibility (axe)', () => {
  test.beforeEach(async ({ page }) => {
    await mockApi(page);
  });

  test('/pay-fees has no serious or critical violations', async ({ page }) => {
    await page.goto('/pay-fees', { waitUntil: 'networkidle' });
    await expect(page.locator('body')).toBeVisible();
    await expectNoSeriousA11yViolations(page, '/pay-fees');
  });

  test('/login has no serious or critical violations', async ({ page }) => {
    await page.goto('/login', { waitUntil: 'networkidle' });
    await expect(page.locator('body')).toBeVisible();
    await expectNoSeriousA11yViolations(page, '/login');
  });

  test('/dashboard has no serious or critical violations', async ({ page }) => {
    await page.goto('/dashboard', { waitUntil: 'networkidle' });
    await expect(page.locator('body')).toBeVisible();
    await expectNoSeriousA11yViolations(page, '/dashboard');
  });

  test('/parent has no serious or critical violations', async ({ page }) => {
    await page.goto('/parent', { waitUntil: 'networkidle' });
    await expect(page.locator('body')).toBeVisible();
    await expectNoSeriousA11yViolations(page, '/parent');
  });

  test('/pay/link/[token] has no serious or critical violations', async ({
    page,
  }) => {
    await page.goto('/pay/link/test-token', { waitUntil: 'networkidle' });
    await expect(page.locator('body')).toBeVisible();
    await expectNoSeriousA11yViolations(page, '/pay/link/[token]');
  });
});