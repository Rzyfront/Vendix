import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import type { ResolvedAssistantSettings } from '../payment-validation.types';

/** Valores de cobro a los que el aviso les podría servir (`amountRangeForNotice`). */
export type AmountRange = { gte: number; lte: number };

/** Lo devuelto también entró: su aviso sigue siendo de ese cobro. */
export const PAID_STATES = ['succeeded', 'captured', 'refunded', 'partially_refunded'];

/**
 * Un pago sin medio guardado pudo ser transferencia. No lo es si aplica un
 * anticipo (ese dinero ya se cuenta donde entró) o si la entrega lo cobró en efectivo.
 */
export function surelyNotTransfer(gatewayResponse: unknown): boolean {
  const data = gatewayResponse as {
    service_deposit?: { source?: string };
    lodging_folio?: { source?: string };
    payment_method?: string;
  } | null;
  return !!data?.service_deposit?.source || !!data?.lodging_folio?.source || data?.payment_method === 'cash';
}

/**
 * El medio de un abono de Cartera es texto libre: además de la pantalla lo
 * escriben Vex y los flujos («transferencia», «Nequi»). Solo se descarta el que
 * con seguridad no es una transferencia; vacío o desconocido cuenta.
 */
const NOT_TRANSFER_METHOD =
  /^(en |con )?(cash|efectivo|check|cheque|((credit|debit) )?card|tarjeta( (de )?(credito|debito))?|datafono|wompi)$/;
function maybeTransfer(method: string | null): boolean {
  const text = (method ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[\s_-]+/g, ' ')
    .trim();
  return !NOT_TRANSFER_METHOD.test(text);
}

/**
 * Transferencias que se cobran fuera de una orden: abonos de separados y de
 * Cuentas por cobrar, remisiones sin orden cobradas en ruta, hospedaje,
 * anticipos de servicios y recargas de billetera. Ninguna puede enlazar su aviso, así que una sola basta para dudar.
 * Sin método guardado también cuenta: pudo ser transferencia.
 */
export async function hasTransferOutsideOrders(
  db: StorePrismaService,
  storeId: number,
  accountIds: number[],
  amount: AmountRange,
  from: Date,
): Promise<boolean> {
  const base = { amount, created_at: { gte: from } };
  const select = { id: true };
  const sameAccount = { OR: [{ bank_account_id: null }, { bank_account_id: { in: accountIds } }] };

  const layaway = await db.layaway_payments.findFirst({
    where: {
      ...base,
      state: { in: PAID_STATES as any },
      layaway_plan: { store_id: storeId },
      OR: [
        { store_payment_method_id: null },
        { store_payment_methods: { system_payment_method: { type: 'bank_transfer' } } },
      ],
    },
    select,
  });
  if (layaway) return true;

  // Con `payment_id` el dinero ya está en `payments`.
  const receivables = await db.ar_payments.findMany({
    where: {
      ...base,
      payment_id: null,
      accounts_receivable: { store_id: storeId },
    },
    select: { payment_method: true },
  });
  if (receivables.some((row) => maybeTransfer(row.payment_method))) return true;

  // Con orden, el recaudo de la ruta ya está en `payments`.
  const routeStop = await db.dispatch_route_stops.findFirst({
    where: {
      settled_at: { gte: from },
      dispatch_note: { store_id: storeId, order_id: null },
      OR: [
        {
          collected_amount: amount,
          OR: [{ payment_method: null }, { payment_method: { notIn: ['cash', 'card', 'mixed'] } }],
        },
        { payment_breakdown: { path: ['transfer'], ...amount } },
      ],
    },
    select,
  });
  if (routeStop) return true;

  // La reserva pagada desde su página de pago ya está en `payment_requests`.
  const lodging = await db.lodging_reservation_payments.findFirst({
    where: {
      store_id: storeId,
      amount,
      status: 'completed',
      method: 'bank_transfer',
      paid_at: { gte: from },
      OR: [{ transaction_id: null }, { NOT: { transaction_id: { startsWith: 'payment_request:' } } }],
    },
    select,
  });
  if (lodging) return true;

  const received = { ...base, store_id: storeId, kind: 'received' as const, status: 'completed' as const, method: 'bank_transfer' };
  if (await db.lodging_deposits.findFirst({ where: received, select })) return true;
  if (await db.service_deposits.findFirst({ where: { ...received, payment_request_id: null, ...sameAccount }, select })) {
    return true;
  }

  // La recarga solo deja el método en su descripción, y una escrita a mano lo reemplaza.
  const topUp = await db.wallet_transactions.findFirst({
    where: {
      ...base,
      type: 'credit',
      state: 'completed',
      reference_type: 'topup',
      wallet: { store_id: storeId },
      OR: [
        { NOT: { description: { startsWith: 'Top-up via ' } } },
        { description: { startsWith: 'Top-up via bank_transfer' } },
        { description: { startsWith: 'Top-up via manual' } },
      ],
    },
    select,
  });
  return !!topUp;
}

/**
 * ¿La tienda ya cobró una transferencia por ese valor, cerca de la hora del aviso
 * o después, sin un aviso propio? La de mostrador nace cobrada: nunca pasa por
 * «Por validar», pero el dinero del aviso puede ser suyo (QUI-1467).
 */
export async function hasCollectedWithoutNotice(
  db: StorePrismaService,
  storeId: number,
  accountIds: number[],
  occurredAt: Date,
  amount: AmountRange,
  settings: Pick<ResolvedAssistantSettings, 'pos_window_minutes' | 'window_before_minutes'>,
): Promise<boolean> {
  const from = new Date(occurredAt.getTime() - Math.max(settings.pos_window_minutes, settings.window_before_minutes) * 60_000);
  if (await hasTransferOutsideOrders(db, storeId, accountIds, amount, from)) return true;
  const rows = await db.payments.findMany({
    where: {
      state: { in: PAID_STATES as any },
      orders: { store_id: storeId },
      AND: [
        { OR: [{ created_at: { gte: from } }, { paid_at: { gte: from } }] },
        { OR: [{ bank_account_id: null }, { bank_account_id: { in: accountIds } }] },
        {
          OR: [
            { store_payment_method_id: null },
            { store_payment_method: { system_payment_method: { type: 'bank_transfer' } } },
          ],
        },
        // El comensal pudo transferir el «Total con propina» que le muestra la mesa.
        { OR: [{ amount }, { amount: { lt: amount.gte }, gateway_response: { path: ['suggested_tip'], gt: 0 } }] },
      ],
    },
    select: { id: true, amount: true, store_payment_method_id: true, gateway_response: true },
  });
  const payments = rows.filter((row) => {
    const tip = Number((row.gateway_response as { suggested_tip?: number } | null)?.suggested_tip ?? 0);
    const value = Number(row.amount) < amount.gte ? Number(row.amount) + tip : Number(row.amount);
    if (value < amount.gte || value > amount.lte) return false;
    return row.store_payment_method_id != null || !surelyNotTransfer(row.gateway_response);
  });
  const requests = await db.payment_requests.findMany({
    where: {
      store_id: storeId,
      amount,
      status: 'paid',
      transfer_submitted_at: { not: null },
      OR: [{ transfer_submitted_at: { gte: from } }, { updated_at: { gte: from } }],
    },
    select: { id: true },
  });
  if (!payments.length && !requests.length) return false;
  const uses = await db.bank_payment_notice_uses.findMany({
    where: {
      store_id: storeId,
      OR: [
        { source_type: 'order_payment', source_id: { in: payments.map((row) => row.id) } },
        { source_type: 'payment_request', source_id: { in: requests.map((row) => row.id) } },
      ],
    },
    select: { id: true },
  });
  return uses.length < payments.length + requests.length;
}
