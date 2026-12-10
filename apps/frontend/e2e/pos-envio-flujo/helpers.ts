import { execFileSync } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import * as path from 'node:path';
import { expect, type Locator, type Page } from '@playwright/test';
import { BASE_URL, DEMO_ACCOUNT } from '../fixtures/demo-account';

/**
 * pos-envio-flujo · helpers e2e del checkout POS (paso «Pedido» unificado).
 *
 * Solo stack LOCAL: `assertLocalStack()` corta si el host del BASE_URL no
 * resuelve a 127.0.0.1 (nunca producción). Los datos los prepara
 * `seed-local.sh` (idempotente) sobre la base local de Docker.
 */

export const SEED_SCRIPT = path.resolve(__dirname, 'seed-local.sh');

/** Nombres fijos sembrados por seed-local.sh (ver ese archivo). */
export const E2E = {
  product: 'Cafetera Oster 12 tazas',
  methods: {
    pickup: 'E2E Recoger en tienda',
    fixed: 'E2E Domicilio tarifa fija',
    free: 'E2E Domicilio gratis',
    distance: 'E2E Domicilio por distancia',
  },
  fixedPrice: 7000,
  /** Dirección guardada con coordenadas (Riohacha). */
  customerWithAddress: 'ConDireccion',
  /** Dirección guardada SIN coordenadas (ADENDA-2 caso a). */
  customerNoCoords: 'SinCoordenadas',
  /** Sin dirección guardada. */
  customerWithoutAddress: 'SinDireccion',
} as const;

export type Industry = 'retail' | 'service' | 'manufacturing' | 'restaurant';

let localChecked = false;

/** Corta la prueba si el vhost no apunta a la máquina local. */
export async function assertLocalStack(): Promise<void> {
  if (localChecked) return;
  const host = new URL(BASE_URL).hostname;
  const { address } = await lookup(host);
  if (address !== '127.0.0.1' && address !== '::1') {
    throw new Error(
      `E2E pos-envio-flujo solo corre contra el stack local: ${host} resuelve a ${address}`,
    );
  }
  localChecked = true;
}

/** Siembra/ajusta la tienda E2E (industria y ajuste de programados). */
export function seedLocal(opts: { industry: Industry; scheduled: boolean }): void {
  execFileSync(
    'bash',
    [SEED_SCRIPT, '--industry', opts.industry, '--scheduled', opts.scheduled ? 'on' : 'off'],
    { stdio: 'pipe', timeout: 60_000 },
  );
}

/** Ejecuta SQL de solo lectura contra la base local (verificaciones). */
export function sqlLocal(query: string): string {
  return execFileSync(
    'docker',
    ['exec', '-i', 'vendix_postgres', 'psql', '-U', process.env.E2E_PG_USER ?? 'username',
      '-d', process.env.E2E_PG_DB ?? 'vendix_db', '-tA', '-c', query],
    { encoding: 'utf8', timeout: 30_000 },
  ).trim();
}

export async function login(page: Page): Promise<void> {
  await assertLocalStack();
  await page.goto(`${BASE_URL}/auth/login`);
  await page.locator('input[type="email"]').fill(DEMO_ACCOUNT.email);
  await page.locator('input[type="password"]').fill(DEMO_ACCOUNT.password);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL((url) => !url.pathname.startsWith('/auth/login'), {
    timeout: 30_000,
  });
}

/** Abre el POS limpio y agrega el producto E2E al carrito. */
export async function openPosWithProduct(page: Page): Promise<void> {
  await page.goto(`${BASE_URL}/admin/pos`);
  const grid = page.locator('app-pos-product-selection').first();
  const search = grid.locator('input[placeholder*="Busca"]').first();
  await expect(search).toBeVisible({ timeout: 30_000 });
  await clearCartIfAny(page);
  await search.fill(E2E.product);
  const card = grid.locator('.product-card').filter({ hasText: E2E.product }).first();
  await expect(card).toBeVisible({ timeout: 20_000 });
  await card.click();
  await expect(page.locator('button[aria-label^="Cobrar "]').first()).toBeEnabled({
    timeout: 15_000,
  });
}

export async function clearCartIfAny(page: Page): Promise<void> {
  const clear = page.getByRole('button', { name: 'Vaciar carrito' }).first();
  if (await clear.isVisible().catch(() => false)) {
    if (await clear.isEnabled().catch(() => false)) {
      await clear.click();
      const confirm = page.getByRole('button', { name: /^Vaciar$/ }).last();
      if (await confirm.isVisible({ timeout: 3_000 }).catch(() => false)) {
        await confirm.click();
      }
    }
  }
}

/** Abre el modal de cobro (checkout shell). */
export async function openCheckout(page: Page): Promise<Locator> {
  await page.locator('button[aria-label^="Cobrar "]').first().click();
  const shell = page.locator('app-pos-checkout-shell');
  await expect(shell.locator('[data-section="entrega"]')).toBeVisible({ timeout: 15_000 });
  return shell;
}

/** Cierra el modal de cobro sin cobrar. */
export async function closeCheckout(page: Page): Promise<void> {
  await page.keyboard.press('Escape');
  await expect(page.locator('app-pos-checkout-shell [data-section="entrega"]')).toBeHidden({
    timeout: 10_000,
  });
}

export function pedidoList(shell: Locator): Locator {
  return shell.locator('[role="radiogroup"][aria-label="Pedido"]');
}

export function pedidoOption(shell: Locator, title: string | RegExp): Locator {
  return pedidoList(shell).getByRole('radio', { name: title });
}

/** Elige una fila de «Pedido» por su título visible. */
export async function pickPedido(shell: Locator, title: string | RegExp): Promise<void> {
  const opt = pedidoOption(shell, title);
  await opt.click();
  await expect(opt).toHaveAttribute('aria-checked', 'true');
}

export function primaryCta(page: Page): Locator {
  return page.locator('[data-testid="pos-primary-cta"]');
}

export async function continueStep(page: Page): Promise<void> {
  const cta = primaryCta(page);
  await expect(cta).toBeEnabled({ timeout: 15_000 });
  await cta.click();
}

/** Abre el paso indicado con su botón «Editar» (ir y volver entre pasos). */
export async function editSection(shell: Locator, label: string | RegExp): Promise<void> {
  await shell.getByRole('button', { name: typeof label === 'string' ? `Editar ${label}` : label }).click();
}

export function section(shell: Locator, key: 'entrega' | 'cliente' | 'cobro' | 'envio'): Locator {
  return shell.locator(`[data-section="${key}"]`);
}

/** Busca y elige un cliente en el selector visible del paso. */
export async function pickCustomer(page: Page, shell: Locator, name: string): Promise<void> {
  const input = shell
    .locator('app-pos-customer-selector input[placeholder^="Buscar por nombre"]')
    .filter({ visible: true })
    .first();
  await expect(input).toBeVisible({ timeout: 10_000 });
  await input.fill(name);
  const row = shell.getByText(name, { exact: false }).filter({ visible: true });
  await expect(row.first()).toBeVisible({ timeout: 15_000 });
  await row.first().click();
}

/** Monto del envío mostrado en el resumen del pedido (texto). */
export function summaryShipping(shell: Locator): Locator {
  return shell.locator('.summary-row').filter({ hasText: /Env[ií]o/ }).first();
}

export function freeShippingSummary(shell: Locator): Locator {
  return shell.locator('[data-testid="summary-free-shipping"]');
}

/** Precio formateado COP sin decimales tolerante a separadores. */
export function money(n: number): RegExp {
  const s = Math.round(n).toLocaleString('es-CO').replace(/\./g, '[.,]?');
  return new RegExp(`\\$\\s?${s}`);
}

/** Interruptor/zona «Pedido programado» dentro del checkout. */
export function scheduledEntry(shell: Locator): Locator {
  return shell
    .locator(
      'button[aria-label="Programar para más tarde"], [role="switch"][aria-labelledby="pos-scheduled-toggle-label"]',
    )
    .first();
}

export async function activateScheduled(shell: Locator): Promise<void> {
  await scheduledEntry(shell).click();
  await expect(shell.locator('[aria-labelledby="pos-scheduled-day-label"]')).toBeVisible({
    timeout: 10_000,
  });
}

/** Elige el primer día y la primera franja habilitados; devuelve sus textos. */
export async function pickFirstDaySlot(shell: Locator): Promise<{ day: string; slot: string }> {
  const day = shell
    .locator('[aria-labelledby="pos-scheduled-day-label"] button:not([disabled])')
    .first();
  await expect(day).toBeVisible({ timeout: 15_000 });
  const dayText = (await day.innerText()).trim();
  await day.click();
  const slot = shell
    .locator('[aria-labelledby="pos-scheduled-slot-label"] button:not([disabled])')
    .first();
  await expect(slot).toBeVisible({ timeout: 15_000 });
  const slotText = (await slot.innerText()).trim();
  await slot.click();
  await expect(slot).toHaveAttribute('aria-checked', 'true');
  return { day: dayText, slot: slotText };
}

export async function removeScheduled(shell: Locator): Promise<void> {
  await shell.getByRole('button', { name: 'Quitar la programación' }).first().click();
  await expect(scheduledEntry(shell)).toBeVisible();
}

/** Resumen lateral con el día/franja programados. */
export function scheduledSummary(shell: Locator): Locator {
  return shell.locator('[data-testid="summary-scheduled"]');
}

/** Avanza hasta Cobro con «Continuar» (máx. 4 pasos). */
export async function goToCobro(page: Page, shell: Locator): Promise<void> {
  const cobro = section(shell, 'cobro');
  for (let i = 0; i < 4; i++) {
    const open = await cobro
      .evaluate((el) => el.classList.contains('cs--open'))
      .catch(() => false);
    if (open) return;
    await continueStep(page);
  }
  await expect(cobro).toHaveClass(/cs--open/);
}

/**
 * Cobra en efectivo desde Cobro y espera la confirmación de la venta.
 * Devuelve el número de orden si la confirmación lo muestra.
 */
export async function chargeCash(page: Page, shell: Locator): Promise<string | null> {
  await goToCobro(page, shell);
  const cash = shell.getByRole('button', { name: /Efectivo/i }).filter({ visible: true }).first();
  if (await cash.isVisible({ timeout: 3_000 }).catch(() => false)) await cash.click();
  const confirm = page.locator('[data-testid="confirm-detail"]');
  for (let i = 0; i < 3 && !(await confirm.isVisible().catch(() => false)); i++) {
    const cta = primaryCta(page);
    if (await cta.isVisible().catch(() => false)) {
      await expect(cta).toBeEnabled({ timeout: 15_000 });
      await cta.click();
    }
    await confirm.waitFor({ state: 'visible', timeout: 8_000 }).catch(() => undefined);
  }
  await expect(confirm).toBeVisible({ timeout: 20_000 });
  const text = await page.locator('app-pos-order-confirmation').innerText().catch(() => '');
  return /POS-\d{4}-\d+/.exec(text)?.[0] ?? null;
}

/** Cierra la confirmación de venta y vuelve al POS. */
export async function dismissConfirmation(page: Page): Promise<void> {
  const btn = page.getByRole('button', { name: /Nueva venta|Cerrar|Continuar vendiendo/i }).filter({ visible: true }).first();
  if (await btn.isVisible({ timeout: 3_000 }).catch(() => false)) await btn.click();
  else await page.keyboard.press('Escape');
}
