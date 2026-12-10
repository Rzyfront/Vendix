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
  openPosWithProduct,
  pickCustomer,
  pickPedido,
  pedidoList,
  section,
  seedLocal,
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
test.describe.configure({ mode: 'serial' });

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
    await shell.getByLabel('Editar costo de envío manualmente').check({ force: true });
    const input = shell.locator('#manual-shipping-price').filter({ visible: true }).first();
    await input.fill('12000');
    await input.blur();
    await goToCobro(page, shell);
    await expect(summaryShipping(shell)).toContainText(money(12000));
  });

  test('N5 domicilio gratis: «Envío gratis» y $0', async ({ page }) => {
    const shell = await toDelivery(page, E2E.methods.free, E2E.customerWithAddress);
    await expect(shell.locator('[data-testid="pos-free-shipping-label"]').filter({ visible: true })).toBeVisible({ timeout: 15_000 });
    await goToCobro(page, shell);
    await expect(freeShippingSummary(shell)).toHaveText('Envío gratis');
  });

  test('N6 domicilio gratis con precio a mano', async ({ page }) => {
    const shell = await toDelivery(page, E2E.methods.free, E2E.customerWithAddress);
    await expect(shell.locator('[data-testid="pos-free-shipping-label"]').filter({ visible: true })).toBeVisible({ timeout: 15_000 });
    await shell.getByLabel('Editar costo de envío manualmente').check({ force: true });
    const input = shell.locator('#manual-shipping-price').filter({ visible: true }).first();
    await input.fill('5000');
    await input.blur();
    await goToCobro(page, shell);
    await expect(summaryShipping(shell)).toContainText(money(5000));
    await expect(freeShippingSummary(shell)).toHaveCount(0);
  });

  test('N7 por distancia calculada: cliente con coordenadas cotiza > $0', async ({ page }) => {
    const shell = await toDelivery(page, E2E.methods.distance, E2E.customerWithAddress);
    const amount = shell.locator('.cost-row-amount').filter({ visible: true }).first();
    await expect(amount).toBeVisible({ timeout: 20_000 });
    await expect(amount).not.toHaveText(money(0));
    await goToCobro(page, shell);
    await expect(summaryShipping(shell)).not.toContainText(money(0));
  });

  test('N8 por distancia sin coordenadas: sigue exigiendo punto en el mapa', async ({ page }) => {
    const shell = await toDelivery(page, E2E.methods.distance, E2E.customerNoCoords);
    // Sin dirección guardada: el motor pide la dirección; con dirección sin
    // coordenadas pide el punto. En ambos casos no se cobra a ciegas.
    await expect(
      shell
        .getByText(/Marca la ubicación|No pudimos ubicar la dirección|Ubicación en el mapa|dirección/i)
        .filter({ visible: true })
        .first(),
    ).toBeVisible({ timeout: 15_000 });
  });

  test('N9 por distancia con precio a mano', async ({ page }) => {
    const shell = await toDelivery(page, E2E.methods.distance, E2E.customerWithAddress);
    const amount = shell.locator('.cost-row-amount').filter({ visible: true }).first();
    await expect(amount).toBeVisible({ timeout: 20_000 });
    await shell.getByLabel('Editar costo de envío manualmente').check({ force: true });
    const input = shell.locator('#manual-shipping-price').filter({ visible: true }).first();
    await input.fill('9000');
    await input.blur();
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
    await shell.getByLabel('Editar costo de envío manualmente').check({ force: true });
    const input = shell.locator('#manual-shipping-price').filter({ visible: true }).first();
    await input.fill('12000');
    await input.blur();
    await goToCobro(page, shell);
    await expect(summaryShipping(shell)).toContainText(money(12000));
    await editSection(shell, 'Pedido');
    await goToCobro(page, shell);
    await expect(summaryShipping(shell)).toContainText(money(12000));
  });
});
