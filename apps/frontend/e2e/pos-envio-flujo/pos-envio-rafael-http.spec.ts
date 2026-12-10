import { test, expect, type Locator, type Page } from '@playwright/test';
import { BASE_URL, HAS_DEMO_CREDENTIALS } from '../fixtures/demo-account';
import {
  E2E,
  activateScheduled,
  chargeCash,
  clearCartIfAny,
  closeCheckout,
  dismissConfirmation,
  dismissOverlays,
  login,
  money,
  openCheckout,
  pedidoList,
  pedidoOption,
  pickCustomer,
  pickFirstDaySlot,
  primaryCta,
  saleTypeGroup,
  section,
  seedLocal,
} from './helpers';

/**
 * pos-envio-flujo · rafael-bugs — el flujo REAL de Rafael en la tienda Roku.
 *
 * Rafael prueba en `http://vendix.com:4201` (HTTP, contexto NO seguro). Ahí
 * `crypto.randomUUID` no existe: el modal de anticipo que monta el paso Cobro
 * lo llamaba al construirse, el paso de pago quedaba vacío y «Confirmar Pago»
 * nunca se habilitaba. Las demás e2e corrían en HTTPS y además daban por
 * buenos los valores por defecto (Pedido y Cliente ya resueltos), por eso no
 * lo vieron. Este spec debe correr con `E2E_BASE_URL=http://vendix.com:4201`.
 *
 * Reglas que fija (decisión de Rafael):
 * - Al abrir el cobro nada viene elegido; el cajero elige Pedido y Cliente.
 * - Un clic en cualquier opción de Pedido la elige y avanza (Mesa abre el
 *   selector de mesa con ese mismo clic).
 * - El paso de pago se dibuja completo y la venta se cobra.
 */

test.use({ ignoreHTTPSErrors: true });
test.describe.configure({ mode: 'default' });

const INSECURE = BASE_URL.startsWith('http://');

/** Errores de la página (excepciones y `console.error`). */
function watchErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error' && /TypeError|randomUUID|ERROR/i.test(m.text())) {
      errors.push(`console: ${m.text().slice(0, 300)}`);
    }
  });
  return errors;
}

/** POS con el carrito vacío y los productos reales indicados. */
async function posWithProducts(page: Page, terms: string[]): Promise<void> {
  await page.goto(`${BASE_URL}/admin/pos`);
  const grid = page.locator('app-pos-product-selection').first();
  const search = grid.locator('input[placeholder*="Busca"]').first();
  await expect(search).toBeVisible({ timeout: 30_000 });
  await dismissOverlays(page);
  await clearCartIfAny(page);
  for (const term of terms) {
    await search.fill(term);
    const card = grid.locator('.product-card').filter({ hasText: new RegExp(term, 'i') }).first();
    await expect(card).toBeVisible({ timeout: 20_000 });
    await card.click();
  }
  await expect(page.locator('button[aria-label^="Cobrar "]').first()).toBeEnabled({ timeout: 15_000 });
}

async function expectNothingChosen(shell: Locator): Promise<void> {
  await expect(pedidoList(shell)).toBeVisible();
  await expect(pedidoList(shell).locator('[aria-checked="true"]')).toHaveCount(0);
  await expect(section(shell, 'entrega')).toHaveClass(/cs--open/);
  await expect(section(shell, 'cliente')).toHaveClass(/cs--todo/);
  await expect(shell.locator('.cs--done')).toHaveCount(0);
}

/** Un clic: la opción queda elegida y el panel pasa a Cliente sin otro clic. */
async function oneClickAdvancesToCliente(shell: Locator, title: string | RegExp): Promise<void> {
  await pedidoOption(shell, title).click();
  await expect(section(shell, 'cliente')).toHaveClass(/cs--open/, { timeout: 10_000 });
  await expect(section(shell, 'entrega')).toHaveClass(/cs--done/);
  await expect(section(shell, 'entrega').locator('.cs-summary')).toContainText(title);
}

test.describe('POS · flujo real de Rafael (HTTP, Roku)', () => {
  test.beforeAll(() => {
    if (HAS_DEMO_CREDENTIALS) seedLocal({ industry: 'manufacturing', scheduled: true });
  });

  test.beforeEach(async ({ page }) => {
    test.skip(!HAS_DEMO_CREDENTIALS, 'E2E_EMAIL / E2E_PASSWORD requeridos');
    test.skip(!INSECURE, 'Correr con E2E_BASE_URL=http://vendix.com:4201 (HTTP, como Rafael)');
    await login(page);
  });

  test('R1 venta mostrador: nada preseleccionado → Para llevar → Consumidor final → pago visible → cobra', async ({ page }) => {
    const errors = watchErrors(page);
    await posWithProducts(page, ['VODKA', 'VINO']);
    expect(await page.evaluate(() => window.isSecureContext)).toBe(false);

    const shell = await openCheckout(page);
    await expectNothingChosen(shell);

    await oneClickAdvancesToCliente(shell, 'Para llevar');
    // Rafael 15:21: «Consumidor final» viene marcado, pero el paso sigue
    // abierto (no se da por hecho ni avanza solo).
    await expect(saleTypeGroup(shell).locator('[aria-checked="true"]')).toHaveCount(1);
    await expect(saleTypeGroup(shell).getByRole('radio', { name: /Consumidor final/ })).toHaveAttribute('aria-checked', 'true');
    await page.waitForTimeout(800);
    await expect(section(shell, 'cliente')).toHaveClass(/cs--open/);
    await expect(section(shell, 'cobro')).toHaveClass(/cs--todo/);
    await expect(primaryCta(page)).toHaveText(/Continuar/);

    // Acción explícita del cajero: «Continuar» confirma Consumidor final.
    await primaryCta(page).click();
    const cobro = section(shell, 'cobro');
    await expect(cobro).toHaveClass(/cs--open/, { timeout: 10_000 });
    // El paso de pago se dibuja completo: métodos y monto.
    await expect(cobro.getByRole('button', { name: /Efectivo/i }).first()).toBeVisible({ timeout: 15_000 });
    await expect(cobro).toContainText(/Contado/);
    await expect(primaryCta(page)).toBeEnabled({ timeout: 15_000 });

    const orderNumber = await chargeCash(page, shell);
    expect(orderNumber, 'la venta se crea').not.toBeNull();
    await dismissConfirmation(page);
    expect(errors, 'sin errores en la consola').toEqual([]);
  });

  test('R6 Cliente: un clic en «Cliente registrado» y en «Editar» abre el buscador; «Volver» conserva el cliente', async ({ page }) => {
    const errors = watchErrors(page);
    await posWithProducts(page, ['VODKA']);
    const shell = await openCheckout(page);
    await oneClickAdvancesToCliente(shell, 'Para llevar');

    const search = shell
      .locator('app-pos-customer-selector input[placeholder^="Buscar por nombre"]')
      .filter({ visible: true })
      .first();
    // Un clic en «Cliente registrado» abre de una vez el buscador.
    await saleTypeGroup(shell).getByRole('radio', { name: /Cliente registrado/ }).click();
    await expect(search).toBeVisible({ timeout: 5_000 });
    await pickCustomer(page, shell, E2E.customerWithAddress);
    // 3 — elegido de la lista, Cliente se contrae sola.
    await expect(section(shell, 'cliente')).toHaveClass(/cs--done/, { timeout: 10_000 });
    const summary = ((await section(shell, 'cliente').locator('.cs-summary').textContent()) ?? '').trim();
    expect(summary).toContain(E2E.customerWithAddress);

    // 4b — un clic en «Editar» lleva directo al buscador: sin tarjetas intermedias.
    await section(shell, 'cliente').getByRole('button', { name: 'Editar Cliente' }).click();
    await expect(search).toBeVisible({ timeout: 5_000 });
    await expect(shell.locator('.cliente-collapsed')).toHaveCount(0);
    await expect(shell.locator('app-pos-customer-selector .selected-customer').filter({ visible: true })).toHaveCount(0);
    await page.screenshot({ path: process.env.E2E_CLIENTE_DESPUES ?? '/tmp/cliente-editar-despues.png' });

    // «Volver» deja el cliente que ya estaba.
    await shell.locator('app-pos-customer-selector .back-btn').filter({ visible: true }).first().click();
    await expect(section(shell, 'cliente')).toHaveClass(/cs--done/, { timeout: 10_000 });
    await expect(section(shell, 'cliente').locator('.cs-summary')).toHaveText(summary);
    expect(errors, 'sin errores en la consola').toEqual([]);
  });

  test('R3 domicilio tarifa fija: un clic → Cliente → cliente → Cobro con la tarifa → cobra', async ({ page }) => {
    const errors = watchErrors(page);
    await posWithProducts(page, ['VODKA']);
    const shell = await openCheckout(page);
    await expectNothingChosen(shell);

    await oneClickAdvancesToCliente(shell, E2E.methods.fixed);
    await pickCustomer(page, shell, E2E.customerWithAddress);
    await expect(section(shell, 'cobro')).toHaveClass(/cs--open/, { timeout: 20_000 });
    await expect(shell.getByText(money(E2E.fixedPrice)).first()).toBeVisible({ timeout: 15_000 });
    await expect(primaryCta(page)).toBeEnabled({ timeout: 15_000 });

    const orderNumber = await chargeCash(page, shell);
    expect(orderNumber, 'la venta se crea').not.toBeNull();
    await dismissConfirmation(page);
    expect(errors, 'sin errores en la consola').toEqual([]);
  });

  test('R4 pedido programado: franja → Para llevar → cliente → cobra', async ({ page }) => {
    const errors = watchErrors(page);
    await posWithProducts(page, ['VODKA']);
    const shell = await openCheckout(page);
    await expectNothingChosen(shell);

    await activateScheduled(shell);
    await pickFirstDaySlot(shell);
    await oneClickAdvancesToCliente(shell, 'Para llevar');
    await pickCustomer(page, shell, E2E.customerWithAddress);
    await expect(section(shell, 'cobro')).toHaveClass(/cs--open/, { timeout: 20_000 });
    await expect(primaryCta(page)).toBeEnabled({ timeout: 15_000 });

    const orderNumber = await chargeCash(page, shell);
    expect(orderNumber, 'la venta programada se crea').not.toBeNull();
    await dismissConfirmation(page);
    expect(errors, 'sin errores en la consola').toEqual([]);
  });
});

test.describe('POS · chip «Programar» en el encabezado de Pedido (HTTP)', () => {
  test.beforeAll(() => {
    if (HAS_DEMO_CREDENTIALS) seedLocal({ industry: 'manufacturing', scheduled: true });
  });

  test.beforeEach(async ({ page }) => {
    test.skip(!HAS_DEMO_CREDENTIALS, 'E2E_EMAIL / E2E_PASSWORD requeridos');
    test.skip(!INSECURE, 'Correr con E2E_BASE_URL=http://vendix.com:4201 (HTTP, como Rafael)');
    await login(page);
  });

  test('R5 chip: a la derecha de «Pedido», activar, ver resumen y quitar', async ({ page }) => {
    await posWithProducts(page, ['VODKA']);
    const shell = await openCheckout(page);
    const header = section(shell, 'entrega').locator('.section-title');
    const chip = header.getByRole('button', { name: 'Programar para más tarde' });
    await expect(chip).toBeVisible();
    await expect(chip).toHaveText('Programar');
    // Ya no hay botón ancho debajo de la lista.
    await expect(shell.locator('.sched-zone button[aria-label="Programar para más tarde"]')).toHaveCount(0);

    await chip.click();
    await expect(shell.locator('[aria-labelledby="pos-scheduled-day-label"]')).toBeVisible({ timeout: 10_000 });
    await pickFirstDaySlot(shell);
    const edit = header.getByRole('button', { name: 'Editar la programación' });
    await expect(edit).toHaveText(/^[A-ZÁÉÍÓÚ][a-záéíóú]+ \d{1,2} · \d{1,2}(:\d{2})?( am| pm)?-\d{1,2}(:\d{2})? (am|pm)$/);
    await expect(shell.locator('[aria-labelledby="pos-scheduled-day-label"]')).toHaveCount(0);
    await section(shell, 'entrega').screenshot({ path: process.env.E2E_CHIP_SHOT ?? '/tmp/chip-programar.png' });

    // El chip reabre el panel para cambiar el día/franja.
    await edit.click();
    await expect(shell.locator('[aria-labelledby="pos-scheduled-day-label"]')).toBeVisible();

    await header.getByRole('button', { name: 'Quitar la programación' }).click();
    await expect(chip).toBeVisible();
    await expect(chip).toHaveText('Programar');
    await expect(shell.locator('[aria-labelledby="pos-scheduled-day-label"]')).toHaveCount(0);
    await closeCheckout(page);
  });

  test('R6 chip en pantalla estrecha: el panel de día y franja sigue siendo usable', async ({ page }) => {
    // En 390 px el POS esconde el buscador de productos (vista móvil): se arma
    // el carrito en escritorio y se estrecha la ventana antes de abrir el cobro.
    await posWithProducts(page, ['VODKA']);
    await page.setViewportSize({ width: 390, height: 844 });
    // En móvil el botón del pie es «Cobrar $…» (sin el aria-label del de escritorio).
    await page.getByRole('button', { name: /^Cobrar \$/ }).filter({ visible: true }).first().click();
    const shell = page.locator('app-pos-checkout-shell');
    await expect(shell.locator('[data-section="entrega"]')).toBeVisible({ timeout: 15_000 });
    const header = section(shell, 'entrega').locator('.section-title');
    await header.getByRole('button', { name: 'Programar para más tarde' }).click();
    await pickFirstDaySlot(shell);
    await expect(header.getByRole('button', { name: 'Editar la programación' })).toBeVisible();
    await header.getByRole('button', { name: 'Quitar la programación' }).click();
    await expect(header.getByRole('button', { name: 'Programar para más tarde' })).toBeVisible();
  });
});

test.describe('POS · un clic en cada opción de Pedido (HTTP, restaurante)', () => {
  test.beforeAll(() => {
    if (HAS_DEMO_CREDENTIALS) seedLocal({ industry: 'restaurant', scheduled: true });
  });

  test.beforeEach(async ({ page }) => {
    test.skip(!HAS_DEMO_CREDENTIALS, 'E2E_EMAIL / E2E_PASSWORD requeridos');
    test.skip(!INSECURE, 'Correr con E2E_BASE_URL=http://vendix.com:4201 (HTTP, como Rafael)');
    await login(page);
  });

  test('R2 Mesa abre el selector con un clic; cancelar no elige nada', async ({ page }) => {
    await posWithProducts(page, ['VODKA']);
    const shell = await openCheckout(page);
    await expectNothingChosen(shell);

    await pedidoOption(shell, /Para consumir en mesa/).click();
    const picker = page.locator('app-pos-open-table-modal [role="dialog"], app-pos-open-table-modal .modal').first();
    await expect(picker).toBeVisible({ timeout: 10_000 });
    await page.keyboard.press('Escape');
    await expect(picker).toBeHidden({ timeout: 10_000 });
    await expect(section(shell, 'entrega')).toHaveClass(/cs--open/);
    await expect(pedidoList(shell).locator('[aria-checked="true"]')).toHaveCount(0);
  });

  for (const option of ['Para llevar', E2E.methods.pickup, E2E.methods.fixed, E2E.methods.free, E2E.methods.distance]) {
    test(`R2 un clic en «${option}» la elige y pasa a Cliente`, async ({ page }) => {
      await posWithProducts(page, ['VODKA']);
      const shell = await openCheckout(page);
      await expectNothingChosen(shell);
      await oneClickAdvancesToCliente(shell, option);
      await closeCheckout(page);
    });
  }
});
