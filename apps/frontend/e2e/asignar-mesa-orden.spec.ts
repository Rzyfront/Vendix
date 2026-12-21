import { expect, test, type Page } from '@playwright/test';
import { BASE_URL, HAS_DEMO_CREDENTIALS } from './fixtures/demo-account';
import {
  CATALOG,
  STORE_ID,
  StoreApi,
  assertLocalStack,
  assignModal,
  dismissOverlays,
  gotoApp,
  login,
  openOrder,
  shot,
  sql,
  sqlRow,
} from './fixtures/asignar-mesa';

/**
 * Hotfix «asignar mesa desde el detalle de la orden» — validación e2e de los
 * criterios de producción contra el stack LOCAL (nunca producción).
 *
 * Como cajero/mesero de un restaurante en el panel de la tienda, quiero pasar
 * una orden abierta (tienda en línea, POS para recoger…) a una mesa desde su
 * detalle, para atender en el local a quien llegó a comer, sin descuadrar
 * envío, total, pagos ni caja.
 *
 * Datos: mesas y órdenes nuevas por la API real (marcadas «E2E-AM»), una
 * corrida = un sufijo único. Verificación: lo que se ve en pantalla + SQL de
 * solo lectura. Capturas en `E2E_SHOTS_DIR`.
 *
 * Correr (desde apps/frontend, stack local arriba):
 *   E2E_EMAIL=… E2E_PASSWORD=… E2E_ORG_SLUG=roku \
 *     npx playwright test e2e/asignar-mesa-orden.spec.ts --workers=1
 */

test.describe.configure({ mode: 'serial', timeout: 300_000 });
test.use({
  ignoreHTTPSErrors: true,
  viewport: { width: 1440, height: 900 },
  navigationTimeout: 60_000,
  actionTimeout: 15_000,
});

const RUN = Date.now().toString(36).slice(-5).toUpperCase();
const ZONE = `E2E-AM ${RUN}`;
const T = (n: number) => `E2E-AM ${RUN} M${n}`;

let api: StoreApi;
const tables: Record<number, number> = {};
const orders: Record<string, { id: number; number: string }> = {};
let cancelledOrderId = 0;
let finishedOrderId = 0;
let refundedOrderId = 0;

const money = (v: number) => new RegExp(`\\$\\s?${v.toLocaleString('es-CO').replace(/\./g, '\\.')}`);

async function orderRow(id: number) {
  const [state, delivery, shipping, grand, paid, remaining, methodId] = sqlRow(
    `select state,delivery_type,shipping_cost,grand_total,total_paid,remaining_balance,coalesce(shipping_method_id::text,'') from orders where id=${id}`,
  );
  return {
    state,
    delivery,
    shipping: Number(shipping),
    grand: Number(grand),
    paid: Number(paid),
    remaining: Number(remaining),
    methodId,
  };
}

const tableStatus = (id: number) => sql(`select status from tables where id=${id}`);
const openSessionOf = (orderId: number) =>
  sqlRow(
    `select id,table_id,coalesce(paid_at::text,'') from table_sessions where order_id=${orderId} and closed_at is null order by id desc limit 1`,
  );

async function openAssign(page: Page, orderId: number, button: RegExp = /^(Asignar mesa|Cambiar mesa)$/) {
  await openOrder(page, orderId);
  const trigger = page.locator('app-card.od-o-ops').getByRole('button', { name: button });
  await expect(trigger).toBeVisible({ timeout: 20_000 });
  await trigger.click();
  const modal = assignModal(page);
  await expect(modal.getByText(/Revisando el envío/)).toBeHidden({ timeout: 15_000 });
  return modal;
}

async function pickTable(page: Page, name: string) {
  const modal = assignModal(page);
  await modal.getByRole('searchbox').or(modal.locator('input')).first().fill(name);
  // Nombres únicos por corrida: el buscador deja solo esa fila.
  await expect(modal.locator('button.transfer-row')).toHaveCount(1, { timeout: 10_000 });
  const row = modal.locator('button.transfer-row').filter({ hasText: name });
  await expect(row).toHaveCount(1);
  await row.click();
  return row;
}

function confirmButton(page: Page) {
  return assignModal(page)
    .locator('app-button')
    .filter({ hasText: /^\s*(Asignar mesa|Cambiar mesa)\s*$/ })
    .locator('button');
}

test.beforeAll(async ({ playwright }) => {
  test.skip(!HAS_DEMO_CREDENTIALS, 'Faltan E2E_EMAIL / E2E_PASSWORD');
  await assertLocalStack();
  const request = await playwright.request.newContext({ ignoreHTTPSErrors: true });
  api = await StoreApi.login(request);

  for (let n = 1; n <= 6; n++) tables[n] = await api.createTable(T(n), ZONE);

  orders.c1 = await api.createOnlineDeliveryOrder(`c1-${RUN}`);
  orders.c2 = await api.createOnlineDeliveryOrder(`c2-${RUN}`);
  await api.addPayment(orders.c2.id, 10_000);
  orders.c3 = await api.createOnlineDeliveryOrder(`c3-${RUN}`);
  orders.c6 = await api.createPosPickupOrder({ paid: true, name: `E2E-AM ${RUN} recoger pagada` });
  orders.c7 = await api.createPosPickupOrder({ paid: false, name: `E2E-AM ${RUN} doble clic` });

  const closed = (state: string) =>
    Number(sql(`select id from orders where store_id=${STORE_ID} and state='${state}' order by id desc limit 1`) || 0);
  cancelledOrderId = closed('cancelled');
  finishedOrderId = closed('finished');
  refundedOrderId = closed('refunded');

  console.log(
    `[E2E-AM ${RUN}] mesas=${JSON.stringify(tables)} órdenes=${JSON.stringify(orders)} ` +
      `cerradas=${JSON.stringify({ cancelledOrderId, finishedOrderId, refundedOrderId })}`,
  );
});

test.beforeEach(async ({ page }) => {
  await login(page);
});

test('1 · orden en línea a domicilio con envío y sin pagos → mesa libre: quita el envío y abre la cuenta', async ({ page }) => {
  const o = orders.c1;
  const before = await orderRow(o.id);
  expect(before).toMatchObject({ shipping: CATALOG.shippingCost, grand: CATALOG.onlineProductPrice + CATALOG.shippingCost, paid: 0 });
  expect(before.delivery).not.toBe('dine_in');

  await openOrder(page, o.id);
  await shot(page, '01a-detalle-sin-mesa', true);

  const modal = await openAssign(page, o.id, /^Asignar mesa$/);
  const note = modal.locator('.assign-note--warning');
  await expect(note).toContainText('Se quitará el envío de');
  await expect(note).toContainText(money(CATALOG.shippingCost));
  await expect(note).toContainText(money(CATALOG.onlineProductPrice));
  await pickTable(page, T(1));
  await expect(modal.locator('.preview')).toContainText(`quedará en ${T(1)}`);
  await shot(page, '01b-modal-confirmacion-envio');

  await confirmButton(page).click();
  await expect(page.getByText(/Mesa asignada a .*Se quitó el envío/)).toBeVisible({ timeout: 15_000 });
  await expect(assignModal(page).locator('.transfer-list')).toBeHidden();
  await expect(page.locator('app-card.od-o-ops')).toContainText(T(1), { timeout: 15_000 });
  await shot(page, '01c-detalle-con-mesa', true);

  const after = await orderRow(o.id);
  expect(after).toMatchObject({
    delivery: 'dine_in',
    shipping: 0,
    grand: CATALOG.onlineProductPrice,
    remaining: CATALOG.onlineProductPrice,
    paid: 0,
    methodId: '',
  });
  expect(tableStatus(tables[1])).toBe('occupied');
  const [sessionId, tableId] = openSessionOf(o.id);
  expect(Number(tableId)).toBe(tables[1]);

  // La cuenta de la mesa muestra la orden con el total nuevo.
  const session = await api.get<{ data: { order_id: number; order?: { grand_total: string } } }>(
    `/store/table-sessions/${sessionId}`,
  );
  expect(session.body.data.order_id).toBe(o.id);
  await gotoApp(page, `${BASE_URL}/admin/restaurant-ops/tables/session/${sessionId}`);
  await dismissOverlays(page);
  await expect(page.getByText(T(1)).first()).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('body')).toContainText(money(CATALOG.onlineProductPrice));
  await shot(page, '01d-cuenta-de-la-mesa', true);

  // Historial: un único cambio de origen table_assignment.
  expect(
    sql(`select count(*) from order_events where order_id=${o.id} and payload->>'origin'='table_assignment'`),
  ).toBe('1');
});

test('2 · orden con abono parcial → se bloquea con mensaje claro y los montos quedan intactos', async ({ page }) => {
  const o = orders.c2;
  const before = await orderRow(o.id);
  const paymentsBefore = sql(`select count(*)||':'||coalesce(sum(amount),0) from payments where order_id=${o.id}`);

  const modal = await openAssign(page, o.id, /^Asignar mesa$/);
  await expect(modal.locator('.assign-note--danger')).toContainText('abono parcial');
  await expect(confirmButton(page)).toBeDisabled();
  await shot(page, '02a-modal-bloqueo-abono');
  await modal.getByRole('button', { name: 'Cancelar' }).click();

  // La API también lo rechaza (no depende del botón deshabilitado).
  const res = await api.assignOrder(o.id, tables[6]);
  expect(res.status).toBeGreaterThanOrEqual(400);
  expect(res.body.message ?? '').toContain('abono parcial');

  expect(await orderRow(o.id)).toEqual(before);
  expect(sql(`select count(*)||':'||coalesce(sum(amount),0) from payments where order_id=${o.id}`)).toBe(paymentsBefore);
  expect(tableStatus(tables[6])).toBe('available');
  expect(openSessionOf(o.id)[0] ?? '').toBe('');
});

test('4 · cambiar de mesa: la anterior queda en limpieza y la nueva ocupada', async ({ page }) => {
  const o = orders.c1;
  const [sessionBefore] = openSessionOf(o.id);
  const modal = await openAssign(page, o.id, /^Cambiar mesa$/);
  await expect(modal.locator('.assign-note')).toContainText('no cambia');
  await expect(modal.locator('button.transfer-row').filter({ hasText: T(1) })).toHaveCount(0);
  await pickTable(page, T(2));
  await expect(modal.locator('.preview')).toContainText(`pasará de ${T(1)} a ${T(2)}`);
  await shot(page, '04a-modal-cambiar-mesa');
  await confirmButton(page).click();
  await expect(page.locator('app-card.od-o-ops')).toContainText(T(2), { timeout: 15_000 });
  await shot(page, '04b-detalle-mesa-nueva', true);

  expect(tableStatus(tables[1])).toBe('cleaning');
  expect(tableStatus(tables[2])).toBe('occupied');
  const [sessionAfter, tableAfter] = openSessionOf(o.id);
  expect(sessionAfter).toBe(sessionBefore);
  expect(Number(tableAfter)).toBe(tables[2]);
  expect((await orderRow(o.id)).grand).toBe(CATALOG.onlineProductPrice);
});

test('3 · mesa con cuenta abierta: no se lista, la API la rechaza y cobrar la mesa cobra la orden una vez', async ({ page }) => {
  const o3 = orders.c3;
  const before3 = await orderRow(o3.id);

  const modal = await openAssign(page, o3.id, /^Asignar mesa$/);
  await modal.locator('input').first().fill(T(2));
  await expect(modal.locator('button.transfer-row').filter({ hasText: T(2) })).toHaveCount(0);
  await expect(modal).toContainText('Ninguna mesa disponible coincide');
  await shot(page, '03a-modal-mesa-ocupada-no-listada');
  await modal.getByRole('button', { name: 'Cancelar' }).click();

  const res = await api.assignOrder(o3.id, tables[2]);
  expect(res.status).toBe(409);
  expect(res.body.message ?? '').toContain('ya tiene una cuenta abierta');
  expect(await orderRow(o3.id)).toEqual(before3);

  // Cobrar la cuenta de la mesa. Roku no tiene «cobrar desde la mesa»
  // (`restaurant.enable_table_checkout` apagado): la mesa muestra la cuenta y
  // se cobra desde su orden («Ver orden» → «Registrar Pago»).
  const o1 = orders.c1;
  const [sessionId] = openSessionOf(o1.id);
  const totalBefore = (await orderRow(o1.id)).grand;
  await gotoApp(page, `${BASE_URL}/admin/restaurant-ops/tables/session/${sessionId}`);
  await dismissOverlays(page);
  await expect(page.getByText(T(2)).first()).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('body')).toContainText(money(totalBefore));
  await shot(page, '03b-cuenta-mesa-antes-de-cobrar', true);

  await openOrder(page, o1.id);
  await page.getByRole('button', { name: /Registrar Pago/i }).click();
  const payModal = page.locator('app-order-payment-modal');
  const cashMethod = payModal.getByRole('button', { name: /^\s*Efectivo\s*$/ }).first();
  await expect(cashMethod).toBeVisible({ timeout: 15_000 });
  await expect(payModal).toContainText(money(totalBefore));
  await cashMethod.click();
  const seller = payModal.locator('input[placeholder*="ódigo" i], input[aria-label*="ódigo" i]').first();
  if (await seller.isVisible().catch(() => false)) await seller.fill(CATALOG.sellerCode);
  await shot(page, '03c-modal-cobro');
  const confirmPay = payModal.getByRole('button', { name: /Confirmar Pago/i });
  await expect(confirmPay).toBeEnabled({ timeout: 10_000 });
  await confirmPay.click();
  await expect
    .poll(() => sql(`select count(*) from payments where order_id=${o1.id} and state='succeeded'`), { timeout: 20_000 })
    .toBe('1');
  await shot(page, '03d-mesa-cobrada', true);

  const after1 = await orderRow(o1.id);
  expect(after1.grand).toBe(totalBefore);
  expect(after1.paid).toBe(totalBefore);
  expect(after1.remaining).toBe(0);
  const [, , paidAt] = sqlRow(
    `select id,coalesce(closed_at::text,''),coalesce(paid_at::text,'') from table_sessions where order_id=${o1.id} order by id desc limit 1`,
  );
  console.log(`[E2E-AM ${RUN}] sesión de la mesa tras cobrar: paid_at=${paidAt || '—'}`);
  expect(sql(`select coalesce(sum(amount),0)::numeric(12,0) from payments where order_id=${o1.id} and state='succeeded'`)).toBe(
    String(totalBefore),
  );
});

test('5 · orden cerrada, cancelada o reembolsada: la acción no aparece y la API la rechaza', async ({ page }) => {
  const closed = [
    ['cancelada', cancelledOrderId],
    ['finalizada', finishedOrderId],
    ['reembolsada', refundedOrderId],
  ] as const;
  for (const [label, id] of closed) {
    if (!id) continue;
    await openOrder(page, id);
    await page.waitForLoadState('networkidle').catch(() => undefined);
    await expect(page.getByRole('button', { name: /^(Asignar mesa|Cambiar mesa)$/ })).toHaveCount(0);
    await shot(page, `05-${label}-sin-accion`);
    const res = await api.assignOrder(id, tables[6]);
    expect(res.status, `${label} #${id}`).toBeGreaterThanOrEqual(400);
  }
  expect(tableStatus(tables[6])).toBe('available');
});

test('6 · orden POS para recoger (pagada) → mesa: montos intactos, mesa nace pagada y KDS muestra la mesa', async ({ page }) => {
  const o = orders.c6;
  const before = await orderRow(o.id);
  expect(before).toMatchObject({ delivery: 'pickup', paid: CATALOG.dishPrice, remaining: 0 });

  const modal = await openAssign(page, o.id, /^Asignar mesa$/);
  await expect(modal.locator('.assign-note')).toContainText('no cambia');
  await pickTable(page, T(3));
  await shot(page, '06a-modal-pos-recoger');
  await confirmButton(page).click();
  await expect(page.getByText(`Mesa asignada a ${T(3)}.`)).toBeVisible({ timeout: 15_000 });

  const after = await orderRow(o.id);
  expect(after).toEqual({ ...before, delivery: 'dine_in' });
  const [, tableId, paidAt] = openSessionOf(o.id);
  expect(Number(tableId)).toBe(tables[3]);
  expect(paidAt).not.toBe('');
  expect(sql(`select string_agg(distinct table_id::text, ',') from kitchen_tickets where order_id=${o.id}`)).toBe(
    String(tables[3]),
  );

  await gotoApp(page, `${BASE_URL}/admin/restaurant-ops/kds`);
  await dismissOverlays(page);
  // Primera vez: el KDS pide la estación (la por defecto es «Cocina»).
  const station = page.getByText('¿En qué estación vas a trabajar?');
  await expect(station.or(page.getByText(T(3)).first()).first()).toBeVisible({ timeout: 60_000 });
  if (await station.isVisible().catch(() => false)) {
    await page.getByText('Cocina', { exact: true }).first().click();
  }
  const ticketTable = page.getByText(T(3)).first();
  await expect(ticketTable).toBeVisible({ timeout: 60_000 });
  await ticketTable.scrollIntoViewIfNeeded();
  await shot(page, '06b-kds-con-mesa');
});

test('7 · doble clic en confirmar → un solo cambio', async ({ page }) => {
  const o = orders.c7;
  await openAssign(page, o.id, /^Asignar mesa$/);
  await pickTable(page, T(4));
  await confirmButton(page).dblclick();
  await expect(page.locator('app-card.od-o-ops')).toContainText(T(4), { timeout: 15_000 });
  await page.waitForTimeout(1_500);
  await shot(page, '07-doble-clic');

  expect(sql(`select count(*) from table_sessions where order_id=${o.id}`)).toBe('1');
  expect(
    sql(`select count(*) from order_events where order_id=${o.id} and payload->>'origin'='table_assignment'`),
  ).toBe('1');
  expect(tableStatus(tables[4])).toBe('occupied');
  expect(tableStatus(tables[5])).toBe('available');
});

test('8 · Órdenes, Mi restaurante y mapa de Mesas reflejan el cambio', async ({ page }) => {
  // Lista de Órdenes: la orden ya es consumo en el local.
  await gotoApp(page, `${BASE_URL}/admin/orders`);
  await dismissOverlays(page);
  const search = page.locator('main input[placeholder*="Buscar"]:visible, app-orders-list input[placeholder*="Buscar"]:visible').first();
  await expect(search).toBeVisible({ timeout: 60_000 });
  await search.fill(orders.c6.number);
  const row = page.locator('tr, li, [role="row"]').filter({ hasText: orders.c6.number }).first();
  await expect(row).toBeVisible({ timeout: 20_000 });
  await expect(row).toContainText(T(3));
  await page.waitForTimeout(1_000);
  await shot(page, '08a-lista-ordenes');

  // Mapa de Mesas: M3 (POS) y M4 (doble clic) ocupadas; M1 en limpieza.
  await gotoApp(page, `${BASE_URL}/admin/restaurant-ops/tables`);
  await dismissOverlays(page);
  await expect(page.getByText(T(3)).first()).toBeVisible({ timeout: 60_000 });
  await shot(page, '08b-mapa-mesas', true);

  // Mi restaurante (panel principal).
  await gotoApp(page, `${BASE_URL}/admin/dashboard`);
  await dismissOverlays(page);
  await expect(page.getByText(T(4)).first()).toBeVisible({ timeout: 60_000 });
  await shot(page, '08c-mi-restaurante', true);
});

test('9 · caja y cartera: sin pagos ni cuentas por cobrar duplicadas', async () => {
  const ids = [orders.c1.id, orders.c2.id, orders.c3.id, orders.c6.id, orders.c7.id].join(',');
  const dupPayments = sql(
    `select order_id,count(*) from payments where order_id in (${ids}) and state='succeeded' group by order_id having count(*)>1`,
  );
  expect(dupPayments).toBe('');
  const dupEntries = sql(
    `select source_type,source_id,count(*) from accounting_entries where store_id=${STORE_ID} and source_type like 'payment%' and source_id in (select id from payments where order_id in (${ids})) group by 1,2 having count(*)>1`,
  );
  expect(dupEntries).toBe('');
  const dupCash = sql(
    `select payment_id,count(*) from cash_register_movements where order_id in (${ids}) and payment_id is not null group by 1 having count(*)>1`,
  );
  expect(dupCash).toBe('');
  const openAr = sql(
    `select source_id from accounts_receivable where store_id=${STORE_ID} and source_type in ('credit_sale','order') and source_id in (${orders.c1.id},${orders.c6.id},${orders.c7.id}) and balance>0`,
  );
  expect(openAr).toBe('');
});

test('10 · celular (390 px): acción y modal ordenados', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openOrder(page, orders.c3.id);
  const trigger = page.locator('app-card.od-o-ops').getByRole('button', { name: /^Asignar mesa$/ });
  await trigger.scrollIntoViewIfNeeded();
  await shot(page, '10a-movil-detalle-accion');
  await trigger.click();
  const modal = assignModal(page);
  await expect(modal.locator('.assign-note--warning')).toContainText('Se quitará el envío');
  await pickTable(page, T(5));
  await shot(page, '10b-movil-modal');
  // Sin desborde horizontal en la página ni en el modal.
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
  await modal.getByRole('button', { name: 'Cancelar' }).click();
});
