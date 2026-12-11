import { execFileSync } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import * as fs from 'node:fs';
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
  product: 'E2E Envio Producto',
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
  /** Coordenadas sembradas de «ConDireccion» (lat|lng como las devuelve psql). */
  withAddressCoords: '11.54419000|-72.90698000',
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

/** Sesión guardada (fuera del repo) para no repetir el login en cada test. */
export const AUTH_STATE = process.env.E2E_AUTH_STATE ?? '/tmp/pos-envio-flujo-e2e-auth.json';

/**
 * Deja la página autenticada. Reutiliza la sesión guardada (el backend
 * bloquea tras varios inicios de sesión seguidos); si expiró, entra por UI
 * —el guard hidrata NgRx solo vía ese flujo— y la vuelve a guardar.
 */
export async function login(page: Page): Promise<void> {
  await assertLocalStack();
  if (fs.existsSync(AUTH_STATE)) {
    const state = JSON.parse(fs.readFileSync(AUTH_STATE, 'utf8')) as {
      cookies: Parameters<ReturnType<Page['context']>['addCookies']>[0];
      origins: { origin: string; localStorage: { name: string; value: string }[] }[];
    };
    await page.context().addCookies(state.cookies);
    await page.context().addInitScript((origins) => {
      const mine = origins.find((o) => o.origin === window.location.origin);
      if (!mine || window.sessionStorage.getItem('__e2e_seeded')) return;
      for (const kv of mine.localStorage) window.localStorage.setItem(kv.name, kv.value);
      window.sessionStorage.setItem('__e2e_seeded', '1');
    }, state.origins);
    await page.goto(`${BASE_URL}/admin/pos`);
    const ok = await page
      .waitForURL((url) => url.pathname.startsWith('/admin'), { timeout: 15_000 })
      .then(() => page.locator('app-pos-product-selection').first().waitFor({ timeout: 30_000 }))
      .then(() => true)
      .catch(() => false);
    if (ok && !page.url().includes('/auth/')) return;
  }
  await page.goto(`${BASE_URL}/auth/login`);
  await page.locator('input[type="email"]').fill(DEMO_ACCOUNT.email);
  await page.locator('input[type="password"]').fill(DEMO_ACCOUNT.password);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL((url) => !url.pathname.startsWith('/auth/login'), {
    timeout: 30_000,
  });
  await page.context().storageState({ path: AUTH_STATE });
}

/** Abre el POS limpio y agrega el producto E2E al carrito. */
export async function openPosWithProduct(page: Page): Promise<void> {
  await page.goto(`${BASE_URL}/admin/pos`);
  const grid = page.locator('app-pos-product-selection').first();
  const search = grid.locator('input[placeholder*="Busca"]').first();
  await expect(search).toBeVisible({ timeout: 30_000 });
  await dismissOverlays(page);
  await clearCartIfAny(page);
  await search.fill(E2E.product);
  const card = grid.locator('.product-card').filter({ hasText: E2E.product }).first();
  await expect(card).toBeVisible({ timeout: 20_000 });
  await card.click();
  await expect(page.locator('button[aria-label^="Cobrar "]').first()).toBeEnabled({
    timeout: 15_000,
  });
}

/** Cierra overlays ajenos al flujo (p. ej. «Tu semana en Vendix»). */
export async function dismissOverlays(page: Page): Promise<void> {
  const stories = page.getByRole('button', { name: 'Cerrar Tu semana en Vendix' });
  if (await stories.isVisible({ timeout: 2_000 }).catch(() => false)) {
    await stories.click();
    await expect(stories).toBeHidden({ timeout: 5_000 });
  }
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
  await openPedido(shell);
  const opt = pedidoOption(shell, title);
  await opt.click();
  // Un toque decide: «Para llevar» puede cerrar el paso y avanzar solo; vale
  // la opción marcada o el resumen del paso con ese título.
  const done = shell.locator('[data-section="entrega"] .cs-summary');
  await expect
    .poll(
      async () => {
        if ((await opt.getAttribute('aria-checked', { timeout: 500 }).catch(() => null)) === 'true') return true;
        const txt = (await done.textContent({ timeout: 500 }).catch(() => '')) ?? '';
        return typeof title === 'string' ? txt.includes(title) : title.test(txt);
      },
      { timeout: 10_000 },
    )
    .toBe(true);
}

/** Abre «Pedido» (la venta rápida lo deja resuelto y salta a Cobro). */
export async function openPedido(shell: Locator): Promise<void> {
  const list = pedidoList(shell);
  if (await list.isVisible().catch(() => false)) return;
  await shell.getByRole('button', { name: 'Editar Pedido' }).click();
  await expect(list).toBeVisible({ timeout: 10_000 });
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
  // «Pedido» puede seguir abierto (avance automático aún en curso): idempotente.
  if (label === 'Pedido') {
    await shell.page().waitForTimeout(700);
    return openPedido(shell);
  }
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
  // Un clic en el método avanza solo a Cliente (AJUSTE 2): esperar a que el
  // buscador o «Tipo de venta» estén a la vista antes de decidir.
  await expect
    .poll(
      async () =>
        (await input.isVisible().catch(() => false)) ||
        (await saleTypeGroup(shell).isVisible().catch(() => false)),
      { timeout: 15_000 },
    )
    .toBe(true);
  if (!(await input.isVisible().catch(() => false))) {
    // Paso Cliente en «Tipo de venta»: elegir «Cliente registrado».
    const registered = saleTypeGroup(shell).getByRole('radio', { name: /Cliente registrado/ });
    if (await registered.isVisible().catch(() => false)) await registered.click();
    if (!(await input.isVisible({ timeout: 3_000 }).catch(() => false))) await continueStep(page);
  }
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

/**
 * Espera a que la cotización llegue al resumen (fila «Envío») y a que el
 * paso «Pedido» termine su avance automático, para no reabrirlo a destiempo.
 */
export async function settleQuote(shell: Locator): Promise<void> {
  await expect(shell.locator('.summary-row').filter({ hasText: /Env[ií]o/ }).first()).toBeVisible({
    timeout: 20_000,
  });
  await shell.page().waitForTimeout(800);
}

/** Tarjeta del costo de envío del motor embebido en «Pedido» (lo reabre). */
export async function shippingCostAmount(shell: Locator): Promise<Locator> {
  await settleQuote(shell);
  await openPedido(shell);
  return shell.locator('[data-section="entrega"] .cost-row-amount').filter({ visible: true }).first();
}

export async function freeShippingLabel(shell: Locator): Promise<Locator> {
  await settleQuote(shell);
  await openPedido(shell);
  return shell.locator('[data-testid="pos-free-shipping-label"]').filter({ visible: true });
}

/** Activa «Editar costo manualmente» y digita el precio del envío. */
export async function setManualShipping(shell: Locator, amount: number): Promise<void> {
  await settleQuote(shell);
  await openPedido(shell);
  const toggle = shell.getByRole('button', { name: 'Editar costo de envío manualmente' }).filter({ visible: true }).first();
  await toggle.click();
  const input = shell.locator('#manual-shipping-price').filter({ visible: true }).first();
  await expect(input).toBeVisible({ timeout: 5_000 });
  await input.fill(String(amount));
  await input.blur();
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
  await openPedido(shell);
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
  // Con día y franja elegidos el selector se pliega en «Programado · …».
  await expect(shell.getByRole('button', { name: 'Editar la programación' }).first()).toBeVisible({
    timeout: 10_000,
  });
  return { day: dayText, slot: slotText };
}

export async function removeScheduled(shell: Locator): Promise<void> {
  await openPedido(shell);
  await shell.getByRole('button', { name: 'Quitar la programación' }).first().click();
  await expect(scheduledEntry(shell)).toBeVisible();
}

/** «Pedido programado» sin selección: interruptor visible y sin «Quitar». */
export async function expectScheduledCleared(shell: Locator): Promise<void> {
  await openPedido(shell);
  await expect(scheduledEntry(shell)).toBeVisible();
  await expect(shell.getByRole('button', { name: 'Quitar la programación' })).toHaveCount(0);
  await expect(scheduledSummary(shell)).toHaveCount(0);
}

/** Resumen lateral con el día/franja programados. */
export function scheduledSummary(shell: Locator): Locator {
  return shell.locator('[data-testid="summary-scheduled"]');
}

/**
 * Avanza hasta Cobro pulsando solo «Continuar» (máx. 4 pasos). Nunca pulsa el
 * CTA cuando ya dice «Cobrar»: el paso puede avanzar solo (un toque decide) y
 * pulsar a destiempo cobraría la venta.
 */
export async function goToCobro(page: Page, shell: Locator): Promise<void> {
  const cobro = section(shell, 'cobro');
  const isOpen = async (): Promise<boolean> =>
    cobro.evaluate((el) => el.classList.contains('cs--open')).catch(() => false);
  for (let i = 0; i < 4; i++) {
    await page.waitForTimeout(700);
    if (await isOpen()) return;
    // Nada viene elegido (rafael-bugs): en Cliente sin elegir, el cajero
    // elige «Consumidor final»; «Continuar» no elige por él.
    if (await chooseConsumidorFinalIfPending(shell)) continue;
    const cta = primaryCta(page);
    await expect(cta).toBeEnabled({ timeout: 15_000 });
    const label = ((await cta.textContent()) ?? '').trim();
    if (!/Continuar/i.test(label)) break;
    if (await isOpen()) return;
    await cta.click();
  }
  await expect(cobro).toHaveClass(/cs--open/);
}

/** «Tipo de venta» del paso Cliente. */
export function saleTypeGroup(shell: Locator): Locator {
  return shell.locator('[role="radiogroup"][aria-label="Tipo de venta"]').filter({ visible: true });
}

/**
 * Cliente abierto sin nada elegido: elige «Consumidor final» (si se puede) con
 * un clic, como el cajero. Devuelve si hizo la elección.
 */
export async function chooseConsumidorFinalIfPending(shell: Locator): Promise<boolean> {
  const open = await section(shell, 'cliente')
    .evaluate((el) => el.classList.contains('cs--open'))
    .catch(() => false);
  if (!open) return false;
  const group = saleTypeGroup(shell);
  if (!(await group.isVisible().catch(() => false))) return false;
  if ((await group.locator('[aria-checked="true"]').count()) > 0) return false;
  const anon = group.getByRole('radio', { name: /Consumidor final/ });
  if (!(await anon.isEnabled().catch(() => false))) return false;
  await anon.click();
  return true;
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

/** lat|lng de la dirección principal de un cliente E2E (por apellido). */
export function customerCoords(lastName: string): string {
  return sqlLocal(
    `select coalesce(a.latitude::text, '') || '|' || coalesce(a.longitude::text, '') from addresses a ` +
      `join users u on u.id = a.user_id where u.email like 'e2e-envio-%' and u.last_name = '${lastName.replace(/'/g, '')}' limit 1`,
  );
}

/** Costo de envío cobrado y auditoría del precio manual de una orden (DB local). */
export function orderShippingAudit(orderNumber: string): {
  shippingCost: number;
  overrideEvents: number;
  actorUserId: string;
} {
  const row = sqlLocal(
    `select o.shipping_cost, count(e.id), coalesce(max(e.actor_user_id)::text, '') from orders o ` +
      `left join order_events e on e.order_id = o.id and e.event_type = 'shipping_price_overridden' ` +
      `where o.order_number = '${orderNumber.replace(/'/g, '')}' group by o.shipping_cost`,
  );
  const [cost, count, actor] = row.split('|');
  return { shippingCost: Number(cost), overrideEvents: Number(count), actorUserId: actor ?? '' };
}

/** Cierra la confirmación de venta y vuelve al POS. */
export async function dismissConfirmation(page: Page): Promise<void> {
  const btn = page.getByRole('button', { name: /Nueva compra|Nueva venta|Continuar vendiendo/i }).filter({ visible: true }).first();
  if (await btn.isVisible({ timeout: 3_000 }).catch(() => false)) await btn.click();
  else await page.keyboard.press('Escape');
}
