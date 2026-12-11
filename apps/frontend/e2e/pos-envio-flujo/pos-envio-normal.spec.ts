import { test, expect, type Page, type Locator } from '@playwright/test';
import { HAS_DEMO_CREDENTIALS } from '../fixtures/demo-account';
import {
  E2E,
  continueStep,
  editSection,
  goToCobro,
  freeShippingSummary,
  login,
  money,
  openCheckout,
  openPedido,
  openPosWithProduct,
  pickCustomer,
  pickPedido,
  pedidoList,
  section,
  seedLocal,
  customerCoords,
  chargeCash,
  dismissConfirmation,
  orderShippingAudit,
  shippingCostAmount,
  freeShippingLabel,
  setManualShipping,
  summaryShipping,
} from './helpers';

/**
 * pos-envio-flujo · venta normal (sin programado) × tipo de pedido × tarifa.
 *
 * Como cajero en el POS, quiero elegir en «Pedido» el tipo (para llevar,
 * recoger, domicilio) y el método de envío en una sola lista para cobrar con
 * el envío correcto sin pasos de más. Método sin cobro por distancia: sin
 * mapa ni geocodificar (ADENDA-2); tarifa $0 = «Envío gratis»; precio a mano
 * auditado; el precio se recalcula al ir y volver (ADENDA-3 §11).
 *
 * Industria: comercio (retail). Ajuste de programados apagado.
 */

test.use({ ignoreHTTPSErrors: true });
test.describe.configure({ mode: 'default' });

const INDUSTRY = (process.env.E2E_INDUSTRY ?? 'retail') as 'retail' | 'service' | 'manufacturing';

/** Registra peticiones de geocodificación para asertar que no ocurren. */
function watchGeocoding(page: Page): string[] {
  const hits: string[] = [];
  page.on('request', (req) => {
    if (/geocod/i.test(req.url())) hits.push(req.url());
  });
  return hits;
}

async function toDelivery(page: Page, method: string, customer: string): Promise<Locator> {
  await openPosWithProduct(page);
  const shell = await openCheckout(page);
  await pickPedido(shell, method);
  await pickCustomer(page, shell, customer);
  return shell;
}


test.describe(`POS · venta normal · ${INDUSTRY}`, () => {
  test.beforeAll(() => {
    if (HAS_DEMO_CREDENTIALS) seedLocal({ industry: INDUSTRY, scheduled: false });
  });

  test.beforeEach(async ({ page }) => {
    test.skip(!HAS_DEMO_CREDENTIALS, 'E2E_EMAIL / E2E_PASSWORD requeridos');
    await login(page);
  });

  test('N1 para llevar: sin envío ni paso Envío, llega a Cobro', async ({ page }) => {
    await openPosWithProduct(page);
    const shell = await openCheckout(page);
    await pickPedido(shell, 'Para llevar');
    await expect(shell.locator('[data-section="envio"]')).toHaveCount(0);
    await goToCobro(page, shell);
    await expect(freeShippingSummary(shell)).toHaveCount(0);
  });

  test('N2 recoger en tienda: método pickup en la lista, sin dirección', async ({ page }) => {
    await openPosWithProduct(page);
    const shell = await openCheckout(page);
    await openPedido(shell);
    await expect(pedidoList(shell).getByRole('radio', { name: new RegExp(E2E.methods.pickup) })).toBeVisible();
    await pickPedido(shell, new RegExp(E2E.methods.pickup));
    await expect(shell.locator('[data-section="envio"]')).toHaveCount(0);
    await expect(shell.getByText('Marca la ubicación', { exact: false })).toHaveCount(0);
    await pickCustomer(page, shell, E2E.customerWithAddress).catch(() => undefined);
    await goToCobro(page, shell);
  });

  test('N3 domicilio tarifa fija calculada: sin mapa ni geocodificar', async ({ page }) => {
    const geo = watchGeocoding(page);
    const shell = await toDelivery(page, E2E.methods.fixed, E2E.customerNoCoords);
    await expect(shell.getByText(money(E2E.fixedPrice)).first()).toBeVisible({ timeout: 15_000 });
    await expect(shell.getByText('No pudimos ubicar la dirección en el mapa')).toHaveCount(0);
    await expect(shell.getByText('Marca la ubicación', { exact: false })).toHaveCount(0);
    await goToCobro(page, shell);
    await expect(summaryShipping(shell)).toContainText(money(E2E.fixedPrice));
    expect(geo, 'método sin distancia no geocodifica').toEqual([]);
  });

  test('N4 domicilio tarifa fija con precio a mano', async ({ page }) => {
    const shell = await toDelivery(page, E2E.methods.fixed, E2E.customerWithAddress);
    await expect(shell.getByText(money(E2E.fixedPrice)).first()).toBeVisible({ timeout: 15_000 });
    await setManualShipping(shell, 12000);
    await goToCobro(page, shell);
    await expect(summaryShipping(shell)).toContainText(money(12000));
  });

  test('N5 domicilio gratis: «Envío gratis» y $0', async ({ page }) => {
    const shell = await toDelivery(page, E2E.methods.free, E2E.customerWithAddress);
    await expect(await freeShippingLabel(shell)).toBeVisible({ timeout: 15_000 });
    await goToCobro(page, shell);
    await expect(freeShippingSummary(shell)).toHaveText('Envío gratis');
  });

  test('N6 domicilio gratis con precio a mano', async ({ page }) => {
    const shell = await toDelivery(page, E2E.methods.free, E2E.customerWithAddress);
    await expect(await freeShippingLabel(shell)).toBeVisible({ timeout: 15_000 });
    await setManualShipping(shell, 5000);
    await goToCobro(page, shell);
    await expect(summaryShipping(shell)).toContainText(money(5000));
    await expect(freeShippingSummary(shell)).toHaveCount(0);
  });

  test('N7 por distancia calculada: cliente con coordenadas cotiza > $0 y no se pisa su ubicación', async ({ page }) => {
    const geo = watchGeocoding(page);
    const shell = await toDelivery(page, E2E.methods.distance, E2E.customerWithAddress);
    const amount = await shippingCostAmount(shell);
    await expect(amount).toBeVisible({ timeout: 20_000 });
    await expect(amount).not.toHaveText(money(0));
    await goToCobro(page, shell);
    await expect(summaryShipping(shell)).not.toContainText(money(0));
    await page.waitForTimeout(1_500);
    // La dirección ya tenía coordenadas (punto guardado): se cotiza con ellas,
    // sin geocodificar ni reescribirlas en la libreta del cliente.
    expect(customerCoords(E2E.customerWithAddress), 'coordenadas guardadas intactas').toBe(E2E.withAddressCoords);
    expect(geo, 'dirección con coordenadas no se geocodifica').toEqual([]);
  });

  test('N8 por distancia sin coordenadas: geocodifica la dirección y cotiza por km', async ({ page }) => {
    const geo = watchGeocoding(page);
    const shell = await toDelivery(page, E2E.methods.distance, E2E.customerNoCoords);
    const amount = await shippingCostAmount(shell);
    await expect(amount).toBeVisible({ timeout: 20_000 });
    await expect(amount).not.toHaveText(money(0));
    expect(geo.length, 'método por distancia sí geocodifica').toBeGreaterThan(0);
  });

  test('N8b por distancia y el mapa no ubica la dirección: exige marcar el punto', async ({ page }) => {
    seedLocal({ industry: INDUSTRY, scheduled: false }); // N8 guarda coords: vuelve a «sin coordenadas».
    // Geocodificador sin resultado (dirección que no se puede ubicar).
    await page.route('**/ecommerce/geocoding/**', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: { lat: null, lng: null } }) }),
    );
    const shell = await toDelivery(page, E2E.methods.distance, E2E.customerNoCoords);
    await openPedido(shell);
    await expect(
      shell.getByText(/Marca la ubicación|No pudimos ubicar la dirección en el mapa/).filter({ visible: true }).first(),
    ).toBeVisible({ timeout: 20_000 });
    await expect(section(shell, 'cobro')).not.toHaveClass(/cs--open/);
  });

  test('N9 por distancia con precio a mano', async ({ page }) => {
    const shell = await toDelivery(page, E2E.methods.distance, E2E.customerWithAddress);
    const amount = await shippingCostAmount(shell);
    await expect(amount).toBeVisible({ timeout: 20_000 });
    await setManualShipping(shell, 9000);
    await goToCobro(page, shell);
    await expect(summaryShipping(shell)).toContainText(money(9000));
  });

  test('N10 ir y volver: fija → gratis → fija recalcula (nunca 0 ni valor viejo)', async ({ page }) => {
    const shell = await toDelivery(page, E2E.methods.fixed, E2E.customerWithAddress);
    await expect(shell.getByText(money(E2E.fixedPrice)).first()).toBeVisible({ timeout: 15_000 });
    await goToCobro(page, shell);
    await expect(summaryShipping(shell)).toContainText(money(E2E.fixedPrice));

    await editSection(shell, 'Pedido');
    await pickPedido(shell, E2E.methods.free);
    await goToCobro(page, shell);
    await expect(freeShippingSummary(shell)).toHaveText('Envío gratis');

    await editSection(shell, 'Pedido');
    await pickPedido(shell, E2E.methods.fixed);
    await goToCobro(page, shell);
    await expect(summaryShipping(shell)).toContainText(money(E2E.fixedPrice));
    await expect(freeShippingSummary(shell)).toHaveCount(0);
  });

  test('N11 ir y volver: domicilio → para llevar quita el envío; volver lo recalcula', async ({ page }) => {
    const shell = await toDelivery(page, E2E.methods.fixed, E2E.customerWithAddress);
    await goToCobro(page, shell);
    await expect(summaryShipping(shell)).toContainText(money(E2E.fixedPrice));

    await editSection(shell, 'Pedido');
    await pickPedido(shell, 'Para llevar');
    await goToCobro(page, shell);
    await expect(shell.locator('.summary-row').filter({ hasText: /Env[ií]o/ })).toHaveCount(0);

    await editSection(shell, 'Pedido');
    await pickPedido(shell, E2E.methods.fixed);
    await goToCobro(page, shell);
    await expect(summaryShipping(shell)).toContainText(money(E2E.fixedPrice));
  });

  test('N12 ir y volver con precio a mano: se conserva al volver a Cobro', async ({ page }) => {
    const shell = await toDelivery(page, E2E.methods.fixed, E2E.customerWithAddress);
    await expect(shell.getByText(money(E2E.fixedPrice)).first()).toBeVisible({ timeout: 15_000 });
    await setManualShipping(shell, 12000);
    await goToCobro(page, shell);
    await expect(summaryShipping(shell)).toContainText(money(12000));
    await editSection(shell, 'Pedido');
    await goToCobro(page, shell);
    await expect(summaryShipping(shell)).toContainText(money(12000));
  });

  test('N13 cobrar con precio a mano: orden con ese envío y auditoría de quién lo puso', async ({ page }) => {
    const shell = await toDelivery(page, E2E.methods.fixed, E2E.customerWithAddress);
    await setManualShipping(shell, 12000);
    await goToCobro(page, shell);
    await expect(summaryShipping(shell)).toContainText(money(12000));
    const orderNumber = await chargeCash(page, shell);
    expect(orderNumber, 'la confirmación muestra el número de orden').not.toBeNull();
    const audit = orderShippingAudit(orderNumber!);
    expect(audit.shippingCost).toBe(12000);
    expect(audit.overrideEvents, 'evento shipping_price_overridden').toBe(1);
    expect(audit.actorUserId, 'queda registrado quién lo puso').not.toBe('');
    await dismissConfirmation(page);
  });

  // P1-A r2 — un fallo al cargar los métodos nunca se pinta como «la tienda no
  // tiene métodos»: avisa, ofrece «Reintentar» y, al recuperarse, la venta a
  // domicilio cotiza normalmente (también el motor, cuya carga falló igual).
  test('N16 falla la carga de métodos: avisa con «Reintentar» y al reintentar cotiza', async ({ page }) => {
    let failing = true;
    await page.route('**/shipping/methods*', (route) =>
      failing
        ? route.fulfill({ status: 500, contentType: 'application/json', body: '{"message":"e2e"}' })
        : route.continue(),
    );
    await openPosWithProduct(page);
    const shell = await openCheckout(page);
    await openPedido(shell);
    await expect(shell.getByText('No se pudieron cargar los métodos de envío', { exact: false })).toBeVisible({
      timeout: 15_000,
    });
    await expect(shell.getByText('Configurar envíos')).toHaveCount(0);

    failing = false;
    await shell.getByRole('button', { name: 'Reintentar' }).first().click();
    await expect(pedidoList(shell).getByRole('radio', { name: new RegExp(E2E.methods.fixed) })).toBeVisible({
      timeout: 15_000,
    });
    await pickPedido(shell, E2E.methods.fixed);
    await pickCustomer(page, shell, E2E.customerWithAddress);
    await expect(shell.getByText(money(E2E.fixedPrice)).first()).toBeVisible({ timeout: 15_000 });
    await goToCobro(page, shell);
    await expect(summaryShipping(shell)).toContainText(money(E2E.fixedPrice));
  });

  test('N14 cobrar con tarifa fija calculada: sin evento de precio manual', async ({ page }) => {
    const shell = await toDelivery(page, E2E.methods.fixed, E2E.customerWithAddress);
    await goToCobro(page, shell);
    await expect(summaryShipping(shell)).toContainText(money(E2E.fixedPrice));
    const orderNumber = await chargeCash(page, shell);
    expect(orderNumber).not.toBeNull();
    const audit = orderShippingAudit(orderNumber!);
    expect(audit.shippingCost).toBe(E2E.fixedPrice);
    expect(audit.overrideEvents).toBe(0);
    await dismissConfirmation(page);
  });
});
