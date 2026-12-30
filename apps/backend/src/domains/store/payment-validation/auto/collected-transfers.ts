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
 * El medio de un abono de Cartera o de una recarga es texto libre: además de la pantalla lo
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
 * anticipos de servicios y recargas de billetera. Una sola sin su propio aviso
 * basta para dudar; `self` es el pago que se está verificando (QUI-1488).
 * Sin método guardado también cuenta: pudo ser transferencia.
 */
export async function hasTransferOutsideOrders(
  db: StorePrismaService,
  storeId: number,
  accountIds: number[],
  amount: AmountRange,
  from: Date,
  self?: { source_type: string; source_id: number },
): Promise<boolean> {
  const base = { amount, created_at: { gte: from } };
  const select = { id: true };
  const sameAccount = { OR: [{ bank_account_id: null }, { bank_account_id: { in: accountIds } }] };

  const topUps = await db.wallet_transactions.findMany({
    where: {
      ...base,
      type: 'credit',
      state: 'completed',
      reference_type: 'topup',
      wallet: { store_id: storeId },
    },
    select: { id: true, description: true, metadata: true },
  });
  const topUpMethod = (row: (typeof topUps)[number]) =>
    (row.metadata as { payment_method?: string } | null)?.payment_method;
  // Sin medio guardado (antes de QUI-1499) solo queda en la descripción, y una escrita a
  // mano la reemplaza. Esa recarga no se verifica en Pagos: nunca tiene aviso propio.
  const unverifiable = topUps.some(
    (row) =>
      !topUpMethod(row) && /^(?!Top-up via )|^Top-up via (bank_transfer|manual)/.test(row.description ?? ''),
  );
  if (unverifiable) return true;

  const layaways = await db.layaway_payments.findMany({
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

  // Con `payment_id` el dinero ya está en `payments`.
  const receivables = await db.ar_payments.findMany({
    where: {
      ...base,
      payment_id: null,
      accounts_receivable: { store_id: storeId },
    },
    select: { id: true, payment_method: true },
  });

  // Con orden, el recaudo de la ruta ya está en `payments`.
  const routeStops = await db.dispatch_route_stops.findMany({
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

  // La reserva pagada desde su página de pago ya está en `payment_requests`.
  const lodgings = await db.lodging_reservation_payments.findMany({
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

  const received = { ...base, store_id: storeId, kind: 'received' as const, status: 'completed' as const, method: 'bank_transfer' };
  const lodgingDeposits = await db.lodging_deposits.findMany({ where: received, select });
  const serviceDeposits = await db.service_deposits.findMany({
    where: { ...received, payment_request_id: null, ...sameAccount },
    select,
  });

  const found = [
    ...layaways.map(({ id }) => ({ source_type: 'layaway_payment', source_id: id })),
    ...receivables
      .filter((row) => maybeTransfer(row.payment_method))
      .map(({ id }) => ({ source_type: 'ar_payment', source_id: id })),
    ...routeStops.map(({ id }) => ({ source_type: 'route_stop', source_id: id })),
    ...lodgings.map(({ id }) => ({ source_type: 'lodging_payment', source_id: id })),
    ...lodgingDeposits.map(({ id }) => ({ source_type: 'lodging_deposit', source_id: id })),
    ...serviceDeposits.map(({ id }) => ({ source_type: 'service_deposit', source_id: id })),
    ...topUps
      .filter((row) => topUpMethod(row) && maybeTransfer(topUpMethod(row)!))
      .map(({ id }) => ({ source_type: 'wallet_topup', source_id: id })),
  ].filter((row) => row.source_type !== self?.source_type || row.source_id !== self?.source_id);
  if (!found.length) return false;
  const uses = await db.bank_payment_notice_uses.findMany({
    where: { store_id: storeId, OR: found },
    select,
  });
  return uses.length < found.length;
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
