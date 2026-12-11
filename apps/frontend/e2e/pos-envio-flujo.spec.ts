import { test, expect, Page, Route } from '@playwright/test';
import { lookup } from 'node:dns/promises';
import { DEMO_ACCOUNT, HAS_DEMO_CREDENTIALS, BASE_URL } from './fixtures/demo-account';

/**
 * pos-envio-flujo (ADENDA-2 y ADENDA-3) — el checkout del POS en un solo
 * paso «Pedido» para la venta normal y la venta con pedido programado.
 *
 * SOLO stack LOCAL: si el host de `E2E_BASE_URL` no resuelve a 127.0.0.1 la
 * suite se salta (nunca corre contra producción ni con datos reales).
 *
 * Datos: los métodos de envío y la cotización se simulan con `page.route`
 * para que el caso no dependa de la configuración de la tienda local:
 *  - 75 «Entrega rápida local» (tarifa fija, sin distancia, $8.000);
 *  - 76 «Domicilio gratis» (tarifa fija en $0);
 *  - 77 «Mensajero por km» (cobra por distancia).
 * Variables:
 *  - E2E_EMAIL / E2E_PASSWORD: dueño de tienda con POS (local: seed).
 *  - E2E_POS_PRODUCT: texto que encuentra un producto vendible (def. «a»).
 *  - E2E_POS_CUSTOMER: texto de un cliente con una dirección guardada SIN
 *    coordenadas (def. «a»).
 * Pedido programado: los casos se saltan si la tienda local no tiene el
 * ajuste `scheduled_orders.enabled` (no aparece «Programar para más tarde»).
 */

test.use({ ignoreHTTPSErrors: true });

const PRODUCT = process.env.E2E_POS_PRODUCT ?? 'a';
const CUSTOMER = process.env.E2E_POS_CUSTOMER ?? 'a';

const METHODS = [
  { id: 75, name: 'Entrega rápida local', type: 'custom', is_active: true, distance_pricing_enabled: false },
  { id: 76, name: 'Domicilio gratis', type: 'custom', is_active: true, distance_pricing_enabled: false },
  { id: 77, name: 'Mensajero por km', type: 'own_fleet', is_active: true, distance_pricing_enabled: true },
];
const COST: Record<number, number> = { 75: 8000, 76: 0, 77: 12000 };

async function isLocal(): Promise<boolean> {
  try {
    const { address } = await lookup(new URL(BASE_URL).hostname);
    return address === '127.0.0.1' || address === '::1';
  } catch {
    return false;
  }
}

async function mockShipping(page: Page, quotes: number[]): Promise<void> {
  await page.route('**/api/store/shipping/methods*', (route: Route) =>
    route.fulfill({ json: { success: true, data: METHODS } }),
  );
  await page.route('**/api/store/shipping/calculate*', async (route: Route) => {
    const body = route.request().postDataJSON() as { shipping_method_id?: number; method_id?: number } | null;
    const id = Number(body?.shipping_method_id ?? body?.method_id ?? 75);
    quotes.push(id);
    await route.fulfill({
      json: {
        success: true,
        data: [{ method_id: id, method_name: METHODS.find((m) => m.id === id)?.name, method_type: 'custom',
          rate_id: 300 + id, cost: COST[id] ?? 8000, currency: 'COP' }],
      },
    });
  });
}

async function login(page: Page): Promise<void> {
  await page.goto(`${BASE_URL}/auth/login`);
  await page.locator('input[type="email"]').fill(DEMO_ACCOUNT.email);
  await page.locator('input[type="password"]').fill(DEMO_ACCOUNT.password);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL((url) => !url.pathname.startsWith('/auth/login'), { timeout: 20000 });
}

async function openCheckout(page: Page): Promise<void> {
  await page.goto(`${BASE_URL}/admin/pos`);
  const grid = page.locator('app-pos-product-selection').first();
  const search = grid.locator('input[placeholder="Busca por nombre, SKU o palabras en cualquier orden"]');
  await expect(search).toBeVisible({ timeout: 20000 });
  await search.fill(PRODUCT);
  await grid.locator('.product-card').first().click();
  await page.getByRole('button', { name: /^Cobrar \$/ }).first().click();
  await expect(page.locator('section.cs[data-section="entrega"]')).toBeVisible({ timeout: 15000 });
}

const sectionKeys = (page: Page) =>
  page.locator('section.cs[data-section]').evaluateAll((els) => els.map((e) => e.getAttribute('data-section')));

async function pickCustomer(page: Page): Promise<void> {
  const box = page.locator('[data-testid="pedido-delivery"] app-pos-customer-selector input').first();
  if (await box.isVisible().catch(() => false)) {
    await box.fill(CUSTOMER);
    await page.locator('[data-testid="pedido-delivery"] button.customer-result').first().click({ timeout: 15000 });
  }
}

test.describe('POS · domicilio en un paso (venta normal y pedido programado)', () => {
  test.beforeEach(async ({ page }) => {
    test.skip(!(await isLocal()), `E2E_BASE_URL (${BASE_URL}) no resuelve a 127.0.0.1: solo stack local`);
    test.skip(!HAS_DEMO_CREDENTIALS, 'E2E_EMAIL / E2E_PASSWORD de un dueño de tienda son requeridos');
    await login(page);
  });

  test('venta normal · para llevar: Pedido → Cobro sin paso Envío', async ({ page }) => {
    await mockShipping(page, []);
    await openCheckout(page);
    expect(await sectionKeys(page)).toEqual(['entrega', 'cliente', 'cobro']);
    await page.getByRole('radio', { name: /Para llevar/ }).click();
    await expect(page.locator('section.cs[data-section="cobro"] .step-panel:not(.step-hidden)')).toBeVisible();
  });

  test('venta normal · domicilio tarifa fija sin coordenadas: cotiza sin mapa y suma el envío', async ({ page }) => {
    const quotes: number[] = [];
    await mockShipping(page, quotes);
    await openCheckout(page);
    await page.getByRole('radio', { name: /Entrega rápida local/ }).click();
    await pickCustomer(page);
    await expect.poll(() => quotes.length, { timeout: 15000 }).toBeGreaterThan(0);
    await expect(page.getByText('Marca la ubicación')).toHaveCount(0);
    await expect(page.getByText('No pudimos ubicar')).toHaveCount(0);
    expect(await sectionKeys(page)).toEqual(['entrega', 'cliente', 'cobro']);
    await expect(page.locator('.summary-rail .summary-row', { hasText: 'Envío' })).toContainText('8.000');
  });

  test('venta normal · tarifa en $0: «Envío gratis»', async ({ page }) => {
    await mockShipping(page, []);
    await openCheckout(page);
    await page.getByRole('radio', { name: /Domicilio gratis/ }).click();
    await pickCustomer(page);
    await expect(page.locator('[data-testid="summary-free-shipping"]')).toHaveText('Envío gratis', { timeout: 15000 });
  });

  test('ir y volver: cambiar el método en Pedido recotiza y el total nunca queda con el valor viejo', async ({ page }) => {
    const quotes: number[] = [];
    await mockShipping(page, quotes);
    await openCheckout(page);
    await page.getByRole('radio', { name: /Entrega rápida local/ }).click();
    await pickCustomer(page);
    await expect(page.locator('.summary-rail .summary-row', { hasText: 'Envío' })).toContainText('8.000', { timeout: 15000 });
    await page.locator('section.cs[data-section="entrega"]').getByRole('button', { name: /Editar/ }).first().click();
    await page.getByRole('radio', { name: /Domicilio gratis/ }).click();
    await expect(page.locator('[data-testid="summary-free-shipping"]')).toHaveText('Envío gratis', { timeout: 15000 });
    expect(quotes).toContain(76);
  });

  test('pedido programado · domicilio en el mismo paso Pedido; día y franja visibles en el Resumen', async ({ page }) => {
    await mockShipping(page, []);
    await openCheckout(page);
    const schedule = page.getByRole('button', { name: 'Programar para más tarde' });
    test.skip(!(await schedule.isVisible().catch(() => false)), 'la tienda local no tiene pedidos programados activos');
    await schedule.click();
    const day = page.locator('.sched-zone button[aria-checked], .sched-zone button').filter({ hasNotText: 'Quitar' });
    await day.first().click();
    await page.locator('.sched-zone [role="radio"]:not([disabled])').first().click();
    await page.getByRole('radio', { name: /Entrega rápida local/ }).click();
    await pickCustomer(page);
    expect(await sectionKeys(page)).toEqual(['entrega', 'cliente', 'cobro']);
    await expect(page.locator('[data-testid="summary-scheduled"]')).toContainText('Entrega programada', { timeout: 15000 });
    await expect(page.getByRole('button', { name: /Programar pedido/ }).first()).toBeVisible();
  });
});
