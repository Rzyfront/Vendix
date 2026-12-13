import { test, expect, type Page } from '@playwright/test';
import { HAS_DEMO_CREDENTIALS } from '../fixtures/demo-account';
import {
  E2E,
  closeCheckout,
  login,
  money,
  openCheckout,
  openPosWithProduct,
  pedidoList,
  pedidoOption,
  pickCustomer,
  primaryCta,
  section,
  seedLocal,
} from './helpers';

/**
 * pos-envio-flujo · rafael-bugs (Rafael 15:46) — cargas del modal de cobro.
 *
 * Al abrir el cobro, si todavía faltan los datos de las opciones (métodos de
 * envío de «Pedido», métodos de pago), la columna principal muestra un cuadro
 * de carga con el spinner de Vendix y luego las opciones entran con un fundido
 * corto. Con los datos ya cargados no aparece el cuadro.
 */

test.use({ ignoreHTTPSErrors: true });
test.describe.configure({ mode: 'default' });

const SHIPPING_METHODS = /\/shipping\/methods(\?|$)/;
const PAYMENT_METHODS = /\/store\/payments\/payment-methods/;
const SHIPPING_QUOTE = /\/shipping\/calculate\?/;

/** Frena las respuestas que coinciden con el patrón (red lenta). */
async function slowDown(page: Page, pattern: RegExp, ms: number): Promise<void> {
  await page.route(pattern, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    await route.continue();
  });
}

test.describe('POS · cobro: carga al abrir (Rafael 15:46)', () => {
  test.beforeAll(() => {
    if (HAS_DEMO_CREDENTIALS) seedLocal({ industry: 'manufacturing', scheduled: true });
  });

  test.beforeEach(async ({ page }) => {
    test.skip(!HAS_DEMO_CREDENTIALS, 'E2E_EMAIL / E2E_PASSWORD requeridos');
    await login(page);
  });

  test('red lenta: cuadro de carga con spinner y luego las opciones', async ({ page }) => {
    await slowDown(page, SHIPPING_METHODS, 1_500);
    await slowDown(page, PAYMENT_METHODS, 1_500);
    await openPosWithProduct(page);

    await page.locator('button[aria-label^="Cobrar "]').first().click();
    const shell = page.locator('app-pos-checkout-shell');
    const loader = shell.locator('[data-testid="checkout-main-loader"]');
    await expect(loader).toBeVisible({ timeout: 5_000 });
    await expect(shell.locator('[data-testid="checkout-main-spinner"] app-spinner')).toBeVisible();
    await expect(pedidoList(shell)).toBeHidden();
    // El cuadro reserva un alto razonable (sin salto al llegar las opciones).
    const box = await loader.boundingBox();
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(300);

    await expect(loader).toBeHidden({ timeout: 15_000 });
    await expect(pedidoList(shell)).toBeVisible();
    await expect(shell.locator('[data-section="entrega"]')).toHaveClass(/cs--open/);
  });

  test('datos ya cargados: al reabrir el cobro no aparece el cuadro de carga', async ({ page }) => {
    await openPosWithProduct(page);
    await page.locator('button[aria-label^="Cobrar "]').first().click();
    const shell = page.locator('app-pos-checkout-shell');
    await expect(pedidoList(shell)).toBeVisible({ timeout: 15_000 });
    await closeCheckout(page);

    // Segunda apertura: se vigila desde el clic que el cuadro nunca se pinte.
    let seen = false;
    const loader = shell.locator('[data-testid="checkout-main-loader"]');
    await page.locator('button[aria-label^="Cobrar "]').first().click();
    const started = Date.now();
    while (Date.now() - started < 1_000) {
      if (await loader.isVisible().catch(() => false)) seen = true;
      await page.waitForTimeout(50);
    }
    expect(seen, 'sin cuadro de carga con datos en caché').toBe(false);
    await expect(pedidoList(shell)).toBeVisible();
  });

  test('fallo al cargar los métodos de envío: se ve «Reintentar», no el cuadro', async ({ page }) => {
    await page.route(SHIPPING_METHODS, (route) => route.fulfill({ status: 500, body: '{}' }));
    await openPosWithProduct(page);
    await page.locator('button[aria-label^="Cobrar "]').first().click();
    const shell = page.locator('app-pos-checkout-shell');
    await expect(shell.locator('[data-testid="pedido-methods-error"]')).toBeVisible({ timeout: 15_000 });
    await expect(shell.locator('[data-testid="checkout-main-loader"]')).toBeHidden();
  });
});

/**
 * Rafael 15:56 — envío a domicilio: mientras se calcula se ve «Calculando
 * envío…» (nunca el aviso de error); el aviso «No pudimos calcular» solo
 * cuando el cálculo terminó sin tarifa. Regla decidida para la tarifa fija:
 * aplica a las direcciones dentro de las zonas de la tienda (igual que la
 * tienda en línea y producción); fuera de ellas es «sin cobertura» real.
 */
test.describe('POS · cobro: envío calculando ≠ error (Rafael 15:56)', () => {
  test.beforeAll(() => {
    if (HAS_DEMO_CREDENTIALS) seedLocal({ industry: 'manufacturing', scheduled: true });
  });

  test.beforeEach(async ({ page }) => {
    test.skip(!HAS_DEMO_CREDENTIALS, 'E2E_EMAIL / E2E_PASSWORD requeridos');
    await login(page);
  });

  test('red frenada: «Calculando envío…» sin aviso de error, y luego la tarifa fija dentro de la zona', async ({ page }) => {
    await slowDown(page, SHIPPING_QUOTE, 3_000);
    await openPosWithProduct(page);
    const shell = await openCheckout(page);
    await pedidoOption(shell, E2E.methods.fixed).click();
    await pickCustomer(page, shell, E2E.customerWithAddress);

    const summary = shell.locator('.summary-row').filter({ hasText: /Env[ií]o/ }).first();
    await expect(summary).toContainText('Calculando…', { timeout: 5_000 });
    await expect(shell.getByText('No pudimos calcular el envío')).toHaveCount(0);
    await expect(shell.getByText('Define el envío para cobrar')).toHaveCount(0);

    await expect(section(shell, 'cobro')).toHaveClass(/cs--open/, { timeout: 20_000 });
    await expect(summary).toContainText(money(E2E.fixedPrice), { timeout: 15_000 });
    await expect(shell.locator('[data-testid="shipping-calculating"]')).toHaveCount(0);
    await expect(shell.getByText('No pudimos calcular el envío')).toHaveCount(0);
    await expect(primaryCta(page)).toBeEnabled({ timeout: 15_000 });
  });

  test('sin cobertura real: el aviso aparece solo cuando el cálculo termina', async ({ page }) => {
    // La cotización tarda y vuelve sin tarifas (dirección fuera de las zonas).
    await page.route(SHIPPING_QUOTE, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, data: [] }),
      });
    });
    await openPosWithProduct(page);
    const shell = await openCheckout(page);
    await pedidoOption(shell, E2E.methods.fixed).click();
    await pickCustomer(page, shell, E2E.customerWithAddress);

    const notice = shell.getByText('No pudimos calcular el envío');
    await expect(shell.locator('.summary-row').filter({ hasText: /Env[ií]o/ }).first())
      .toContainText('Calculando…', { timeout: 5_000 });
    await expect(notice).toHaveCount(0);

    await expect(notice.filter({ visible: true }).first()).toBeVisible({ timeout: 20_000 });
    await expect(shell.locator('[data-testid="shipping-calculating"]')).toHaveCount(0);
    await expect(shell.getByText('Define el envío para cobrar').first()).toBeVisible();
    await expect(primaryCta(page)).toBeDisabled();
  });
});
