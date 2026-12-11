import { test, expect, type Locator, type Page } from '@playwright/test';
import { HAS_DEMO_CREDENTIALS } from '../fixtures/demo-account';
import {
  E2E,
  login,
  money,
  openCheckout,
  openPosWithProduct,
  pedidoOption,
  pickCustomer,
  pickPedido,
  primaryCta,
  seedLocal,
  summaryShipping,
} from './helpers';

/**
 * Dirección escrita a mano con un método que cobra por distancia. Mientras el
 * formulario espera (debounce) o geocodifica la dirección nueva, el cobro
 * muestra «Calculando…» y nunca el aviso «sin ubicar»; el aviso sale solo si
 * la búsqueda terminó sin coordenadas o venció el tope de 15 s. Con tarifa
 * fija no se geocodifica nada.
 */

test.use({ ignoreHTTPSErrors: true });
test.describe.configure({ mode: 'default' });

const GEOCODE_FORWARD = /\/ecommerce\/geocoding\/forward/;
const UNLOCATED_TEXT = /No pudimos ubicar la dirección en el mapa|dirección no reconocida en el mapa/;
const QUOTE_NOTICE = 'No pudimos calcular el envío';
const STREET = 'Calle 15 # 7-20';
const RIOHACHA = { lat: 11.5444, lng: -72.907 };

/** Retiene el geocode `ms` y luego responde con `data` (null = sin resultado). */
async function holdGeocode(
  page: Page,
  ms: number,
  data: { lat: number | null; lng: number | null; precision?: string },
): Promise<string[]> {
  const calls: string[] = [];
  await page.route(GEOCODE_FORWARD, async (route) => {
    calls.push(route.request().url());
    await new Promise((resolve) => setTimeout(resolve, ms));
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ success: true, data }),
    });
  });
  return calls;
}

/**
 * Responde cada geocode según su turno: `plan[i]` = retraso y datos de la
 * llamada i (la última se repite). Un retraso mayor que el tope del POS deja
 * la búsqueda colgada; su respuesta tardía se ignora.
 */
async function geocodePlan(
  page: Page,
  plan: { ms: number; data: { lat: number | null; lng: number | null; precision?: string } }[],
): Promise<string[]> {
  const calls: string[] = [];
  await page.route(GEOCODE_FORWARD, async (route) => {
    const step = plan[Math.min(calls.length, plan.length - 1)];
    calls.push(route.request().url());
    await new Promise((resolve) => setTimeout(resolve, step.ms));
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ success: true, data: step.data }),
    }).catch(() => undefined);
  });
  return calls;
}

/** Selector DANE buscable de `app-address-form-fields`. */
async function pickFromSelector(form: Locator, label: string, option: string): Promise<void> {
  const selector = form.locator('app-selector').filter({ hasText: label }).first();
  await selector.locator('button').first().click();
  await selector.locator('input[type="text"]').fill(option);
  await selector.getByRole('button', { name: option }).first().click();
}

/** Escribe una dirección nueva (Riohacha) en el formulario visible. */
async function typeManualAddress(shell: Locator): Promise<void> {
  const form = shell.locator('app-address-form-fields').filter({ visible: true }).first();
  await expect(form).toBeVisible({ timeout: 15_000 });
  // El formulario compacto del POS ya trae la ciudad de la tienda y el
  // teléfono del cliente como chips («Riohacha, La Guajira · Colombia»); los
  // selectores DANE solo se usan si la ciudad no viene precargada.
  const cityChip = form.getByRole('status').filter({ hasText: 'Riohacha, La Guajira' });
  const street = form.locator('input[placeholder="Calle y número"]').filter({ visible: true }).first();
  await expect(street).toBeVisible({ timeout: 15_000 });
  const preloaded = await cityChip.first().waitFor({ state: 'visible', timeout: 5_000 })
    .then(() => true, () => false);
  if (!preloaded) {
    await pickFromSelector(form, 'Departamento', 'La Guajira');
    await pickFromSelector(form, 'Ciudad', 'Riohacha');
  }
  const phone = form.locator('input[placeholder="Teléfono de contacto"]').filter({ visible: true }).first();
  if (await phone.isVisible().catch(() => false)) await phone.fill('3001234567');
  await street.pressSequentially(STREET, { delay: 40 });
}

async function expectCalculatingWithoutNotice(shell: Locator): Promise<void> {
  await expect(summaryShipping(shell)).toContainText('Calculando…', { timeout: 5_000 });
  await expect(shell.getByText(QUOTE_NOTICE)).toHaveCount(0);
  await expect(shell.getByText(UNLOCATED_TEXT)).toHaveCount(0);
  await expect(shell.getByText('Define el envío para cobrar')).toHaveCount(0);
  // Si el CTA de esta vista cobra o confirma, queda deshabilitado mientras
  // ubica. En el paso de envío el CTA es «Continuar» (solo navega al paso
  // Cobro, se deshabilita únicamente al procesar); ahí no hay cobro posible y
  // el «Cobrar» del paso Cobro lo fija `confirmDisabled()` en el spec del shell.
  const cta = primaryCta(shell.page());
  const label = ((await cta.textContent()) ?? '').trim();
  if (/^Continuar\b/.test(label)) {
    test.info().annotations.push({ type: 'cta', description: 'CTA «Continuar» (navegación): sin cobro en esta vista' });
  } else {
    await expect(cta).toBeDisabled();
  }
}

test.describe('POS · cobro: dirección escrita a mano se ubica antes del aviso', () => {
  test.beforeAll(() => {
    if (HAS_DEMO_CREDENTIALS) seedLocal({ industry: 'manufacturing', scheduled: false });
  });

  test.beforeEach(async ({ page }) => {
    test.skip(!HAS_DEMO_CREDENTIALS, 'E2E_EMAIL / E2E_PASSWORD requeridos');
    await login(page);
  });

  test('geocode frenado: «Calculando…» sin aviso mientras ubica; sin resultado: el aviso sale al terminar', async ({ page }) => {
    const calls = await holdGeocode(page, 4_000, { lat: null, lng: null });
    await openPosWithProduct(page);
    const shell = await openCheckout(page);
    await pedidoOption(shell, E2E.methods.distance).click();
    await pickCustomer(page, shell, E2E.customerWithoutAddress);
    await typeManualAddress(shell);

    // Debounce y búsqueda en vuelo: calculando, nunca el aviso.
    await expectCalculatingWithoutNotice(shell);
    await expect.poll(() => calls.length, { timeout: 5_000 }).toBeGreaterThan(0);
    await expectCalculatingWithoutNotice(shell);

    // Terminó sin coordenadas: recién ahora «sin ubicar».
    await expect(shell.getByText(UNLOCATED_TEXT).filter({ visible: true }).first())
      .toBeVisible({ timeout: 15_000 });
    await expect(summaryShipping(shell)).not.toContainText('Calculando…');
  });

  test('geocode frenado con coordenadas: «Calculando…» y luego cotiza por km, sin aviso en ningún momento', async ({ page }) => {
    await holdGeocode(page, 4_000, { ...RIOHACHA, precision: 'exact' });
    await openPosWithProduct(page);
    const shell = await openCheckout(page);
    await pedidoOption(shell, E2E.methods.distance).click();
    await pickCustomer(page, shell, E2E.customerWithoutAddress);
    await typeManualAddress(shell);

    await expectCalculatingWithoutNotice(shell);
    await expect(summaryShipping(shell)).not.toContainText('Calculando…', { timeout: 20_000 });
    await expect(summaryShipping(shell)).not.toContainText(money(0));
    await expect(shell.getByText(UNLOCATED_TEXT)).toHaveCount(0);
    await expect(shell.getByText(QUOTE_NOTICE)).toHaveCount(0);
  });

  test('geocode frenado: en el paso Cobro el CTA de cobro está deshabilitado mientras ubica y se habilita al cotizar', async ({ page }) => {
    test.setTimeout(90_000);
    await holdGeocode(page, 12_000, { ...RIOHACHA, precision: 'exact' });
    await openPosWithProduct(page);
    const shell = await openCheckout(page);
    await pedidoOption(shell, E2E.methods.distance).click();
    await pickCustomer(page, shell, E2E.customerWithoutAddress);
    await typeManualAddress(shell);
    await expectCalculatingWithoutNotice(shell);

    // «Continuar» hasta que el CTA sea el del cobro (paso Cobro).
    const cta = primaryCta(page);
    for (let i = 0; i < 4 && /^Continuar\b/.test(((await cta.textContent()) ?? '').trim()); i++) {
      await cta.click();
      await page.waitForTimeout(300);
    }
    await expect(cta).not.toHaveText(/^\s*Continuar\b/);
    await expect(summaryShipping(shell)).toContainText('Calculando…');
    await expect(cta, 'no se cobra mientras ubica').toBeDisabled();
    await expect(shell.getByText(UNLOCATED_TEXT)).toHaveCount(0);

    await expect(summaryShipping(shell)).not.toContainText('Calculando…', { timeout: 20_000 });
    await expect(summaryShipping(shell)).not.toContainText(money(0));
    await expect(cta).toBeEnabled({ timeout: 10_000 });
  });

  test('geocode colgado más de 15 s: «sin ubicar» al vencer; corregir una letra vuelve a «Calculando…» y cotiza', async ({ page }) => {
    test.setTimeout(150_000);
    const calls = await geocodePlan(page, [
      { ms: 25_000, data: { ...RIOHACHA, precision: 'exact' } },
      { ms: 3_000, data: { ...RIOHACHA, precision: 'exact' } },
    ]);
    await openPosWithProduct(page);
    const shell = await openCheckout(page);
    await pedidoOption(shell, E2E.methods.distance).click();
    await pickCustomer(page, shell, E2E.customerWithoutAddress);
    await typeManualAddress(shell);

    await expectCalculatingWithoutNotice(shell);
    await expect.poll(() => calls.length, { timeout: 5_000 }).toBe(1);

    // Vence el tope: aviso «sin ubicar» y el chip «Ubicando…» se apaga.
    await expect(shell.getByText(UNLOCATED_TEXT).filter({ visible: true }).first())
      .toBeVisible({ timeout: 20_000 });
    await expect(summaryShipping(shell)).not.toContainText('Calculando…');
    await expect(shell.locator('.address-locating-chip')).toHaveCount(0);

    // Corrige una letra: de inmediato «Calculando…», sin aviso.
    const street = shell.locator('app-address-form-fields').filter({ visible: true }).first()
      .locator('input[placeholder="Calle y número"]').filter({ visible: true }).first();
    await street.press('End');
    await street.press('Backspace');
    await street.pressSequentially('1', { delay: 40 });
    await expectCalculatingWithoutNotice(shell);
    await expect.poll(() => calls.length, { timeout: 5_000 }).toBe(2);
    await expectCalculatingWithoutNotice(shell);

    // La búsqueda nueva responde con coordenadas: cotiza por km.
    await expect(summaryShipping(shell)).not.toContainText('Calculando…', { timeout: 20_000 });
    await expect(summaryShipping(shell)).not.toContainText(money(0));
    await expect(shell.getByText(UNLOCATED_TEXT)).toHaveCount(0);
    await expect(shell.getByText(QUOTE_NOTICE)).toHaveCount(0);
  });

  test('pasar a tarifa fija con el geocode en vuelo: su respuesta tardía no reabre «Calculando…» ni deja «Ubicando»', async ({ page }) => {
    test.setTimeout(90_000);
    const GEOCODE_MS = 8_000;
    const calls = await holdGeocode(page, GEOCODE_MS, { ...RIOHACHA, precision: 'exact' });
    await openPosWithProduct(page);
    const shell = await openCheckout(page);
    await pedidoOption(shell, E2E.methods.distance).click();
    await pickCustomer(page, shell, E2E.customerWithoutAddress);
    await typeManualAddress(shell);

    await expectCalculatingWithoutNotice(shell);
    await expect.poll(() => calls.length, { timeout: 5_000 }).toBe(1);
    const sentAt = Date.now();

    // Con la búsqueda en vuelo, el cajero cambia a tarifa fija.
    await pickPedido(shell, E2E.methods.fixed);
    await expect(summaryShipping(shell)).toContainText(money(E2E.fixedPrice), { timeout: 15_000 });
    await expect(shell.locator('.address-locating-chip')).toHaveCount(0);

    // El geocode responde (y un margen): el resumen nunca vuelve a «Calculando…».
    const until = sentAt + GEOCODE_MS + 4_000;
    while (Date.now() < until) {
      await expect(summaryShipping(shell)).not.toContainText('Calculando…', { timeout: 100 });
      await expect(shell.locator('.address-locating-chip')).toHaveCount(0, { timeout: 100 });
      await page.waitForTimeout(150);
    }
    await expect(summaryShipping(shell)).toContainText(money(E2E.fixedPrice));
    await expect(shell.getByText(UNLOCATED_TEXT)).toHaveCount(0);
    await expect(shell.getByText(QUOTE_NOTICE)).toHaveCount(0);
  });

  test('ida y vuelta distancia → fija → distancia con la calle corregida en vuelo: «Calculando…» y cotiza la calle nueva', async ({ page }) => {
    test.setTimeout(120_000);
    // A: la calle original se ubica rápido. B: la corrección tarda 8 s.
    const POINT_B = { lat: 11.5, lng: -72.92 };
    const calls = await geocodePlan(page, [
      { ms: 300, data: { ...RIOHACHA, precision: 'exact' } },
      { ms: 8_000, data: { ...POINT_B, precision: 'exact' } },
    ]);
    const quoted: { line1?: string; lat?: number }[] = [];
    page.on('request', (req) => {
      if (req.method() !== 'POST' || !/\/shipping\/calculate\b/.test(req.url())) return;
      const address = (req.postDataJSON() as { address?: { address_line1?: string; latitude?: number } })?.address;
      quoted.push({ line1: address?.address_line1, lat: address?.latitude });
    });
    await openPosWithProduct(page);
    const shell = await openCheckout(page);
    await pedidoOption(shell, E2E.methods.distance).click();
    await pickCustomer(page, shell, E2E.customerWithoutAddress);
    await typeManualAddress(shell);

    // A ubicada y cotizada por km.
    await expect.poll(() => calls.length, { timeout: 5_000 }).toBe(1);
    await expect(summaryShipping(shell)).not.toContainText('Calculando…', { timeout: 20_000 });
    await expect(summaryShipping(shell)).not.toContainText(money(0));

    // Corrige la calle: la búsqueda de B queda en vuelo.
    const street = shell.locator('app-address-form-fields').filter({ visible: true }).first()
      .locator('input[placeholder="Calle y número"]').filter({ visible: true }).first();
    await street.press('End');
    await street.press('Backspace');
    await street.pressSequentially('5', { delay: 40 });
    const line1B = ((await street.inputValue()) ?? '').trim();
    await expect.poll(() => calls.length, { timeout: 5_000 }).toBe(2);

    // Tarifa fija y de vuelta a distancia antes de que responda B.
    await pickPedido(shell, E2E.methods.fixed);
    await expect(summaryShipping(shell)).toContainText(money(E2E.fixedPrice), { timeout: 15_000 });
    const quotedBeforeReturn = quoted.length;
    await pickPedido(shell, E2E.methods.distance);

    // Vuelve a ubicar B: «Calculando…» sin aviso, nunca el precio con el punto A.
    await expectCalculatingWithoutNotice(shell);
    await expect.poll(() => calls.length, { timeout: 5_000 }).toBe(3);
    await expect(summaryShipping(shell)).not.toContainText('Calculando…', { timeout: 20_000 });
    const afterReturn = quoted.slice(quotedBeforeReturn);
    expect(afterReturn.filter((q) => q.line1 === line1B && q.lat === RIOHACHA.lat),
      'nunca cotiza la calle nueva con el punto viejo').toEqual([]);
    expect(afterReturn[afterReturn.length - 1], 'la última cotización es la de B')
      .toEqual({ line1: line1B, lat: POINT_B.lat });
    await expect(shell.getByText(UNLOCATED_TEXT)).toHaveCount(0);
  });

  test('tarifa fija: la dirección escrita no se geocodifica ni muestra «Ubicando»', async ({ page }) => {
    const calls = await holdGeocode(page, 4_000, { ...RIOHACHA, precision: 'exact' });
    await openPosWithProduct(page);
    const shell = await openCheckout(page);
    await pedidoOption(shell, E2E.methods.fixed).click();
    await pickCustomer(page, shell, E2E.customerWithoutAddress);
    await typeManualAddress(shell);

    await expect(shell.locator('.address-locating-chip')).toHaveCount(0);
    await expect(summaryShipping(shell)).toContainText(money(E2E.fixedPrice), { timeout: 15_000 });
    await expect(shell.getByText(UNLOCATED_TEXT)).toHaveCount(0);
    expect(calls, 'tarifa fija no geocodifica').toEqual([]);
  });
});
