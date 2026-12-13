import { test, expect } from '@playwright/test';
import { DEMO_ACCOUNT, HAS_DEMO_CREDENTIALS, BASE_URL } from './fixtures/demo-account';

/**
 * QUI-1199 (P7) · Configuración → Plantillas → Formatos de impresión.
 *
 * Happy path, as a person sees it:
 *   - the old URL /admin/settings/print-formats lands on the new tab;
 *   - the three tabs show in order: impresión, correo, WhatsApp;
 *   - one card per format the store prints, each with its real thumbnail;
 *   - searching «ticket» narrows the cards; «Editar» on the POS ticket opens
 *     the editor with the live preview.
 *
 * Skips cleanly without E2E_EMAIL / E2E_PASSWORD (see fixtures/demo-account).
 */
test.describe('Plantillas · Formatos de impresión', () => {
  test.beforeEach(async ({ page }) => {
    test.skip(!HAS_DEMO_CREDENTIALS, 'E2E_EMAIL / E2E_PASSWORD env vars are required');
    await page.goto(`${BASE_URL}/admin/login`);
    await page.fill('input[name="email"]', DEMO_ACCOUNT.email);
    await page.fill('input[name="password"]', DEMO_ACCOUNT.password);
    await Promise.all([
      page.waitForURL((url) => !url.pathname.endsWith('/login'), { timeout: 15000 }),
      page.click('button[type="submit"]'),
    ]);
  });

  test('la ruta vieja abre la pestaña con las tarjetas de los formatos', async ({ page }) => {
    await page.goto(`${BASE_URL}/admin/settings/print-formats`);
    await page.waitForURL(/\/admin\/settings\/templates\/print$/);

    const tabs = page.getByRole('tab');
    await expect(tabs.nth(0)).toContainText(/impresión/i);
    await expect(tabs.nth(1)).toContainText(/correo/i);
    await expect(tabs.nth(2)).toContainText(/whatsapp/i);

    // The registry has 17 formats; the lower bound stays resilient to formats
    // a store hides.
    await expect(page.locator('[data-testid^="template-card-"]').first()).toBeVisible({ timeout: 15000 });
    expect(await page.locator('[data-testid^="template-card-"]').count()).toBeGreaterThanOrEqual(11);
    await expect(page.locator('[data-testid="template-thumbnail-frame"]').first()).toBeVisible({ timeout: 20000 });
  });

  test('buscar «ticket» y editar el ticket de venta POS', async ({ page }) => {
    await page.goto(`${BASE_URL}/admin/settings/templates/print`);
    await page.getByPlaceholder('Buscar por nombre o documento...').fill('ticket');
    await expect(page.locator('[data-testid="template-card-pos_sale_ticket"]')).toBeVisible();
    await expect(page.locator('[data-testid="template-card-quotation"]')).toHaveCount(0);

    await page.getByRole('button', { name: 'Editar: Ticket de Venta POS', exact: true }).click();
    await expect(page.locator('#vendix-preview-iframe')).toBeVisible({ timeout: 20000 });
  });
});
