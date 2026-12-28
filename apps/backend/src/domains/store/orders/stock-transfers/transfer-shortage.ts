import { BadRequestException, ConflictException } from '@nestjs/common';

import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import type { StockLevelManager } from '../../inventory/shared/services/stock-level-manager.service';
import {
  transferArrivalCosts,
  transferExitCosts,
  transferExitReason,
  transferReturnReason,
  transferUnitCost,
} from './transfer-cost';
import { assertStockAvailableAtOrigin } from './transfer-item-rules';
import {
  cleanText,
  createTransferNoteInTx,
  dispatchedQuantity,
  isNeverDispatched,
  pendingQuantity,
  resolveTransferNoteStoreId,
} from './transfer-transport';

/**
 * QUI-1452 — qué pasa con lo que falta de un traslado recibido incompleto.
 *
 * Una sola implementación para tienda y organización. Todo corre dentro de la
 * transacción de quien llama, con la fila del traslado ya bloqueada: inventario,
 * conteos e historia se guardan juntos o no se guarda nada. Lo contable sale
 * después de confirmar, a partir de los `bookings` que se devuelven.
 *
 * Invariante por línea:
 *   enviado = recibido + devuelto + perdido + pendiente.
 */

export const SHORTAGE_ACTIONS = [
  'resend',
  'in_transit',
  'returned',
  'lost',
] as const;
export type ShortageAction = (typeof SHORTAGE_ACTIONS)[number];

export const LOSS_BEARERS = ['sender', 'receiver'] as const;
export type LossBearer = (typeof LOSS_BEARERS)[number];

export const RESEND_ORIGINS = ['at_origin', 'lost'] as const;
export type ResendOrigin = (typeof RESEND_ORIGINS)[number];

export interface ShortageDecision {
  /** Línea del traslado. */
  id: number;
  action: ShortageAction;
  quantity: number;
  loss_bearer?: LossBearer;
  reason?: string;
  serial_numbers?: string[];
  /** Pendiente que veía la persona: si cambió, alguien más ya registró algo. */
  expected_pending?: number;
  /** Reenviado que veía: un envío de ajuste no siempre cambia el pendiente. */
  expected_resent?: number;
}

export interface ResendItem {
  id: number;
  quantity: number;
  /** Dónde estaban las que faltaron: nunca salieron, o salieron y se perdieron. */
  missing_were: ResendOrigin;
  reason?: string;
  serial_numbers?: string[];
  /** Lo que le pedían cuando abrió la pantalla. */
  expected_requested?: number;
}

export interface RecoverItem {
  /** Registro de la pérdida (`stock_transfer_events.id`). */
  event_id: number;
  quantity: number;
  serial_numbers?: string[];
  /** Lo que quedaba por llegar de esa pérdida cuando abrió la pantalla. */
  expected_outstanding?: number;
}

/** Pérdida, o pérdida que apareció, que falta llevar a la contabilidad. */
export interface ShortageBooking {
  event_id: number;
  kind: 'lost' | 'recovered';
  loss_bearer: LossBearer;
  amount: number;
}

export interface ShortageContext {
  tx: any;
  stock: Pick<StockLevelManager, 'updateStock'>;
  transfer: any;
  from_store_id: number | null;
  to_store_id: number | null;
  user_id: number;
}

export const isShortageOpen = (status: string): boolean =>
  status === 'in_transit' || status === 'partially_received';

const num = (value: unknown): number => Number(value ?? 0);
const money = (value: number): number => Math.round(value * 100) / 100;

const assertUnits = (quantity: number): void => {
  if (!Number.isInteger(quantity) || quantity <= 0) {
    throw new BadRequestException(
      'Las cantidades deben ser números enteros mayores que cero',
    );
  }
};

/** Dos personas a la vez: la segunda decide sobre un saldo que ya cambió. */
function assertSeen(current: number, expected?: number | null): void {
  if (expected == null || expected === current) return;
  throw new ConflictException(
    'Otra persona acaba de registrar algo en este traslado: actualiza y revisa lo que falta antes de continuar',
  );
}

export function assertExpectedLine(
  line: Parameters<typeof pendingQuantity>[0] & {
    quantity_resent?: number | null;
  },
  seen: { expected_pending?: number | null; expected_resent?: number | null },
): void {
  assertSeen(pendingQuantity(line), seen.expected_pending);
  assertSeen(num(line.quantity_resent), seen.expected_resent);
}

/**
 * Estado del traslado según sus líneas. Lo perdido que el origen ya repuso no lo
 * deja incompleto; si todo volvió al origen, equivale a una cancelación.
 */
export function transferStatusFromLines(lines: any[]) {
  const received = lines.some((line) => num(line.quantity_received) > 0);
  if (lines.some((line) => pendingQuantity(line) > 0)) {
    return received ? 'partially_received' : 'in_transit';
  }
  if (
    lines.some((line) => num(line.quantity_lost) > num(line.quantity_replaced))
  ) {
    return 'closed_with_loss';
  }
  return received ? 'received' : 'cancelled';
}

/** Columnas de la cabecera que acompañan al estado calculado. */
export async function transferClosingData(
  tx: any,
  transfer_id: number,
  status: ReturnType<typeof transferStatusFromLines>,
  user_id: number,
): Promise<Record<string, unknown>> {
  const now = new Date();
  if (status === 'received') return { status, completed_date: now };
  if (status !== 'cancelled' && status !== 'closed_with_loss') {
    return { status, completed_date: null };
  }
  const loss = await tx.stock_transfer_events.findFirst({
    where: { stock_transfer_id: transfer_id, event_type: 'lost' },
    orderBy: { id: 'desc' },
    select: { reason: true },
  });
  if (status === 'cancelled') {
    return {
      status,
      cancelled_at: now,
      cancelled_by_user_id: user_id,
      cancellation_reason: loss
        ? 'Nada llegó: una parte se perdió y el resto volvió al inventario de la bodega de origen'
        : 'Nada salió: todo volvió al inventario de la bodega de origen',
    };
  }
  return {
    status,
    completed_date: null,
    loss_closed_at: now,
    loss_closed_by_user_id: user_id,
    loss_reason: loss?.reason ?? null,
  };
}

export function recordTransferEvent(
  tx: any,
  data: {
    stock_transfer_id: number;
    stock_transfer_item_id: number;
    event_type:
      | 'received'
      | 'resend_requested'
      | 'resent'
      | 'returned'
      | 'lost'
      | 'recovered';
    quantity: number;
    created_by_user_id?: number | null;
    unit_cost?: number;
    loss_bearer?: LossBearer;
    reason?: string | null;
    serial_numbers?: string[];
    recovers_event_id?: number;
    dispatch_note_id?: number | null;
  },
): Promise<{ id: number }> {
  return tx.stock_transfer_events.create({ data, select: { id: true } });
}

/** Aplica cambios de conteo a la fila y a la copia en memoria. */
async function patchLine(tx: any, line: any, data: Record<string, number>) {
  await tx.stock_transfer_items.update({ where: { id: line.id }, data });
  Object.assign(line, data);
}

/** Al cancelar, lo que iba en camino vuelve al origen: queda en la historia. */
export async function recordCancelledReturn(
  tx: any,
  line: any,
  quantity: number,
  user_id: number | undefined,
): Promise<void> {
  await patchLine(tx, line, {
    quantity_returned: num(line.quantity_returned) + quantity,
    quantity_resend_requested: 0,
  });
  await recordTransferEvent(tx, {
    stock_transfer_id: line.stock_transfer_id,
    stock_transfer_item_id: line.id,
    event_type: 'returned',
    quantity,
    reason: 'Se canceló el traslado',
    created_by_user_id: user_id,
  });
}

/**
 * El método de costeo se resuelve por la tienda del contexto: la salida del
 * origen se valora con el de la tienda de origen aunque decida la que recibe.
 */
function inStore<T>(store_id: number | null, work: () => Promise<T>) {
  const context = RequestContextService.getContext();
  return context && store_id != null && context.store_id !== store_id
    ? RequestContextService.runIsolated({ ...context, store_id }, work)
    : work();
}

function lineById(transfer: any, id: number): any {
  const line = transfer.stock_transfer_items.find((item: any) => item.id === id);
  if (!line) {
    throw new BadRequestException(
      `La línea #${id} no pertenece a este traslado`,
    );
  }
  return line;
}

// ---------------------------------------------------------------------------
// Seriales
// ---------------------------------------------------------------------------

const serialWhere = (transfer: any, line: any) => ({
  product_id: line.product_id,
  product_variant_id: line.product_variant_id ?? null,
  // Un traslado no mueve los seriales: los que viajaron siguen registrados en
  // el origen, salvo que alguien ya los haya pasado al destino.
  location_id: {
    in: [transfer.from_location_id, transfer.to_location_id].filter(
      (id) => id != null,
    ),
  },
  status: { in: ['in_stock', 'in_transit'] },
});

async function isSerialized(tx: any, line: any): Promise<boolean> {
  const product = await tx.products.findFirst({
    where: { id: line.product_id },
    select: { requires_serial_numbers: true },
  });
  return product?.requires_serial_numbers === true;
}

/** Producto con serial: exige decir exactamente cuáles unidades faltan. */
async function missingSerials(
  tx: any,
  transfer: any,
  line: any,
  quantity: number,
  chosen: string[] = [],
): Promise<string[]> {
  if (!(await isSerialized(tx, line))) return [];
  const serials = [...new Set(chosen.map((s) => s.trim()).filter(Boolean))];
  const where = serialWhere(transfer, line);
  if (serials.length === 0) {
    // Sin seriales registrados no hay de dónde elegir: no se bloquea.
    const available = await tx.inventory_serial_numbers.count({ where });
    if (available < quantity) return [];
  }
  if (serials.length !== quantity) {
    throw new BadRequestException(
      `Elige exactamente ${quantity} serial(es): son los que faltan`,
    );
  }
  const found = await tx.inventory_serial_numbers.count({
    where: { ...where, serial_number: { in: serials } },
  });
  if (found !== serials.length) {
    throw new BadRequestException(
      'Uno de los seriales no corresponde a este producto o ya no está disponible',
    );
  }
  return serials;
}

/** Un serial perdido deja de poder venderse. */
async function retireSerials(tx: any, serials: string[]) {
  if (serials.length === 0) return;
  await tx.inventory_serial_numbers.updateMany({
    where: { serial_number: { in: serials } },
    data: { status: 'damaged', updated_at: new Date() },
  });
}

/** Seriales entre los que se elige, por línea, para la pantalla. */
export async function withSerialOptions(client: any, transfer: any) {
  if (!transfer || !isShortageOpen(transfer.status)) return transfer;
  const items = await Promise.all(
    transfer.stock_transfer_items.map(async (line: any) => {
      if (
        line.products?.requires_serial_numbers !== true ||
        pendingQuantity(line) <= 0
      ) {
        return line;
      }
      const rows = await client.inventory_serial_numbers.findMany({
        where: serialWhere(transfer, line),
        select: { serial_number: true },
        orderBy: { serial_number: 'asc' },
        take: 500,
      });
      return {
        ...line,
        serial_options: rows.map((row: any) => row.serial_number),
      };
    }),
  );
  return { ...transfer, stock_transfer_items: items };
}

// ---------------------------------------------------------------------------
// Decidir qué pasa con lo que falta
// ---------------------------------------------------------------------------

/**
 * Traslado del flujo anterior: se recibió una parte sin haber despachado, así
 * que lo pendiente todavía cuenta en el origen. Se registra su salida para que,
 * desde aquí, siga las mismas reglas que uno despachado. Lo que se declara «nunca
 * salió» (`staying`) no se saca: evita pedir existencias que no van a moverse.
 */
async function dispatchLegacyRemainder(
  ctx: ShortageContext,
  staying: Map<number, number>,
) {
  const { tx, stock, transfer } = ctx;
  if (!isNeverDispatched(transfer)) return false;
  const lines: any[] = transfer.stock_transfer_items;
  if (!lines.some((line) => num(line.quantity_received) > 0)) {
    throw new BadRequestException(
      'Este traslado todavía no se ha despachado. Si no va a salir, cancélalo',
    );
  }
  const leaving = lines
    .map((line) => ({
      line,
      quantity: pendingQuantity(line) - (staying.get(line.id) ?? 0),
    }))
    .filter((entry) => entry.quantity > 0);
  await assertStockAvailableAtOrigin(
    tx,
    leaving.map(({ line, quantity }) => ({
      product_id: line.product_id,
      product_variant_id: line.product_variant_id,
      quantity,
    })),
    transfer.from_location_id,
  );
  for (const { line, quantity } of leaving) {
    await inStore(ctx.from_store_id, () =>
      stock.updateStock(
        {
          product_id: line.product_id,
          variant_id: line.product_variant_id ?? undefined,
          location_id: transfer.from_location_id,
          quantity_change: -quantity,
          movement_type: 'transfer',
          reason: transferExitReason.organizationDispatch(
            transfer.transfer_number,
          ),
          user_id: ctx.user_id,
          create_movement: true,
          validate_availability: true,
          from_location_id: transfer.from_location_id,
          to_location_id: transfer.to_location_id ?? undefined,
        },
        tx,
      ),
    );
  }
  for (const line of lines) {
    await patchLine(tx, line, { quantity_dispatched: line.quantity });
  }
  return true;
}

export async function applyShortageDecisions(
  ctx: ShortageContext,
  decisions: ShortageDecision[],
): Promise<{ bookings: ShortageBooking[]; resend_requested: number }> {
  const { tx, stock, transfer } = ctx;
  const bookings: ShortageBooking[] = [];
  let resend_requested = 0;

  // Todo se valida antes de mover nada.
  const decided = new Map<number, number>();
  const staying = new Map<number, number>();
  for (const decision of decisions) {
    assertUnits(decision.quantity);
    const line = lineById(transfer, decision.id);
    assertExpectedLine(line, decision);
    const total = (decided.get(line.id) ?? 0) + decision.quantity;
    if (total > pendingQuantity(line)) {
      throw new BadRequestException(
        `Solo faltan ${pendingQuantity(line)} unidad(es) de la línea #${line.id}`,
      );
    }
    decided.set(line.id, total);
    if (decision.action === 'returned') {
      staying.set(line.id, (staying.get(line.id) ?? 0) + decision.quantity);
    }
    if (decision.action === 'lost') {
      if (num(cleanText(decision.reason)?.length) < 3) {
        throw new VendixHttpException(
          ErrorCodes.INV_TRANSFER_LOSS_REASON_REQUIRED,
          'Escribe el motivo de la pérdida',
        );
      }
      if (!decision.loss_bearer && ctx.from_store_id !== ctx.to_store_id) {
        throw new BadRequestException(
          'Elige quién asume la pérdida: la tienda que envía o la que recibe',
        );
      }
    }
  }

  const moves = decisions.some((d) => d.action !== 'in_transit');
  const legacy = moves && (await dispatchLegacyRemainder(ctx, staying));
  const lines = decisions.map((d) => lineById(transfer, d.id));
  const exitCosts = await transferExitCosts(tx, transfer, lines);

  // «Viene en camino» baja lo pedido de nuevo: va primero para no borrar un
  // pedido hecho en esta misma petición.
  const ordered = [
    ...decisions.filter((d) => d.action === 'in_transit'),
    ...decisions.filter((d) => d.action !== 'in_transit'),
  ];
  for (const decision of ordered) {
    const line = lineById(transfer, decision.id);
    const { quantity } = decision;
    const requested = num(line.quantity_resend_requested);

    if (decision.action === 'in_transit') {
      await patchLine(tx, line, {
        quantity_resend_requested: Math.max(0, requested - quantity),
      });
      continue;
    }

    const serial_numbers = await missingSerials(
      tx,
      transfer,
      line,
      quantity,
      decision.serial_numbers,
    );
    const unit_cost = await transferUnitCost(tx, transfer, line, exitCosts);
    const event = {
      stock_transfer_id: transfer.id,
      stock_transfer_item_id: line.id,
      quantity,
      unit_cost,
      reason: cleanText(decision.reason),
      serial_numbers,
      created_by_user_id: ctx.user_id,
    };

    if (decision.action === 'resend') {
      // Pedir otra vez lo mismo no duplica el pedido.
      if (requested >= quantity) continue;
      await patchLine(tx, line, { quantity_resend_requested: quantity });
      await recordTransferEvent(tx, {
        ...event,
        event_type: 'resend_requested',
        quantity: quantity - requested,
      });
      resend_requested += quantity - requested;
      continue;
    }

    if (decision.action === 'returned') {
      if (!legacy) {
        // Vuelven al costo con el que salieron, aunque el origen haya comprado
        // a otro precio: las existencias suben lo mismo que dicen los libros.
        const arrival = await transferArrivalCosts(
          tx,
          line,
          transfer.from_location_id,
          quantity,
          unit_cost,
        );
        await inStore(ctx.from_store_id, () =>
          stock.updateStock(
            {
              product_id: line.product_id,
              variant_id: line.product_variant_id ?? undefined,
              location_id: transfer.from_location_id,
              quantity_change: quantity,
              movement_type: 'transfer',
              reason: transferReturnReason(transfer.transfer_number),
              user_id: ctx.user_id,
              create_movement: true,
              from_location_id: transfer.from_location_id,
              to_location_id: transfer.to_location_id ?? undefined,
              ...arrival,
            },
            tx,
          ),
        );
      }
      await patchLine(tx, line, {
        quantity_returned: num(line.quantity_returned) + quantity,
      });
      await recordTransferEvent(tx, { ...event, event_type: 'returned' });
    } else {
      const loss_bearer: LossBearer =
        ctx.from_store_id === ctx.to_store_id
          ? 'sender'
          : (decision.loss_bearer as LossBearer);
      await patchLine(tx, line, {
        quantity_lost: num(line.quantity_lost) + quantity,
      });
      await retireSerials(tx, serial_numbers);
      const { id } = await recordTransferEvent(tx, {
        ...event,
        event_type: 'lost',
        loss_bearer,
      });
      bookings.push({
        event_id: id,
        kind: 'lost',
        loss_bearer,
        amount: money(quantity * unit_cost),
      });
    }
    await clampResendRequest(tx, line);
  }
  return { bookings, resend_requested };
}

/** Lo pedido de nuevo nunca supera lo que sigue pendiente. */
export async function clampResendRequest(tx: any, line: any): Promise<void> {
  const pending = pendingQuantity(line);
  if (num(line.quantity_resend_requested) > pending) {
    await patchLine(tx, line, { quantity_resend_requested: pending });
  }
}

// ---------------------------------------------------------------------------
// Envío de ajuste
// ---------------------------------------------------------------------------

/**
 * El origen envía otra vez lo que le pidieron, dentro del mismo traslado.
 *
 * - `at_origin`: nunca salió. El inventario ya se había descontado al despachar,
 *   así que ahora solo sale de verdad: no se descuenta otra vez.
 * - `lost`: salió y se perdió. Lo repuesto sí se descuenta y lo perdido queda
 *   como gasto del origen, que es quien lo está diciendo.
 */
export async function applyResend(
  ctx: ShortageContext,
  items: ResendItem[],
): Promise<{ bookings: ShortageBooking[]; resent: number }> {
  const { tx, stock, transfer } = ctx;
  const bookings: ShortageBooking[] = [];
  const seen = new Set<number>();
  for (const item of items) {
    assertUnits(item.quantity);
    const line = lineById(transfer, item.id);
    if (seen.has(line.id)) {
      throw new BadRequestException(`La línea #${line.id} está repetida`);
    }
    seen.add(line.id);
    if (item.quantity > num(line.quantity_resend_requested)) {
      throw new ConflictException(
        `Ya no te piden ${item.quantity} unidad(es) de la línea #${line.id}: actualiza el traslado`,
      );
    }
    assertSeen(num(line.quantity_resend_requested), item.expected_requested);
  }

  const replaced = items.filter((item) => item.missing_were === 'lost');
  try {
    await assertStockAvailableAtOrigin(
      tx,
      replaced.map((item) => {
        const line = lineById(transfer, item.id);
        return {
          product_id: line.product_id,
          product_variant_id: line.product_variant_id,
          quantity: item.quantity,
        };
      }),
      transfer.from_location_id,
    );
  } catch (error) {
    throw new ConflictException(
      `No hay existencias para reponer lo que falta. ${(error as Error).message}. Puedes elegir otra opción para esas unidades`,
    );
  }

  let dispatch_note_id: number | null = null;
  if (transfer.movement_mode === 'with_dispatch_notes') {
    const note = await createTransferNoteInTx(tx, {
      store_id: resolveTransferNoteStoreId(ctx.from_store_id, ctx.to_store_id),
      direction: 'outbound',
      subtype: 'transfer_out',
      from_location_id: transfer.from_location_id,
      to_location_id: transfer.to_location_id,
      items: items.map((item) => {
        const line = lineById(transfer, item.id);
        return {
          product_id: line.product_id,
          product_variant_id: line.product_variant_id,
          quantity: item.quantity,
        };
      }),
      notes: `Envío de ajuste de la transferencia ${transfer.transfer_number}`,
      user_id: ctx.user_id,
    });
    dispatch_note_id = note.id;
  }

  const exitCosts = await transferExitCosts(
    tx,
    transfer,
    items.map((item) => lineById(transfer, item.id)),
  );
  for (const item of items) {
    const line = lineById(transfer, item.id);
    const { quantity } = item;
    const unit_cost = await transferUnitCost(tx, transfer, line, exitCosts);
    const base = {
      stock_transfer_id: transfer.id,
      stock_transfer_item_id: line.id,
      quantity,
      created_by_user_id: ctx.user_id,
    };
    const resent = {
      quantity_resent: num(line.quantity_resent) + quantity,
      quantity_resend_requested:
        num(line.quantity_resend_requested) - quantity,
    };

    if (item.missing_were === 'at_origin') {
      await patchLine(tx, line, resent);
      await recordTransferEvent(tx, {
        ...base,
        event_type: 'resent',
        unit_cost,
        reason: 'No habían salido: estaban en la bodega de origen',
        dispatch_note_id,
      });
      continue;
    }

    const serial_numbers = await missingSerials(
      tx,
      transfer,
      line,
      quantity,
      item.serial_numbers?.length
        ? item.serial_numbers
        : await requestedSerials(tx, transfer, line, quantity),
    );
    const loss = await recordTransferEvent(tx, {
      ...base,
      event_type: 'lost',
      unit_cost,
      loss_bearer: 'sender',
      reason: cleanText(item.reason) ?? 'Salieron y no llegaron: se repusieron',
      serial_numbers,
    });
    bookings.push({
      event_id: loss.id,
      kind: 'lost',
      loss_bearer: 'sender',
      amount: money(quantity * unit_cost),
    });
    await retireSerials(tx, serial_numbers);

    const exit = await inStore(ctx.from_store_id, () =>
      stock.updateStock(
        {
          product_id: line.product_id,
          variant_id: line.product_variant_id ?? undefined,
          location_id: transfer.from_location_id,
          quantity_change: -quantity,
          movement_type: 'transfer',
          reason: transferExitReason.organizationDispatch(
            transfer.transfer_number,
          ),
          user_id: ctx.user_id,
          create_movement: true,
          validate_availability: true,
          from_location_id: transfer.from_location_id,
          to_location_id: transfer.to_location_id ?? undefined,
        },
        tx,
      ),
    );
    await patchLine(tx, line, {
      ...resent,
      quantity_dispatched: dispatchedQuantity(line) + quantity,
      quantity_lost: num(line.quantity_lost) + quantity,
      quantity_replaced: num(line.quantity_replaced) + quantity,
    });
    await recordTransferEvent(tx, {
      ...base,
      event_type: 'resent',
      unit_cost: num(exit.cost_snapshot?.unit_cost) || unit_cost,
      reason: 'Se repusieron con otras unidades de la bodega de origen',
      dispatch_note_id,
    });
  }
  return {
    bookings,
    resent: items.reduce((sum, item) => sum + item.quantity, 0),
  };
}

/** Los que señaló el destino al pedirlos de nuevo y siguen sin darse por perdidos. */
async function requestedSerials(
  tx: any,
  transfer: any,
  line: any,
  quantity: number,
) {
  const request = await tx.stock_transfer_events.findFirst({
    where: { stock_transfer_item_id: line.id, event_type: 'resend_requested' },
    orderBy: { id: 'desc' },
    select: { serial_numbers: true },
  });
  const asked: string[] = request?.serial_numbers ?? [];
  if (asked.length < quantity) return [];
  const left = await tx.inventory_serial_numbers.findMany({
    where: { ...serialWhere(transfer, line), serial_number: { in: asked } },
    select: { serial_number: true },
  });
  return left.length === quantity
    ? left.map((serial: any) => serial.serial_number)
    : [];
}

// ---------------------------------------------------------------------------
// Llegó lo que se había dado por perdido
// ---------------------------------------------------------------------------

export async function applyRecovery(
  ctx: ShortageContext,
  items: RecoverItem[],
): Promise<{
  bookings: ShortageBooking[];
  arrived: Array<{ line: any; quantity: number }>;
}> {
  const { tx, stock, transfer } = ctx;
  const bookings: ShortageBooking[] = [];
  const arrived: Array<{ line: any; quantity: number }> = [];

  for (const item of items) {
    assertUnits(item.quantity);
    const loss = await tx.stock_transfer_events.findFirst({
      where: {
        id: item.event_id,
        stock_transfer_id: transfer.id,
        event_type: 'lost',
      },
    });
    if (!loss || loss.stock_transfer_item_id == null) {
      throw new BadRequestException('Esa pérdida no pertenece a este traslado');
    }
    const outstanding = loss.quantity - num(loss.quantity_recovered);
    if (item.quantity > outstanding) {
      throw new ConflictException(
        `De esa pérdida solo quedan ${outstanding} unidad(es) por llegar: actualiza el traslado`,
      );
    }
    assertSeen(outstanding, item.expected_outstanding);
    const line = lineById(transfer, loss.stock_transfer_item_id);
    const lost: string[] = loss.serial_numbers ?? [];
    const serial_numbers = [...new Set(item.serial_numbers ?? [])];
    if (lost.length > 0) {
      if (serial_numbers.length === 0 && item.quantity === lost.length) {
        serial_numbers.push(...lost);
      }
      if (
        serial_numbers.length !== item.quantity ||
        serial_numbers.some((serial) => !lost.includes(serial))
      ) {
        throw new BadRequestException(
          `Elige exactamente ${item.quantity} serial(es) de los que se dieron por perdidos`,
        );
      }
      const back = await tx.inventory_serial_numbers.updateMany({
        where: { serial_number: { in: serial_numbers }, status: 'damaged' },
        data: {
          status: 'in_stock',
          location_id: transfer.to_location_id,
          updated_at: new Date(),
        },
      });
      if (back.count !== serial_numbers.length) {
        throw new ConflictException(
          'Uno de esos seriales ya se había registrado de nuevo',
        );
      }
    }

    const unit_cost = num(loss.unit_cost);
    const arrival = await transferArrivalCosts(
      tx,
      line,
      transfer.to_location_id,
      item.quantity,
      unit_cost,
    );
    await inStore(ctx.to_store_id, () =>
      stock.updateStock(
        {
          product_id: line.product_id,
          variant_id: line.product_variant_id ?? undefined,
          location_id: transfer.to_location_id,
          quantity_change: item.quantity,
          movement_type: 'transfer',
          reason: `Transfer ${transfer.transfer_number} received after loss`,
          user_id: ctx.user_id,
          create_movement: true,
          from_location_id: transfer.from_location_id,
          to_location_id: transfer.to_location_id,
          ...arrival,
        },
        tx,
      ),
    );
    await patchLine(tx, line, {
      quantity_lost: num(line.quantity_lost) - item.quantity,
      quantity_received: num(line.quantity_received) + item.quantity,
      quantity_recovered: num(line.quantity_recovered) + item.quantity,
    });
    await tx.stock_transfer_events.update({
      where: { id: loss.id },
      data: { quantity_recovered: { increment: item.quantity } },
    });
    const loss_bearer = (loss.loss_bearer ?? 'sender') as LossBearer;
    const { id } = await recordTransferEvent(tx, {
      stock_transfer_id: transfer.id,
      stock_transfer_item_id: line.id,
      event_type: 'recovered',
      quantity: item.quantity,
      unit_cost,
      loss_bearer,
      serial_numbers,
      recovers_event_id: loss.id,
      created_by_user_id: ctx.user_id,
    });
    bookings.push({
      event_id: id,
      kind: 'recovered',
      loss_bearer,
      amount: money(item.quantity * unit_cost),
    });
    arrived.push({ line, quantity: item.quantity });
  }
  return { bookings, arrived };
}
