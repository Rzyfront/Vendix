import { execFileSync } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { BASE_URL, DEMO_ACCOUNT } from './demo-account';

/**
 * Hotfix «asignar mesa desde el detalle de la orden» — helpers e2e.
 *
 * Solo stack LOCAL (Docker + nginx de la máquina): `assertLocalStack()` corta
 * si el vhost no resuelve a 127.0.0.1. Los datos (mesas y órdenes) se crean
 * por la API real de la tienda (`E2E_STORE_ID`, Roku por defecto) y se
 * verifican con SQL de solo lectura contra `vendix_postgres`.
 */

export const STORE_ID = Number(process.env.E2E_STORE_ID ?? 10);
export const API_URL = process.env.E2E_API_URL ?? 'https://api.vendix.com/api';
export const SHOTS_DIR = process.env.E2E_SHOTS_DIR ?? '/tmp/asignar-mesa-e2e';
export const AUTH_STATE = process.env.E2E_AUTH_STATE ?? '/tmp/asignar-mesa-e2e-auth.json';

/** Catálogo local de Roku usado por los casos (sobrescribible por env). */
export const CATALOG = {
  /** Plato preparado (va a cocina/KDS). */
  dishId: Number(process.env.E2E_DISH_ID ?? 333),
  dishName: process.env.E2E_DISH_NAME ?? 'Hamburguesa Artesanal',
  dishPrice: Number(process.env.E2E_DISH_PRICE ?? 15000),
  /** Producto físico del checkout de tienda en línea. */
  onlineProductId: Number(process.env.E2E_ONLINE_PRODUCT_ID ?? 2916),
  onlineProductPrice: Number(process.env.E2E_ONLINE_PRODUCT_PRICE ?? 20000),
  shippingMethodId: Number(process.env.E2E_SHIPPING_METHOD_ID ?? 16),
  shippingRateId: Number(process.env.E2E_SHIPPING_RATE_ID ?? 30),
  shippingCost: Number(process.env.E2E_SHIPPING_COST ?? 7000),
  cashMethodId: Number(process.env.E2E_CASH_METHOD_ID ?? 5),
  sellerCode: process.env.E2E_SELLER_CODE ?? '10',
} as const;

export async function assertLocalStack(): Promise<void> {
  for (const url of [BASE_URL, API_URL]) {
    const host = new URL(url).hostname;
    const { address } = await lookup(host);
    if (address !== '127.0.0.1' && address !== '::1') {
      throw new Error(`E2E asignar-mesa solo corre en local: ${host} resuelve a ${address}`);
    }
  }
}

/** SQL de solo lectura contra la base local (verificaciones). */
export function sql(query: string): string {
  return execFileSync(
    'docker',
    [
      'exec', '-i', 'vendix_postgres', 'psql',
      '-U', process.env.E2E_PG_USER ?? 'username',
      '-d', process.env.E2E_PG_DB ?? 'vendix_db',
      '-tA', '-F', '|', '-c', query,
    ],
    { encoding: 'utf8', timeout: 30_000 },
  ).trim();
}

export function sqlRow(query: string): string[] {
  return sql(query).split('\n')[0]?.split('|') ?? [];
}

export async function shot(page: Page, name: string, fullPage = false): Promise<void> {
  fs.mkdirSync(SHOTS_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS_DIR, `${name}.png`), fullPage });
}

// ─────────────────────────────────────────────────────────────── API

export class StoreApi {
  constructor(
    private readonly request: APIRequestContext,
    private readonly token: string,
  ) {}

  static async login(request: APIRequestContext): Promise<StoreApi> {
    const res = await request.post(`${API_URL}/auth/login`, {
      data: {
        email: DEMO_ACCOUNT.email,
        password: DEMO_ACCOUNT.password,
        organization_slug: DEMO_ACCOUNT.organization_slug,
      },
    });
    expect(res.status(), await res.text()).toBe(200);
    const body = (await res.json()) as { data: { access_token: string } };
    return new StoreApi(request, body.data.access_token);
  }

  private headers(): Record<string, string> {
    return { authorization: `Bearer ${this.token}` };
  }

  async get<T = unknown>(url: string): Promise<{ status: number; body: T }> {
    const res = await this.request.get(`${API_URL}${url}`, { headers: this.headers() });
    return { status: res.status(), body: (await res.json()) as T };
  }

  async post<T = unknown>(url: string, data: unknown): Promise<{ status: number; body: T }> {
    const res = await this.request.post(`${API_URL}${url}`, { headers: this.headers(), data });
    return { status: res.status(), body: (await res.json()) as T };
  }

  async createTable(name: string, zone: string): Promise<number> {
    const { status, body } = await this.post<{ data: { id: number } }>('/store/tables', {
      name,
      zone,
      capacity: 4,
    });
    expect(status, JSON.stringify(body)).toBeLessThan(300);
    return body.data.id;
  }

  /** Pedido de tienda en línea (WhatsApp) a domicilio con envío y sin pago. */
  async createOnlineDeliveryOrder(tag: string): Promise<{ id: number; number: string }> {
    const res = await this.request.post(`${API_URL}/ecommerce/checkout/whatsapp`, {
      headers: { 'x-store-id': String(STORE_ID) },
      data: {
        items: [{ product_id: CATALOG.onlineProductId, quantity: 1 }],
        shipping_method_id: CATALOG.shippingMethodId,
        shipping_rate_id: CATALOG.shippingRateId,
        shipping_address: {
          address_line1: 'Calle 10 # 5-20',
          city: 'Riohacha',
          state_province: 'La Guajira',
          country_code: 'CO',
          phone_number: '3001234567',
          latitude: 11.5442,
          longitude: -72.907,
        },
        guest_customer: {
          first_name: 'E2E',
          last_name: `AsignarMesa ${tag}`,
          email: `e2e.asignar.mesa+${tag}@qatest.local`,
          phone: '3001234567',
          document_type: 'CC',
          document_number: '99000001',
        },
        notes: `E2E asignar mesa ${tag}`,
      },
    });
    const body = (await res.json()) as { data: { order_id: number; order_number: string } };
    expect(res.status(), JSON.stringify(body)).toBeLessThan(300);
    return { id: body.data.order_id, number: body.data.order_number };
  }

  /** Abono en efectivo sobre una orden existente. */
  async addPayment(orderId: number, amount: number): Promise<void> {
    const { status, body } = await this.post('/store/payments', {
      orderId,
      amount,
      currency: 'COP',
      storePaymentMethodId: CATALOG.cashMethodId,
      storeId: STORE_ID,
    });
    expect(status, JSON.stringify(body)).toBeLessThan(300);
  }

  /** Orden POS para recoger con un plato de cocina; pagada o en borrador. */
  async createPosPickupOrder(opts: { paid: boolean; name: string }): Promise<{ id: number; number: string }> {
    const total = CATALOG.dishPrice;
    const { status, body } = await this.post<{ data: { order: { id: number; order_number: string } } }>(
      '/store/payments/pos',
      {
        store_id: STORE_ID,
        seller_code: CATALOG.sellerCode,
        items: [
          {
            product_id: CATALOG.dishId,
            product_name: CATALOG.dishName,
            quantity: 1,
            unit_price: total,
            total_price: total,
          },
        ],
        subtotal: total,
        tax_amount: 0,
        discount_amount: 0,
        total_amount: total,
        currency: 'COP',
        delivery_type: 'pickup',
        customer_name: opts.name,
        ...(opts.paid
          ? { requires_payment: true, store_payment_method_id: CATALOG.cashMethodId, amount_received: total }
          : { requires_payment: false, is_draft: true }),
      },
    );
    expect(status, JSON.stringify(body)).toBeLessThan(300);
    return { id: body.data.order.id, number: body.data.order.order_number };
  }

  async assignOrder(orderId: number, tableId: number): Promise<{ status: number; body: { message?: string } }> {
    return this.post('/store/table-sessions/assign-order', {
      order_id: orderId,
      target_table_id: tableId,
    });
  }
}

// ─────────────────────────────────────────────────────────────── UI

/**
 * Navega y espera a que la app arranque (menú lateral o login). El servidor
 * de desarrollo local a veces deja colgados los chunks JS del arranque
 * (≈1 de cada 6 cargas); entonces recarga, hasta 4 intentos.
 */
export async function gotoApp(page: Page, url: string): Promise<void> {
  const booted = page
    .locator('app-sidebar nav.menu-wrapper')
    .first()
    .or(page.locator('input[type="email"]'))
    .first();
  for (let attempt = 1; attempt <= 4; attempt++) {
    const navigated = await page
      .goto(url, { waitUntil: 'commit', timeout: 20_000 })
      .then(() => true)
      .catch(() => false);
    const ok =
      navigated &&
      (await booted
        .waitFor({ state: 'visible', timeout: 25_000 })
        .then(() => true)
        .catch(() => false));
    if (ok) return;
    // Los chunks colgados retienen las conexiones HTTP/1.1 al host y la
    // siguiente navegación queda en cola: about:blank las cancela.
    await page.goto('about:blank').catch(() => undefined);
  }
  throw new Error(`La app no arrancó tras 4 intentos: ${url}`);
}

/**
 * Deja la página autenticada en el admin de la tienda. Reutiliza la sesión
 * guardada (el backend frena inicios de sesión seguidos); si expiró, entra por
 * la UI —el guard hidrata NgRx solo por ese flujo— y la vuelve a guardar.
 */
export async function login(page: Page): Promise<void> {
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
  }
  // Panel (sesión válida) o formulario de login (sesión vencida o ausente).
  await gotoApp(page, `${BASE_URL}/admin/dashboard`);
  const panel = page.locator('app-sidebar nav.menu-wrapper').first();
  const email = page.locator('input[type="email"]');
  if (!(await email.isVisible().catch(() => false))) return;
  await email.fill(DEMO_ACCOUNT.email);
  await page.locator('input[type="password"]').fill(DEMO_ACCOUNT.password);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL((url) => !url.pathname.startsWith('/auth/login'), { timeout: 30_000 });
  await expect(panel).toBeVisible({ timeout: 60_000 });
  await page.context().storageState({ path: AUTH_STATE });
}

/** Cierra overlays ajenos al flujo (p. ej. «Tu semana en Vendix»). */
export async function dismissOverlays(page: Page): Promise<void> {
  const stories = page.getByRole('button', { name: 'Cerrar Tu semana en Vendix' });
  if (await stories.isVisible({ timeout: 1_500 }).catch(() => false)) {
    await stories.click();
  }
}

export async function openOrder(page: Page, orderId: number): Promise<void> {
  await gotoApp(page, `${BASE_URL}/admin/orders/${orderId}`);
  await dismissOverlays(page);
  await expect(page.locator('.od-o-ops, app-card').first()).toBeVisible({ timeout: 30_000 });
}

/** Modal de asignar/cambiar mesa (modo `assign`). */
export function assignModal(page: Page) {
  return page.locator('app-transfer-table-modal');
}
