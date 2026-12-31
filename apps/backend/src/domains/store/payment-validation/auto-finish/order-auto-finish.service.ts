import { HttpException, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { saleLane } from '../../orders/shared/sale-lane.util';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { VendixHttpException } from '../../../../common/errors/vendix-http.exception';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { OrderFlowService } from '../../orders/order-flow/order-flow.service';
import type { PaymentCheckChannel } from '../contracts/payment-check.contract';
import type { PaymentSourceType } from '../payment-validation.types';
import { paymentSourceSql } from '../services/payment-source.sql';
import { FinishBlocker, finishBlocker, finishBlockerText } from './order-finish-blocker';

const MINUTE = 60_000;
/** Un intento cortado por un reinicio se retoma pasado este tiempo. */
const LOCK_MS = 2 * MINUTE;
const BATCH = 100;
const MAX_ATTEMPTS = 12;
/** Un cobro recién hecho todavía está cerrando su venta: se le deja terminar. */
const CHARGE_SETTLES_MS = 30_000;
/** La revisión de cada minuto corre en otro proceso: espera a que quien valida termine sus avisos. */
const VALIDATION_SETTLES = Prisma.sql`now() + interval '30 seconds'`;
/** Reglas de «Finalizar» que dicen que todavía falta algo, no que algo falló. */
const STILL_MISSING: Record<string, FinishBlocker> = {
  ORDER_HAS_PENDING_KITCHEN_ITEMS: 'kitchen',
  ORD_FINISH_UNPAID_BALANCE_001: 'payment',
  SERIAL_REQUIRED_001: 'serials',
};

export interface ValidatedPayment {
  store_id: number;
  source_type: PaymentSourceType;
  source_id: number;
  source: 'manual' | 'assistant';
  channel?: PaymentCheckChannel | null;
  user_id?: number | null;
}

export type FinishOutcome = 'finished' | 'waiting' | 'closed' | 'failed' | 'skipped';

type Db = StorePrismaService | Prisma.TransactionClient;
type FinishRow = Prisma.payment_order_finishesGetPayload<object>;

/** Lo que se vio de la orden antes de finalizarla. */
interface OrderLook {
  blocker: FinishBlocker | null;
  state: string;
  undelivered: number;
}

/** Mientras se comprobaba, alguien cambió la orden: nada se guarda y se vuelve a mirar. */
class StillMissing extends Error {
  constructor(readonly blocker: FinishBlocker) {
    super(blocker);
  }
}

/**
 * QUI-1489 — finaliza la orden sola cuando su pago queda validado.
 *
 * Validar solo ANOTA la orden, en su misma transacción. Finalizarla va después y por
 * aparte: un fallo aquí nunca toca el pago. La fila anotada es la que sobrevive a un
 * reinicio; el aviso de «pago confirmado» o de «entregada» solo la adelanta y
 * `ValidatedOrderFinishJob` revisa lo que quede.
 */
@Injectable()
export class OrderAutoFinishService {
  private readonly logger = new Logger(OrderAutoFinishService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly orderFlow: OrderFlowService,
    private readonly notifications: NotificationsService,
  ) {}

  /** ¿La tienda la tiene encendida? Se lee antes de la transacción; si falla, no afecta la validación. */
  async isOn(storeId: number): Promise<boolean> {
    try {
      return await this.readOption(storeId);
    } catch (error) {
      this.logger.error(`[auto-finish] store=${storeId} option not read: ${(error as Error)?.message}`);
      return false;
    }
  }

  private async readOption(storeId: number): Promise<boolean> {
    const row = await this.prisma.payment_assistant_settings.findFirst({
      where: { store_id: storeId },
      select: { auto_finish_orders: true },
    });
    return row?.auto_finish_orders === true;
  }

  /**
   * Anota la orden de un pago validado, dentro de la transacción que lo validó. Nunca
   * lanza ni daña esa transacción. Una orden ya cerrada no se anota.
   */
  async remember(tx: Prisma.TransactionClient, payment: ValidatedPayment): Promise<void> {
    const order =
      payment.source_type === 'order_payment'
        ? Prisma.sql`SELECT p.order_id FROM payments p WHERE p.id = ${payment.source_id}`
        : payment.source_type === 'ar_payment'
          ? Prisma.sql`SELECT ar.source_id FROM ar_payments ap JOIN accounts_receivable ar ON ar.id = ap.accounts_receivable_id
              WHERE ap.id = ${payment.source_id} AND ar.source_type IN ('credit_sale', 'order')`
          : null;
    // Separados, reservas, anticipos y rutas sin orden: no hay orden que finalizar.
    if (!order) return;
    const ref = `${payment.source_type}:${payment.source_id}`;
    const channel = payment.channel && payment.channel !== 'screen' ? payment.channel : null;
    try {
      await tx.$executeRaw`SAVEPOINT order_auto_finish`;
      try {
        await tx.$executeRaw`
          INSERT INTO payment_order_finishes
            (store_id, order_id, payment_ref, source, channel, validated_by_user_id, validated_at, next_check_at)
          SELECT o.store_id, o.id, ${ref}, ${payment.source}, ${channel}, ${payment.user_id ?? null}::int, now(), ${VALIDATION_SETTLES}
            FROM orders o
           WHERE o.id = (${order}) AND o.store_id = ${payment.store_id}
             AND o.state::text NOT IN ('finished', 'cancelled', 'refunded')
          ON CONFLICT (order_id) DO UPDATE SET
            payment_ref = EXCLUDED.payment_ref, source = EXCLUDED.source, channel = EXCLUDED.channel,
            validated_by_user_id = EXCLUDED.validated_by_user_id, validated_at = EXCLUDED.validated_at,
            status = 'waiting', attempts = 0, last_error = NULL, next_check_at = EXCLUDED.next_check_at,
            finished_at = NULL, notified_at = NULL, updated_at = now()`;
        await tx.$executeRaw`RELEASE SAVEPOINT order_auto_finish`;
      } catch (error) {
        await tx.$executeRaw`ROLLBACK TO SAVEPOINT order_auto_finish`;
        throw error;
      }
    } catch (error) {
      this.logger.error(`[auto-finish] ${ref} validated but its order was not noted: ${(error as Error)?.message}`);
    }
  }

  /** La orden de un pago recién validado. */
  async attemptByPayment(storeId: number, paymentRef: string): Promise<FinishOutcome> {
    return this.attempt({ store_id: storeId, payment_ref: paymentRef });
  }

  /** La orden acaba de quedar entregada. */
  async attemptByOrder(storeId: number, orderId: number): Promise<FinishOutcome> {
    return this.attempt({ store_id: storeId, order_id: orderId });
  }

  /** Lo que ya se puede volver a mirar, de todas las tiendas. */
  async sweep(now = new Date()): Promise<number> {
    // Lectura entre tiendas deliberada: cada orden se atiende en el contexto de la suya.
    const due = await this.prisma.withoutScope().payment_order_finishes.findMany({
      where: {
        next_check_at: { lte: now },
        AND: [
          { OR: [{ status: 'waiting' }, { status: 'failed', notified_at: null }] },
          { OR: [{ locked_until: null }, { locked_until: { lt: now } }] },
        ],
      },
      orderBy: { next_check_at: 'asc' },
      take: BATCH,
      select: { store_id: true, order_id: true, store: { select: { organization_id: true } } },
    });
    let finished = 0;
    for (const { store_id, order_id, store } of due) {
      try {
        const outcome = await this.inStore(store_id, store.organization_id, null, () => this.attempt({ store_id, order_id }));
        if (outcome === 'finished') finished += 1;
      } catch (error) {
        this.logger.error(`[auto-finish] order=${order_id} failed: ${(error as Error)?.message}`);
      }
    }
    return finished;
  }

  /** Por qué sigue abierta una orden con su pago validado; `null` si no hay nada que decir. */
  async statusOf(orderId: number): Promise<{ status: 'waiting' | 'failed'; message: string } | null> {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) return null;
    const row = await this.prisma.payment_order_finishes.findFirst({
      where: { store_id: storeId, order_id: orderId, status: { in: ['waiting', 'failed'] } },
    });
    if (!row || !(await this.isOn(storeId))) return null;
    const { blocker } = await this.look(this.prisma, row);
    if (blocker === 'closed') return null;
    if (row.status === 'failed') {
      return { status: 'failed', message: `Pago validado · No se pudo finalizar sola. ${row.last_error ?? ''}`.trim() };
    }
    // Solo «Finalizar» sabe que falta un serial.
    return { status: 'waiting', message: finishBlockerText(blocker ?? (row.last_error === 'serials' ? 'serials' : null)) };
  }

  // ---------------------------------------------------------------- helpers

  /** Un solo intento a la vez por orden; los demás encuentran la fila tomada. */
  private async attempt(where: { store_id: number; order_id?: number; payment_ref?: string }): Promise<FinishOutcome> {
    const now = new Date();
    const db = this.prisma.withoutScope();
    const row = await db.payment_order_finishes.findFirst({
      where: { ...where, OR: [{ status: 'waiting' }, { status: 'failed', notified_at: null }] },
    });
    if (!row) return 'skipped';
    const claim = await db.payment_order_finishes.updateMany({
      where: {
        id: row.id,
        status: row.status,
        OR: [{ locked_until: null }, { locked_until: { lt: now } }],
      },
      data: { locked_until: new Date(now.getTime() + LOCK_MS) },
    });
    if (claim.count !== 1) return 'skipped';
    if (row.status === 'failed') {
      await this.notifyFailure(row, row.last_error ?? '');
      return 'failed';
    }
    try {
      return await this.finish(row);
    } catch (error) {
      return this.afterError(row, error);
    }
  }

  private async finish(row: FinishRow): Promise<FinishOutcome> {
    // Una lectura que falla se reintenta: solo «apagada» la descarta.
    if (!(await this.readOption(row.store_id))) return this.settle(row);
    const seen = await this.look(this.prisma, row);
    if (seen.blocker === 'closed') return this.settle(row);
    if (seen.blocker) return this.wait(row, seen.blocker);

    // Corre a nombre de quien validó; si fue el asistente, de nadie.
    await this.inStore(row.store_id, RequestContextService.getOrganizationId() ?? null, row.validated_by_user_id, () =>
      this.orderFlow.confirmDelivery(row.order_id, {
        historyPayload: {
          auto_finished_by: 'payment_validated',
          validated_by: row.source,
          validated_from: row.channel,
          validated_at: row.validated_at.toISOString(),
          payment_ref: row.payment_ref,
        },
        afterStateWrite: async (tx) => {
          // Con la orden bloqueada: si acaban de agregar un producto o quitar la verificación, no se cierra.
          const { blocker, undelivered } = await this.look(tx, row, seen.state);
          if (blocker) throw new StillMissing(blocker);
          if (undelivered > seen.undelivered) throw new StillMissing('delivery');
          await tx.payment_order_finishes.updateMany({
            where: { id: row.id },
            data: { status: 'finished', finished_at: new Date(), last_error: null, locked_until: null },
          });
        },
      }),
    );
    // Si alguien la finalizó a mano en ese instante, no quedó a nombre de esta validación.
    const { count } = await this.prisma.withoutScope().payment_order_finishes.updateMany({
      where: { id: row.id, status: 'waiting' },
      data: { status: 'cancelled', locked_until: null },
    });
    return count ? 'closed' : 'finished';
  }

  private async afterError(row: FinishRow, error: unknown): Promise<FinishOutcome> {
    if (error instanceof StillMissing) return this.wait(row, error.blocker);
    const code = error instanceof VendixHttpException ? error.errorCode : null;
    if (code && STILL_MISSING[code]) return this.wait(row, STILL_MISSING[code]);
    this.logger.error(`[auto-finish] order=${row.order_id} not finished: ${(error as Error)?.message}`, (error as Error)?.stack);

    // Pudo fallar después de guardar: la orden ya quedó finalizada.
    const db = this.prisma.withoutScope();
    const attempts = row.attempts + 1;
    const rejected = error instanceof HttpException && error.getStatus() < 500;
    if (rejected) {
      // La orden pudo cambiar en ese instante (la despacharon, la cancelaron): si ahora
      // le falta algo, espera; si ya se cerró, no hay nada que avisar.
      const { blocker } = await this.look(this.prisma, row);
      if (blocker === 'closed') return this.settle(row);
      if (blocker) return this.wait(row, blocker);
    }
    if (!rejected && attempts < MAX_ATTEMPTS) {
      await db.payment_order_finishes.updateMany({
        where: { id: row.id, status: 'waiting' },
        data: { attempts, locked_until: null, next_check_at: new Date(Date.now() + Math.min(attempts, 10) * MINUTE) },
      });
      return 'waiting';
    }
    const reason =
      code === 'INV_STOCK_002'
        ? 'No hay existencias suficientes.'
        : 'Ábrela y finalízala desde la orden para ver qué pasó.';
    const { count } = await db.payment_order_finishes.updateMany({
      where: { id: row.id, status: 'waiting' },
      data: { status: 'failed', attempts, last_error: reason },
    });
    if (!count) return 'finished';
    await this.notifyFailure(row, reason);
    return 'failed';
  }

  /** Una vez. Si el aviso no sale, la fila queda para que la revisión lo repita. */
  private async notifyFailure(row: FinishRow, reason: string): Promise<void> {
    const db = this.prisma.withoutScope();
    try {
      const order = await db.orders.findFirst({
        where: { id: row.order_id, store_id: row.store_id },
        select: { order_number: true, state: true },
      });
      if (order && !['finished', 'cancelled', 'refunded'].includes(order.state)) {
        await this.notifications.createAndBroadcast(
          row.store_id,
          'order_status_change',
          `La orden #${order.order_number} no se finalizó sola`,
          `El pago quedó validado y la orden sigue abierta. ${reason}`,
          { order_id: row.order_id, order_number: order.order_number, auto_finish_failed: true },
          { rethrow: true },
        );
      }
      await db.payment_order_finishes.updateMany({
        where: { id: row.id },
        data: { notified_at: new Date(), locked_until: null },
      });
    } catch (error) {
      this.logger.error(`[auto-finish] order=${row.order_id} failure not announced: ${(error as Error)?.message}`);
      await db.payment_order_finishes.updateMany({
        where: { id: row.id },
        data: { locked_until: null, next_check_at: new Date(Date.now() + 5 * MINUTE) },
      });
    }
  }

  /** Ya no le toca a esta validación: se cerró por otro lado o se apagó la opción. */
  private async settle(row: FinishRow): Promise<FinishOutcome> {
    await this.prisma.withoutScope().payment_order_finishes.updateMany({
      where: { id: row.id, status: 'waiting' },
      data: { status: 'cancelled', locked_until: null },
    });
    return 'closed';
  }

  /** Lo reciente se mira cada minuto; lo que lleva días esperando, cada vez menos. */
  private async wait(row: FinishRow, blocker: FinishBlocker): Promise<FinishOutcome> {
    const age = Date.now() - row.validated_at.getTime();
    const every = age < 2 * 60 * MINUTE ? 1 : age < 24 * 60 * MINUTE ? 5 : 30;
    await this.prisma.withoutScope().payment_order_finishes.updateMany({
      where: { id: row.id, status: 'waiting' },
      data: { last_error: blocker, locked_until: null, next_check_at: new Date(Date.now() + every * MINUTE) },
    });
    return 'waiting';
  }

  /**
   * `stateBefore`: dentro de la transacción que ya escribió «Finalizada», el estado que
   * tenía la orden. Lo demás se vuelve a leer.
   */
  private async look(db: Db, row: FinishRow, stateBefore?: string): Promise<OrderLook> {
    const { store_id: storeId, order_id: orderId } = row;
    const order = await (db as Prisma.TransactionClient).orders.findFirst({
      where: { id: orderId, store_id: storeId },
      select: {
        state: true,
        channel: true,
        created_by_user_id: true,
        delivery_type: true,
        payment_form: true,
        finish_pending_at: true,
        stores: { select: { industries: true } },
        fulfillment_schedule: { select: { status: true } },
        payments: {
          where: { state: { in: ['succeeded', 'captured'] }, updated_at: { gt: new Date(Date.now() - CHARGE_SETTLES_MS) } },
          select: { id: true },
        },
        order_items: {
          select: {
            cancelled_at: true,
            delivered_at: true,
            quantity: true,
            refunded_qty: true,
            skip_kds: true,
            product_name: true,
            fulfillment_destination: true,
            service_line_kind: true,
            products: { select: { product_type: true } },
            kitchen_ticket_items: { select: { status: true }, orderBy: { id: 'desc' }, take: 1 },
          },
        },
      },
    });
    if (!order) return { blocker: 'closed', state: 'cancelled', undelivered: 0 };
    const state = stateBefore ?? order.state;
    const route = await (db as Prisma.TransactionClient).dispatch_route_stops.findFirst({
      where: {
        dispatch_note: { order_id: orderId, store_id: storeId, status: { not: 'voided' } },
        route: { store_id: storeId, status: { in: ['draft', 'dispatched', 'in_transit'] } },
      },
      select: { id: true },
    });
    const scheduled = order.fulfillment_schedule?.status;
    const blocker = finishBlocker({
      state,
      lane: saleLane(order),
      delivery_type: order.delivery_type,
      industries: order.stores?.industries,
      on_credit: order.payment_form === '2',
      closing_pending:
        order.finish_pending_at != null || order.payments.some(({ id }) => `order_payment:${id}` !== row.payment_ref),
      settled: await this.orderFlow.isOrderSettled(orderId, db),
      transfers: await this.transfersOf(db, storeId, orderId),
      scheduled: scheduled != null && !['delivered', 'cancelled', 'no_show'].includes(scheduled),
      on_open_route: route != null,
      lines: order.order_items,
    });
    const undelivered = order.order_items.filter((line) => !line.cancelled_at && !line.delivered_at).length;
    return { blocker, state, undelivered };
  }

  /** Transferencias de la orden, y abonos de su cartera, que siguen sin verificar o no llegaron. */
  private async transfersOf(db: Db, storeId: number, orderId: number): Promise<Array<'pending' | 'rejected'>> {
    const client = db === this.prisma ? this.prisma.withoutScope() : (db as Prisma.TransactionClient);
    const rows = await client.$queryRaw<Array<{ validation_state: 'pending' | 'rejected' }>>(
      Prisma.sql`${paymentSourceSql(storeId)}
        SELECT u.validation_state FROM u
         WHERE (u.validation_state = 'pending' OR (u.validation_state = 'rejected' AND u.collected))
           AND ((u.source_type = 'order_payment' AND u.order_id = ${orderId})
             OR (u.source_type = 'ar_payment' AND u.origin_id IN (
                  SELECT ar.id FROM accounts_receivable ar
                   WHERE ar.store_id = ${storeId} AND ar.source_id = ${orderId} AND ar.source_type IN ('credit_sale', 'order'))))`,
    );
    return rows.map((row) => row.validation_state);
  }

  private inStore<T>(storeId: number, organizationId: number | null, userId: number | null, fn: () => Promise<T>): Promise<T> {
    return RequestContextService.runIsolated(
      {
        is_super_admin: false,
        is_owner: false,
        store_id: storeId,
        organization_id: organizationId ?? undefined,
        ...(userId ? { user_id: userId } : {}),
      },
      fn,
    );
  }
}
