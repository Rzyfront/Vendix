import { test, expect, type Locator, type Page } from '@playwright/test';
import { HAS_DEMO_CREDENTIALS } from '../fixtures/demo-account';
import {
  E2E,
  activateScheduled,
  chargeCash,
  clearCartIfAny,
  closeCheckout,
  dismissConfirmation,
  editSection,
  freeShippingSummary,
  goToCobro,
  login,
  money,
  openCheckout,
  openPosWithProduct,
  pickCustomer,
  pickFirstDaySlot,
  pickPedido,
  removeScheduled,
  scheduledEntry,
  scheduledSummary,
  section,
  seedLocal,
  orderShippingAudit,
  expectScheduledCleared,
  shippingCostAmount,
  freeShippingLabel,
  setManualShipping,
  sqlLocal,
  summaryShipping,
  type Industry,
} from './helpers';

/**
 * pos-envio-flujo · venta con «Pedido programado» (ADENDA-3 §10-§11).
 *
 * Como cajero en el POS, quiero activar «Pedido programado» dentro del cobro y
 * elegir día y franja en el mismo paso «Pedido» que la venta normal, para
 * programar la entrega sin un paso «Envío» aparte y con la misma lógica de
 * envío (sin mapa si el método no cobra por distancia; «Envío gratis» en $0;
 * precio recalculado al ir y volver).
 */

test.use({ ignoreHTTPSErrors: true });
test.describe.configure({ mode: 'default' });

/** «Pedido programado» solo existe en restaurante y manufactura (QUI-1001). */
const INDUSTRY = (process.env.E2E_INDUSTRY ?? 'manufacturing') as Industry;

async function openScheduled(page: Page): Promise<Locator> {
  await openPosWithProduct(page);
  const shell = await openCheckout(page);
  await activateScheduled(shell);
  await pickFirstDaySlot(shell);
  return shell;
}

/** Ningún paso «Envío» aparte: las secciones son las de la venta normal. */
async function expectNoEnvioStep(shell: Locator): Promise<void> {
  await expect(shell.locator('[data-section="envio"]')).toHaveCount(0);
}

test.describe(`POS · pedido programado · ${INDUSTRY}`, () => {
  test.beforeAll(() => {
    if (HAS_DEMO_CREDENTIALS) seedLocal({ industry: INDUSTRY, scheduled: true });
  });

  test.beforeEach(async ({ page }) => {
    test.skip(!HAS_DEMO_CREDENTIALS, 'E2E_EMAIL / E2E_PASSWORD requeridos');
    await login(page);
  });

  test('P1 activar + día/franja + para llevar: resumen con la entrega y sin paso Envío', async ({ page }) => {
    const shell = await openScheduled(page);
    await pickPedido(shell, 'Para llevar');
    await expectNoEnvioStep(shell);
    await pickCustomer(page, shell, E2E.customerWithAddress);
    await goToCobro(page, shell);
    await expect(scheduledSummary(shell)).toBeVisible();
    await expectNoEnvioStep(shell);
  });

  test('P2 programado + recoger en tienda', async ({ page }) => {
    const shell = await openScheduled(page);
    await pickPedido(shell, new RegExp(E2E.methods.pickup));
    await expectNoEnvioStep(shell);
    await pickCustomer(page, shell, E2E.customerWithAddress);
    await goToCobro(page, shell);
    await expect(scheduledSummary(shell)).toBeVisible();
  });

  test('P3 programado + domicilio tarifa fija sin coordenadas: sin mapa', async ({ page }) => {
    const shell = await openScheduled(page);
    await pickPedido(shell, E2E.methods.fixed);
    await pickCustomer(page, shell, E2E.customerNoCoords);
    await expect(shell.getByText(money(E2E.fixedPrice)).first()).toBeVisible({ timeout: 15_000 });
    await expect(shell.getByText('No pudimos ubicar la dirección en el mapa')).toHaveCount(0);
    await expectNoEnvioStep(shell);
    await goToCobro(page, shell);
    await expect(summaryShipping(shell)).toContainText(money(E2E.fixedPrice));
    await expect(scheduledSummary(shell)).toBeVisible();
  });

  test('P4 programado + domicilio tarifa fija con precio a mano', async ({ page }) => {
    const shell = await openScheduled(page);
    await pickPedido(shell, E2E.methods.fixed);
    await pickCustomer(page, shell, E2E.customerWithAddress);
    await expect(shell.getByText(money(E2E.fixedPrice)).first()).toBeVisible({ timeout: 15_000 });
    await setManualShipping(shell, 12000);
    await goToCobro(page, shell);
    await expect(summaryShipping(shell)).toContainText(money(12000));
  });

  test('P5 programado + domicilio gratis: «Envío gratis»', async ({ page }) => {
    const shell = await openScheduled(page);
    await pickPedido(shell, E2E.methods.free);
    await pickCustomer(page, shell, E2E.customerWithAddress);
    await goToCobro(page, shell);
    await expect(freeShippingSummary(shell)).toHaveText('Envío gratis');
  });

  test('P6 programado + domicilio gratis con precio a mano', async ({ page }) => {
    const shell = await openScheduled(page);
    await pickPedido(shell, E2E.methods.free);
    await pickCustomer(page, shell, E2E.customerWithAddress);
    await expect(await freeShippingLabel(shell)).toBeVisible({ timeout: 15_000 });
    await setManualShipping(shell, 5000);
    await goToCobro(page, shell);
    await expect(summaryShipping(shell)).toContainText(money(5000));
  });

  test('P7 programado + por distancia calculada', async ({ page }) => {
    const shell = await openScheduled(page);
    await pickPedido(shell, E2E.methods.distance);
    await pickCustomer(page, shell, E2E.customerWithAddress);
    const amount = await shippingCostAmount(shell);
    await expect(amount).toBeVisible({ timeout: 20_000 });
    await expect(amount).not.toHaveText(money(0));
    await goToCobro(page, shell);
    await expect(summaryShipping(shell)).not.toContainText(money(0));
  });

  test('P8 programado + por distancia con precio a mano', async ({ page }) => {
    const shell = await openScheduled(page);
    await pickPedido(shell, E2E.methods.distance);
    await pickCustomer(page, shell, E2E.customerWithAddress);
    await expect(await shippingCostAmount(shell)).toBeVisible({ timeout: 20_000 });
    await setManualShipping(shell, 9000);
    await goToCobro(page, shell);
    await expect(summaryShipping(shell)).toContainText(money(9000));
  });

  test('P9 ir y volver con programado: fija → gratis → fija recalcula y conserva la franja', async ({ page }) => {
    const shell = await openScheduled(page);
    await pickPedido(shell, E2E.methods.fixed);
    await pickCustomer(page, shell, E2E.customerWithAddress);
    await goToCobro(page, shell);
    await expect(summaryShipping(shell)).toContainText(money(E2E.fixedPrice));
    const when = ((await scheduledSummary(shell).textContent()) ?? '').trim();

    await editSection(shell, 'Pedido');
    await pickPedido(shell, E2E.methods.free);
    await goToCobro(page, shell);
    await expect(freeShippingSummary(shell)).toHaveText('Envío gratis');

    await editSection(shell, 'Pedido');
    await pickPedido(shell, E2E.methods.fixed);
    await goToCobro(page, shell);
    await expect(summaryShipping(shell)).toContainText(money(E2E.fixedPrice));
    await expect(scheduledSummary(shell)).toHaveText(when);
    await expectNoEnvioStep(shell);
  });

  test('P10 desactivar: «Quitar» borra día y franja del resumen', async ({ page }) => {
    const shell = await openScheduled(page);
    await pickPedido(shell, 'Para llevar');
    await removeScheduled(shell);
    await goToCobro(page, shell);
    await expect(scheduledSummary(shell)).toHaveCount(0);
  });

  // P1-B r2 — «Quitar» devuelve la venta tal como era, también con alias.
  test('P17 desactivar con alias: «Quitar» devuelve la venta con su alias', async ({ page }) => {
    await openPosWithProduct(page);
    const shell = await openCheckout(page);
    await pickPedido(shell, 'Para llevar');
    const aliasRadio = shell.getByRole('radio', { name: /^Alias/ }).filter({ visible: true }).first();
    if (!(await aliasRadio.isVisible({ timeout: 3_000 }).catch(() => false))) {
      await shell.getByRole('button', { name: 'Editar Cliente' }).click();
    }
    await aliasRadio.click();
    const aliasInput = shell.locator('input[aria-label="Nombre o referencia de la venta"]').filter({ visible: true }).first();
    await aliasInput.fill('Mesa 5');

    await activateScheduled(shell);
    await pickFirstDaySlot(shell);
    await removeScheduled(shell);
    await goToCobro(page, shell);
    await expect(scheduledSummary(shell)).toHaveCount(0);
    await expect(section(shell, 'cliente')).toContainText('Mesa 5');
  });

  test('P11 cerrar y reabrir el cobro conserva día y franja', async ({ page }) => {
    const shell = await openScheduled(page);
    await pickPedido(shell, 'Para llevar');
    await pickCustomer(page, shell, E2E.customerWithAddress);
    await goToCobro(page, shell);
    const when = ((await scheduledSummary(shell).textContent()) ?? '').trim();
    await closeCheckout(page);
    const again = await openCheckout(page);
    await goToCobro(page, again).catch(() => undefined);
    await expect(scheduledSummary(again)).toHaveText(when);
  });

  test('P12 vaciar el carrito borra la selección', async ({ page }) => {
    await openScheduled(page);
    await closeCheckout(page);
    await clearCartIfAny(page);
    await openPosWithProduct(page);
    const shell = await openCheckout(page);
    await expectScheduledCleared(shell);
  });

  test('P13 cobrar borra la selección y la orden queda programada', async ({ page }) => {
    const shell = await openScheduled(page);
    await pickPedido(shell, E2E.methods.fixed);
    await pickCustomer(page, shell, E2E.customerWithAddress);
    await expect(shell.getByText(money(E2E.fixedPrice)).first()).toBeVisible({ timeout: 15_000 });
    const orderNumber = await chargeCash(page, shell);
    if (orderNumber) {
      const scheduledAt = sqlLocal(
        `select coalesce(max(s.scheduled_start)::text, '') from order_fulfillment_schedules s join orders o on o.id = s.order_id where o.order_number = '${orderNumber}'`,
      );
      expect(scheduledAt, 'la orden cobrada queda programada').not.toBe('');
    }
    await dismissConfirmation(page);
    await openPosWithProduct(page);
    const again = await openCheckout(page);
    await expectScheduledCleared(again);
  });

  test('P15 programado + precio a mano cobrado: auditoría de quién lo puso', async ({ page }) => {
    const shell = await openScheduled(page);
    await pickPedido(shell, E2E.methods.fixed);
    await pickCustomer(page, shell, E2E.customerWithAddress);
    await setManualShipping(shell, 15000);
    await goToCobro(page, shell);
    await expect(summaryShipping(shell)).toContainText(money(15000));
    const orderNumber = await chargeCash(page, shell);
    expect(orderNumber, 'la confirmación muestra el número de orden').not.toBeNull();
    const audit = orderShippingAudit(orderNumber!);
    expect(audit.shippingCost).toBe(15000);
    expect(audit.overrideEvents, 'evento shipping_price_overridden').toBe(1);
    expect(audit.actorUserId).not.toBe('');
    await dismissConfirmation(page);
  });
});

test.describe(`POS · pedido programado apagado · ${INDUSTRY}`, () => {
  test.beforeAll(() => {
    if (HAS_DEMO_CREDENTIALS) seedLocal({ industry: INDUSTRY, scheduled: false });
  });

  test.beforeEach(async ({ page }) => {
    test.skip(!HAS_DEMO_CREDENTIALS, 'E2E_EMAIL / E2E_PASSWORD requeridos');
    await login(page);
  });

  test('P14 ajuste apagado: no aparece nada del programado', async ({ page }) => {
    await openPosWithProduct(page);
    const shell = await openCheckout(page);
    await expect(scheduledEntry(shell)).toHaveCount(0);
    await pickPedido(shell, E2E.methods.fixed);
    await expect(shell.getByText(/Pedido programado|Programar para más tarde/)).toHaveCount(0);
  });
});
