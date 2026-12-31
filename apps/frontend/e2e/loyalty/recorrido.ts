import { mkdirSync, writeFileSync } from 'node:fs';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { Client } from 'pg';

/**
 * QUI-1492 · Los seis criterios de la tarjeta de fidelidad, en pantalla y con datos
 * inventados. Una sola historia, en orden: apagada → encendida → mesa → caja → premio →
 * anulación → tarjeta ajena → sin publicidad → apagada otra vez.
 */
const OUT = process.env.E2E_OUT ?? '/tmp/loyalty-e2e';
const PANEL = 'https://vendix.com';
const SHOP = 'https://cafe-prueba.vendix.com';
const STORE = 4;
const PASSWORD = process.env.E2E_PASSWORD ?? '1125634q';
const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1440, height: 900 };

const db = new Client({ connectionString: process.env.DATABASE_URL });
const tokens: Record<string, string> = {};
const facts: string[] = [];

type Json = Record<string, any>;

const rows = async (sql: string, values: unknown[] = []): Promise<Json[]> => (await db.query(sql, values)).rows;
const one = async (sql: string, values: unknown[] = []): Promise<any> => Object.values((await rows(sql, values))[0] ?? {})[0];

async function call(who: 'owner' | 'admin' | null, method: string, path: string, body?: unknown) {
  const res = await fetch(`http://127.0.0.1:3000/api/${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(who && { authorization: `Bearer ${tokens[who]}` }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Json };
}

async function api(who: 'owner' | 'admin', method: string, path: string, body?: unknown): Promise<any> {
  const res = await call(who, method, path, body);
  if (res.status >= 300) throw new Error(`${method} ${path} → ${res.status} ${JSON.stringify(res.body).slice(0, 600)}`);
  return res.body.data;
}

const settle = async (page: Page) => {
  await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => undefined);
  await page.waitForTimeout(600);
};

/** Celular y escritorio, claro y oscuro. `forced`: la tienda en línea, que no sigue al equipo. */
async function shots(page: Page, name: string, { sizes = ['celular', 'escritorio'], forced = false } = {}) {
  for (const size of sizes) {
    await page.setViewportSize(size === 'celular' ? PHONE : DESKTOP);
    for (const theme of ['claro', 'oscuro'] as const) {
      const dark = theme === 'oscuro';
      if (forced) await page.evaluate((d) => document.documentElement.setAttribute('data-theme', d ? 'dark' : 'light'), dark);
      else await page.emulateMedia({ colorScheme: dark ? 'dark' : 'light' });
      await page.waitForTimeout(500);
      await page.screenshot({ path: `${OUT}/${name}-${size}-${theme}.png` });
    }
  }
  if (forced) await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
  else await page.emulateMedia({ colorScheme: 'light' });
}

async function signIn(browser: Browser, email: string): Promise<Page> {
  const page = await (await browser.newContext({ viewport: DESKTOP })).newPage();
  await page.goto(`${PANEL}/auth/login`);
  await page.locator('input[type="email"]').fill(email);
  await page.locator('input[type="password"]').fill(PASSWORD);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL((url) => !url.pathname.startsWith('/auth/'));
  await settle(page);
  return page;
}

async function closeExtras(page: Page): Promise<void> {
  const week = page.getByRole('button', { name: 'Cerrar Tu semana en Vendix' });
  if (await week.isVisible().catch(() => false)) await week.click();
}

/** Abre por el QR de la mesa y pasa la bienvenida como un cliente que no se registra. */
async function sitDown(page: Page): Promise<void> {
  await page.goto(`${SHOP}/?mesa=qb-1`);
  // Se mira el botón: la etiqueta del componente mide cero y Playwright la da por oculta.
  const welcome = page.locator('app-table-welcome-wizard');
  await welcome.getByRole('button', { name: 'Continuar', exact: true }).click({ timeout: 60_000 });
  await welcome.getByRole('button', { name: /Continuar sin registrarme/ }).click();
  await expect(welcome).toHaveCount(0);
  await settle(page);
}

const product = (sku: string) => rows('select id, name, base_price::float price from products where sku=$1', [sku]).then(([p]) => p);

/** Una venta de caja pagada en efectivo. */
async function sell(sku: string, customer_id: number, more: Json = {}): Promise<number> {
  const p = await product(sku);
  const data = await api('owner', 'POST', 'store/payments/pos', {
    items: [{ product_id: p.id, product_name: p.name, quantity: 1, unit_price: p.price, total_price: p.price, tax_rate: 0 }],
    subtotal: p.price, tax_amount: 0, total_amount: p.price, currency: 'COP', requires_payment: true,
    payment_form: '1', delivery_type: 'direct_delivery', store_payment_method_id: await cash(),
    amount_received: p.price, customer_id, ...more,
  });
  return data.order.id;
}

const cash = () =>
  one(
    `select p.id from store_payment_methods p join system_payment_methods s on s.id=p.system_payment_method_id
      where p.store_id=$1 and s.type='cash' order by 1 limit 1`,
    [STORE],
  );

const stamps = (account: number) => one('select stamps_balance from loyalty_accounts where id=$1', [account]);
/** Espera ese avance; si no llega, dice cómo quedó medida cada venta. */
async function reaches(account: number, expected: number): Promise<void> {
  try {
    await expect.poll(() => stamps(account), { timeout: 60_000 }).toBe(expected);
  } catch (error) {
    console.log(JSON.stringify(await rows('select * from loyalty_evaluations order by 1')));
    throw error;
  }
}
const stock = async (sku: string) =>
  Number(await one('select sum(quantity_on_hand) from stock_levels where product_id=(select id from products where sku=$1)', [sku]));

/** Abre la caja con ese producto y ese cliente. */
async function posWith(page: Page, names: string[], customer: string): Promise<void> {
  await page.setViewportSize(DESKTOP);
  await page.goto(`${PANEL}/admin/pos`);
  const grid = page.locator('app-pos-product-selection').filter({ visible: true }).first();
  await expect(grid).toBeVisible({ timeout: 60_000 });
  await settle(page);
  await closeExtras(page);
  for (const name of names) {
    await grid.locator('input[placeholder*="Busca"]').first().fill(name);
    await grid.locator('.product-card').filter({ hasText: name }).first().click();
  }
  await page.locator('[title="Asignar o cambiar cliente"]').filter({ visible: true }).first().click();
  const modal = page.locator('app-pos-customer-modal');
  await modal.locator('input[placeholder^="Buscar por nombre"]').first().fill(customer);
  await modal.getByRole('button', { name: new RegExp(`Seleccionar ${customer}`) }).first().click();
  await expect(page.getByTestId('loyalty-progress').filter({ visible: true }).first()).toBeVisible();
}

/** El carrito en celular: la tarjeta se ve al abrir el detalle. */
async function posPhoneShots(page: Page, name: string): Promise<void> {
  await page.setViewportSize(PHONE);
  await page.getByRole('button', { name: 'Ver detalle' }).click();
  await expect(page.locator('app-pos-cart-modal').getByTestId('loyalty-progress')).toBeVisible();
  await page.locator('app-pos-cart-modal').getByTestId('loyalty-progress').scrollIntoViewIfNeeded();
  await shots(page, name, { sizes: ['celular'] });
  await page.getByRole('button', { name: 'Cerrar carrito' }).click();
  await page.setViewportSize(DESKTOP);
}

/** Cobra en efectivo desde la pantalla de cobro. */
async function payCash(page: Page): Promise<void> {
  await page.locator('button[aria-label^="Cobrar "]').filter({ visible: true }).first().click();
  const shell = page.locator('app-pos-checkout-shell');
  const cobro = shell.locator('[data-section="cobro"]');
  const cta = page.locator('[data-testid="pos-primary-cta"]');
  const done = page.locator('[data-testid="confirm-detail"]');
  await expect(shell.locator('[data-section="entrega"]')).toBeVisible();
  for (let i = 0; i < 10 && !(await done.isVisible().catch(() => false)); i++) {
    await page.waitForTimeout(900);
    const order = shell.getByRole('radiogroup', { name: 'Pedido' });
    if (await order.isVisible().catch(() => false)) {
      const now = order.getByRole('radio', { name: /Para llevar|Entrega directa|Entregar ahora/ }).first();
      if (await now.isVisible().catch(() => false)) await now.click();
      continue;
    }
    const open = await cobro.evaluate((el) => el.classList.contains('cs--open')).catch(() => false);
    const money = shell.getByRole('button', { name: /Efectivo/i }).filter({ visible: true }).first();
    if (open && (await money.isVisible().catch(() => false))) await money.click();
    if ((await cta.isVisible().catch(() => false)) && (await cta.isEnabled().catch(() => false))) await cta.click();
    await done.waitFor({ state: 'visible', timeout: 6_000 }).catch(() => undefined);
  }
  await expect(done).toBeVisible();
}

test.describe.serial('Tarjeta de fidelidad', () => {
  let owner: Page;
  let admin: Page;
  let guest: Page;
  let token = '';
  let account = 0;
  let customer = 0;
  let prizeSale = 0;
  let onSince = 0;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(420_000);
    mkdirSync(OUT, { recursive: true });
    await db.connect();
    for (const [who, email] of [['owner', 'owner@techsolutions.co'], ['admin', 'admin@vendix.online']] as const) {
      const res = await call(null, 'POST', 'auth/login', { email, password: PASSWORD });
      tokens[who] = res.body.data?.access_token;
      if (!tokens[who]) throw new Error(`login ${who}: ${res.status} ${JSON.stringify(res.body).slice(0, 400)}`);
    }
    owner = await signIn(browser, 'owner@techsolutions.co');
    admin = await signIn(browser, 'admin@vendix.online');
    guest = await (await browser.newContext({ viewport: PHONE })).newPage();
  });

  test.afterAll(async () => {
    writeFileSync(`${OUT}/resultados.txt`, `${facts.join('\n')}\n`);
    await db.end();
  });

  test('6 · con la función apagada nada aparece', async () => {
    await sitDown(guest);
    await expect(guest.getByTestId('loyalty-banner')).toHaveCount(0);
    await shots(guest, '60-apagada-tienda', { forced: true });
    await guest.goto(`${SHOP}/fidelidad`);
    await settle(guest);
    await expect(guest.getByText('Aceptar y activar mi tarjeta')).toHaveCount(0);

    await owner.goto(`${PANEL}/admin/marketing/loyalty`);
    await settle(owner);
    expect(new URL(owner.url()).pathname).not.toContain('loyalty');
    await owner.goto(`${PANEL}/admin/pos`);
    await expect(owner.locator('app-pos-product-selection').filter({ visible: true }).first()).toBeVisible({ timeout: 60_000 });
    await settle(owner);
    await closeExtras(owner);
    await expect(owner.locator('app-loyalty-panel')).toHaveCount(0);
    await shots(owner, '61-apagada-caja');

    const client = await one(`select id from users where username='qb-cli2'`);
    const order = await sell('QB-4-2', client);
    expect(await one('select state from orders where id=$1', [order])).toBeTruthy();
    expect(Number(await one('select count(*) from loyalty_ledger'))).toBe(0);
    facts.push('6 · Apagada: sin franja, sin página, sin menú y sin bloque en caja; la venta se cobra igual.');
  });

  test('Vendix la enciende para una tienda y la tienda la activa', async () => {
    await admin.goto(`${PANEL}/super-admin/system/loyalty`);
    const main = admin.getByRole('button', { name: 'Tarjeta de fidelidad en Vendix' });
    await expect(main).toBeVisible({ timeout: 60_000 });
    await main.click();
    // El interruptor se pinta antes de confirmar: solo cuenta lo que quedó guardado.
    const saved = admin.waitForResponse(
      (res) => res.request().method() === 'PATCH' && res.url().endsWith('/superadmin/loyalty/config'),
    );
    await admin.getByRole('button', { name: 'Encender', exact: true }).click();
    expect((await saved).status()).toBe(200);
    onSince = Date.now();
    await api('admin', 'PATCH', `superadmin/loyalty/stores/${STORE}`, { allowed: true });
    await admin.reload();
    await expect(admin.getByTestId('loyalty-health').locator('dd').first()).toBeVisible();
    await shots(admin, '01-super-administrador');

    await api('owner', 'PATCH', 'store/loyalty/settings', {
      enabled: true, offer_on_store_qr: true, offer_after_checkout: true, offer_own_qr: true, redeem_requires_card: false,
    });
    const prize = await product('QB-4-1');
    const made = await api('owner', 'POST', 'store/loyalty/programs', {
      design: {
        name: 'Limonada gratis', card_title: 'Amigos del café', bg_color: '#1F4D36', fg_color: '#FFFFFF',
        accent_color: '#F2C14E', icon: 'coffee',
      },
      rules: {
        earn_mode: 'purchase', min_purchase: 0, max_stamps_per_sale: 1, stamps_required: 3, welcome_stamps: 0,
        cooldown_minutes: 0, reward_type: 'product', reward_product_id: prize.id, claim_days: 30,
        on_complete: 'restart', earn_product_ids: [], earn_category_ids: [],
      },
    });
    const id = made.id ?? made.program?.id ?? (await one('select max(id) from loyalty_programs'));
    await api('owner', 'POST', `store/loyalty/programs/${id}/activate`, { accept_brand: true });

    await owner.reload();
    await owner.goto(`${PANEL}/admin/marketing/loyalty`);
    await expect(owner.locator('app-loyalty-configure')).toBeVisible({ timeout: 60_000 });
    await settle(owner);
    await closeExtras(owner);
    await shots(owner, '02-configurar');

    // Los avisos se guardan al escogerlos y siguen así al volver a entrar.
    const notices = owner.getByTestId('loyalty-notices');
    await notices.getByLabel('Máximo por cliente').selectOption({ label: '1 por semana' });
    const perWeek = () => one('select max(notices_per_week) from store_loyalty_settings').then(Number);
    await expect.poll(perWeek).toBe(1);
    await notices.getByLabel('Enviar también por').selectOption({ label: 'WhatsApp' });
    for (const size of ['celular', 'escritorio']) {
      await owner.setViewportSize(size === 'celular' ? PHONE : DESKTOP);
      await notices.evaluate((el) => el.scrollIntoView({ block: 'center' }));
      await shots(owner, '02-avisos', { sizes: [size] });
    }
    await notices.getByLabel('Enviar también por').selectOption({ label: 'Ninguno' });
    await notices.getByLabel('Máximo por cliente').selectOption({ label: '2 por semana' });
    await expect.poll(perWeek).toBe(2);
  });

  test('1 · QR de la mesa, tarjeta guardada y la compra pagada suma sola', async () => {
    const food = await product('QB-4-2');
    // La cuenta la abrió el QR al escanearlo; el mesero solo agrega.
    const session = await one(
      `select s.id from table_sessions s join tables t on t.id=s.table_id
        where t.public_token='qb-1' and s.closed_at is null order by s.id desc limit 1`,
    );
    expect(session).toBeTruthy();
    await api('owner', 'POST', `store/table-sessions/${session}/add-items`, { items: [{ product_id: food.id, quantity: 1 }] });

    await guest.goto(`${SHOP}/?mesa=qb-1`);
    await expect(guest.getByTestId('loyalty-banner')).toBeVisible({ timeout: 60_000 });
    await settle(guest);
    await shots(guest, '10-mesa-franja', { forced: true });
    await guest.setViewportSize(PHONE);
    await guest.getByTestId('loyalty-banner').getByRole('link').click();
    await expect(guest.getByRole('button', { name: 'Aceptar y activar mi tarjeta' })).toBeVisible();
    await guest.getByRole('textbox', { name: /^Nombre/ }).fill('Ana Prueba');
    await guest.getByRole('textbox', { name: /^Celular/ }).fill('3005550101');
    await expect(guest.getByTestId('promotions')).not.toBeChecked();
    await shots(guest, '11-activar', { forced: true });
    await guest.setViewportSize(PHONE);
    await guest.getByRole('button', { name: 'Aceptar y activar mi tarjeta' }).click();
    await guest.waitForURL(/\/fidelidad\/[^/?]{16,}/);
    token = new URL(guest.url()).pathname.split('/').pop()!;
    await settle(guest);
    await shots(guest, '12-tarjeta-nueva', { forced: true });

    const [card] = await rows('select account_id, public_id from loyalty_cards order by id desc limit 1');
    account = card.account_id;
    customer = await one('select customer_id from loyalty_accounts where id=$1', [account]);
    expect(await stamps(account)).toBe(0);

    // La API recuerda un minuto que estaba apagada; lo vendido en ese rato lo suma el barrido.
    await guest.waitForTimeout(Math.max(0, onSince + 65_000 - Date.now()));
    const order = await one('select order_id from table_sessions where id=$1', [session]);
    const total = Number(await one('select grand_total from orders where id=$1', [order]));
    await api('owner', 'POST', 'store/payments/pos', {
      table_session_id: session, subtotal: total, tax_amount: 0, total_amount: total, currency: 'COP',
      requires_payment: true, payment_form: '1', delivery_type: 'direct_delivery',
      store_payment_method_id: await cash(), amount_received: total,
    });
    await reaches(account, 1);
    await guest.reload();
    // Los movimientos se ven después de confirmar la tarjeta en caja.
    await expect(guest.getByTestId('stamps')).toHaveText('1 de 3');
    await expect(guest.getByTestId('movements')).toHaveCount(0);
    await settle(guest);
    await shots(guest, '13-tarjeta-con-sello', { forced: true });
    await api('owner', 'POST', `store/loyalty/cards/${card.public_id}/confirm`, {});
    facts.push('1 · La mesa se pagó y la tarjeta pasó sola de 0 a 1 sello.');
  });

  test('2 · completa la tarjeta y usa el premio una sola vez', async () => {
    await sell('QB-4-2', customer);
    await reaches(account, 2);

    await posWith(owner, ['Hamburguesa de prueba'], 'Ana');
    await expect(owner.getByTestId('loyalty-wins').filter({ visible: true }).first()).toBeVisible();
    await shots(owner, '20-caja-gana-premio', { sizes: ['escritorio'] });
    await posPhoneShots(owner, '20-caja-gana-premio');
    await payCash(owner);
    await expect(owner.getByTestId('loyalty-sale-result')).toBeVisible({ timeout: 60_000 });
    await shots(owner, '21-venta-completa');
    const reward = await one(`select id from loyalty_rewards where account_id=$1 and status='available'`, [account]);
    expect(reward).toBeTruthy();
    await guest.reload();
    await expect(guest.getByTestId('reward')).toBeVisible();
    await settle(guest);
    await shots(guest, '22-tarjeta-premio', { forced: true });

    const before = await stock('QB-4-1');
    await posWith(owner, ['Hamburguesa de prueba'], 'Ana');
    await expect(owner.getByTestId('loyalty-reward').filter({ visible: true }).first()).toBeVisible();
    await shots(owner, '23-caja-premio-para-usar', { sizes: ['escritorio'] });
    await posPhoneShots(owner, '23-caja-premio-para-usar');
    await owner.getByRole('button', { name: 'Usar premio' }).filter({ visible: true }).first().click();
    await expect(owner.getByTestId('loyalty-applied').filter({ visible: true }).first()).toBeVisible();
    await shots(owner, '24-caja-premio-aplicado', { sizes: ['escritorio'] });
    await posPhoneShots(owner, '24-caja-premio-aplicado');
    await payCash(owner);
    await expect(owner.getByTestId('loyalty-sale-result')).toBeVisible({ timeout: 60_000 });
    await shots(owner, '25-venta-con-premio');

    prizeSale = await one('select max(id) from orders where store_id=$1 and customer_id=$2', [STORE, customer]);
    const [sale] = await rows('select grand_total::float total, discount_amount::float discount from orders where id=$1', [prizeSale]);
    expect(sale).toMatchObject({ total: 15000, discount: 5000 });
    expect(before - (await stock('QB-4-1'))).toBe(1);
    expect(await one('select status from loyalty_rewards where id=$1', [reward])).toBe('used');
    const again = await call('owner', 'POST', `store/loyalty/rewards/${reward}/prepare`, { store_id: STORE });
    expect(again.body.error_code).toBe('LOYALTY_REWARD_TAKEN');

    // El asiento sale después del cobro.
    const books = () =>
      rows(
        `select e.id, sum(l.debit_amount)::float debit, sum(l.credit_amount)::float credit
           from accounting_entries e join accounting_entry_lines l on l.entry_id=e.id
          where (e.source_type like '%order%' and e.source_id=$1)
             or (e.source_type like '%payment%' and e.source_id in (select id from payments where order_id=$1))
          group by e.id`,
        [prizeSale],
      );
    await expect.poll(async () => (await books()).length, { timeout: 60_000 }).toBeGreaterThan(0);
    for (const entry of await books()) expect(entry.debit).toBeCloseTo(entry.credit, 2);
    facts.push('2 · Premio aplicado una vez: total 15.000, descuento 5.000, sale 1 limonada, asientos cuadrados; repetirlo se rechaza.');
  });

  test('3 · anular la venta quita el sello', async () => {
    await reaches(account, 1);
    const items = await rows('select id, quantity::float quantity from order_items where order_id=$1', [prizeSale]);
    await api('owner', 'POST', `store/orders/${prizeSale}/flow/refund`, {
      items: items.map((i) => ({ order_item_id: i.id, quantity: i.quantity, inventory_action: 'restock' })),
      include_shipping: false, refund_method: 'cash', reason: 'Prueba de anulación',
    });
    await reaches(account, 0);
    await guest.reload();
    await expect(guest.getByTestId('movements')).toBeVisible();
    await settle(guest);
    await guest.getByTestId('movements').scrollIntoViewIfNeeded();
    await shots(guest, '30-sello-quitado', { forced: true });
    await owner.goto(`${PANEL}/admin/marketing/loyalty`);
    // La pestaña de Fidelidad: el menú lateral también tiene un botón «Clientes».
    await owner.getByRole('tab', { name: 'Clientes', exact: true }).filter({ visible: true }).first().click();
    await owner.getByTestId('loyalty-card').first().click();
    await settle(owner);
    await shots(owner, '31-ficha-del-cliente');
    facts.push('3 · Al devolver la venta la tarjeta bajó de 1 a 0 sellos.');
  });

  test('4 · nadie ve ni usa la tarjeta de otro', async ({ browser }) => {
    const other = await (await browser.newContext({ viewport: PHONE })).newPage();
    const last = token.slice(-1) === 'A' ? 'B' : 'A';
    await other.goto(`${SHOP}/fidelidad/${token.slice(0, -4)}${last.repeat(4)}`);
    await expect(other.getByText('Esta tarjeta no está disponible')).toBeVisible({ timeout: 60_000 });
    // Como palabra: «semana» o «mañana» no son su nombre.
    await expect(other.getByText(/\bAna\b/)).toHaveCount(0);
    await settle(other);
    await shots(other, '40-tarjeta-ajena', { forced: true });
    await other.context().close();

    // El premio que le queda a Ana, en la venta de otro cliente.
    const stranger = await one(`select id from users where username='qb-cli2'`);
    const reward = await one(`select id from loyalty_rewards where account_id=$1 and status='available'`, [account]);
    expect(reward).toBeTruthy(); // volvió al anular la venta
    const { coupon_code } = await api('owner', 'POST', `store/loyalty/rewards/${reward}/prepare`, { store_id: STORE });
    const p = await product('QB-4-1');
    const res = await call('owner', 'POST', 'store/payments/pos', {
      items: [{ product_id: p.id, product_name: p.name, quantity: 1, unit_price: p.price, total_price: p.price, tax_rate: 0 }],
      subtotal: p.price, tax_amount: 0, total_amount: p.price, currency: 'COP', requires_payment: true, payment_form: '1',
      delivery_type: 'direct_delivery', store_payment_method_id: await cash(), amount_received: p.price,
      customer_id: stranger, coupon_code,
    });
    expect(res.body.error_code, JSON.stringify(res.body).slice(0, 400)).toBe('LOYALTY_REWARD_OTHER_CUSTOMER');
    expect(await one('select status from loyalty_rewards where id=$1', [reward])).toBe('available');
    facts.push('4 · Un enlace cambiado no abre nada y el premio de Ana se rechaza en la venta de otro cliente.');
  });

  test('5 · quien no aceptó promociones no recibe publicidad', async () => {
    const segment = await api('owner', 'POST', 'store/customers/crm/segments', { name: 'Con tarjeta', is_dynamic: false });
    await api('owner', 'POST', `store/customers/crm/segments/${segment.id}/members`, { customer_ids: [customer] });
    await db.query('update users set email=$2 where id=$1', [customer, 'ana.prueba@example.invalid']);
    const outcome: string[] = [];
    const estimate = async (content: Json): Promise<number> => {
      const data = await api('owner', 'POST', 'store/customers/crm/campaigns/estimate', { segment_ids: [segment.id], ...content });
      outcome.push(`${content.channel}: ${data.recipients} destinatarios, ${data.excluded_no_consent} sin permiso`);
      return data.recipients;
    };
    const messages = [
      { channel: 'sms', body: 'Hoy hay limonada' },
      { channel: 'email', subject: 'Hoy hay limonada', body: 'Ven hoy' },
    ];
    const answer = (value: string) =>
      db.query('update store_users set sms_consent=$3, email_consent=$3 where store_id=$1 and user_id=$2', [STORE, customer, value]);
    const [given] = await rows('select sms_consent, email_consent from store_users where store_id=$1 and user_id=$2', [STORE, customer]);
    expect(given).toEqual({ sms_consent: 'opted_out', email_consent: 'opted_out' });
    for (const content of messages) expect(await estimate(content), content.channel).toBe(0);
    // La misma persona, si acepta, sí cuenta: el 0 es por su respuesta y no por un grupo vacío.
    await answer('opted_in');
    for (const content of messages) expect(await estimate(content), content.channel).toBe(1);
    await answer('opted_out');
    writeFileSync(`${OUT}/5-publicidad.txt`, outcome.join('\n'));
    facts.push('5 · Ana no aceptó promociones: 0 destinatarios por SMS y correo; la misma persona, si acepta, da 1.');
  });

  test('6 · apagar de nuevo la esconde y no borra nada', async () => {
    const before = await one('select count(*) from loyalty_ledger');
    await api('admin', 'PATCH', 'superadmin/loyalty/config', { enabled: false });
    await guest.goto(`${SHOP}/fidelidad/${token}`);
    await settle(guest);
    await expect(guest.getByTestId('movements')).toHaveCount(0);
    await shots(guest, '62-apagada-otra-vez', { forced: true });
    await sell('QB-4-2', customer);
    expect(await one('select count(*) from loyalty_ledger')).toBe(before);

    await api('admin', 'PATCH', 'superadmin/loyalty/config', { enabled: true });
    await guest.reload();
    await expect(guest.getByTestId('movements')).toBeVisible();
    facts.push('6 · Apagada otra vez: la tarjeta no se ve y no se mueve; al encender vuelve completa.');
  });
});
