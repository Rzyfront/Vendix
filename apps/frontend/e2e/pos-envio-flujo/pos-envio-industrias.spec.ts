import { test, expect } from '@playwright/test';
import { BASE_URL, HAS_DEMO_CREDENTIALS } from '../fixtures/demo-account';
import {
  E2E,
  activateScheduled,
  chargeCash,
  dismissConfirmation,
  login,
  money,
  openCheckout,
  openPosWithProduct,
  pickCustomer,
  pickFirstDaySlot,
  pickPedido,
  scheduledEntry,
  seedLocal,
  type Industry,
} from './helpers';

/**
 * pos-envio-flujo · industrias (ADENDA-3 §13).
 *
 * - Comercio y servicios: aunque el ajuste esté encendido, «Pedido programado»
 *   no aparece en el cobro (regla de industria QUI-1001, solo restaurante y
 *   manufactura) y la venta normal con domicilio funciona.
 * - Manufactura: el programado cobrado se abre en «Pedidos del día» con el
 *   alcance de manufactura (#1460), sin el muro de pago ni la vista de cocina.
 */

test.use({ ignoreHTTPSErrors: true });
test.describe.configure({ mode: 'default' });

for (const industry of ['retail', 'service'] as Industry[]) {
  test.describe(`POS · ${industry} con ajuste de programados encendido`, () => {
    test.beforeAll(() => {
      if (HAS_DEMO_CREDENTIALS) seedLocal({ industry, scheduled: true });
    });

    test.beforeEach(async ({ page }) => {
      test.skip(!HAS_DEMO_CREDENTIALS, 'E2E_EMAIL / E2E_PASSWORD requeridos');
      await login(page);
    });

    test(`I-${industry} programado no aparece; domicilio fijo cobra la tarifa`, async ({ page }) => {
      await openPosWithProduct(page);
      const shell = await openCheckout(page);
      await expect(scheduledEntry(shell)).toHaveCount(0);
      await pickPedido(shell, E2E.methods.fixed);
      await pickCustomer(page, shell, E2E.customerNoCoords);
      await expect(shell.getByText(money(E2E.fixedPrice)).first()).toBeVisible({ timeout: 15_000 });
      const orderNumber = await chargeCash(page, shell);
      expect(orderNumber, 'la venta se confirma').not.toBeNull();
      await dismissConfirmation(page);
    });
  });
}

test.describe('POS · manufactura · programado abre como en #1460', () => {
  test.beforeAll(() => {
    if (HAS_DEMO_CREDENTIALS) seedLocal({ industry: 'manufacturing', scheduled: true });
  });

  test.beforeEach(async ({ page }) => {
    test.skip(!HAS_DEMO_CREDENTIALS, 'E2E_EMAIL / E2E_PASSWORD requeridos');
    await login(page);
  });

  test('I-manufacturing programado cobrado aparece en Pedidos del día', async ({ page }) => {
    await openPosWithProduct(page);
    const shell = await openCheckout(page);
    await activateScheduled(shell);
    await pickFirstDaySlot(shell);
    await pickPedido(shell, 'Para llevar');
    await pickCustomer(page, shell, E2E.customerWithAddress).catch(() => undefined);
    const orderNumber = await chargeCash(page, shell);
    expect(orderNumber, 'la venta se confirma con número').not.toBeNull();
    await dismissConfirmation(page);

    await page.goto(`${BASE_URL}/admin/scheduled-orders/day`);
    await expect(page.getByText(/actualiza tu plan|no disponible para tu industria/i)).toHaveCount(0);
    await expect(page.locator('app-production-day-list')).toBeVisible({ timeout: 20_000 });
  });
});
