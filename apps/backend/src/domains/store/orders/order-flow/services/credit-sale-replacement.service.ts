import { Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import type { ErrorCodeEntry } from 'src/common/errors/error-codes';
import { findOrderLinks, type OrderLink } from '../../shared/emptied-order.util';
import { findReplacementInvoiceBlock } from '../../utils/invoice-lock.util';
import { hasOpenServiceSession } from '../../utils/open-service-session.util';
import { hasUndeliveredDispatchNote } from '../../utils/undelivered-dispatch-note.util';
import { canReplaceCreditSale } from '../order-action-policy.util';
import { OrderFlowService } from '../order-flow.service';
import { lockOrderLifecycle } from '../order-lifecycle-lock.util';

type ReplaceableOrder = Awaited<ReturnType<OrderFlowService['getOrder']>>;

/** Lo que la venta nueva informa sobre la que reemplazó. */
export interface ReplacedOrderResult extends OrderLink {
  /** `false`: la venta nueva quedó hecha y la anterior sigue por cancelar. */
  cancelled: boolean;
  warnings: string[];
  /** Por qué no se canceló, si es una regla del negocio. */
  reason_code?: string;
}

/**
 * QUI-1341 — una venta a crédito que se quedó sin productos se reemplaza por
 * otra venta: la nueva se confirma en el POS y la anterior se cancela con
 * `cancelOrder`, que ya anula deuda, cuotas y contabilidad y devuelve los abonos.
 *
 * 1. `lockInTx`: dentro de la venta nueva, bloquea la anterior y comprueba que
 *    se podrá cancelar. Dos cajas a la vez: la segunda espera y encuentra el enlace.
 * 2. `linkInTx`: deja el enlace en el historial de las dos.
 * 3. `cancelReplaced`: con la venta nueva ya guardada, cancela la anterior.
 */
@Injectable()
export class CreditSaleReplacementService {
  private readonly logger = new Logger(CreditSaleReplacementService.name);

  constructor(private readonly orderFlow: OrderFlowService) {}

  async lockInTx(
    tx: Prisma.TransactionClient,
    input: { orderId: number; storeId: number; customerId?: number | null },
  ): Promise<ReplaceableOrder> {
    await lockOrderLifecycle(tx, input.orderId, input.storeId);
    const order = await this.orderFlow.getOrder(input.orderId, tx);
    const verdict = canReplaceCreditSale({
      ...order,
      refunds: await tx.refunds.findMany({
        where: { order_id: order.id },
        include: { refund_items: true },
      }),
      continues_in: (await findOrderLinks(tx, order.id)).continues_in,
      replacementInvoiceBlock: await findReplacementInvoiceBlock(tx, order),
      undeliveredDispatchNote: await hasUndeliveredDispatchNote(tx, order.id),
      openServiceSession: await hasOpenServiceSession(tx, order.id),
    });
    if (!verdict.enabled) {
      const codes: Record<string, ErrorCodeEntry | undefined> = ErrorCodes;
      throw new VendixHttpException(
        codes[verdict.reason ?? ''] ?? ErrorCodes.ORD_REPLACE_NOT_AVAILABLE_001,
      );
    }
    if (input.customerId == null || order.customer_id !== input.customerId) {
      throw new VendixHttpException(ErrorCodes.ORD_REPLACE_CUSTOMER_001);
    }
    await this.orderFlow.assertEmptiedCancellableInTx(tx, order);
    return order;
  }

  async linkInTx(
    tx: Prisma.TransactionClient,
    previous: ReplaceableOrder,
    next: { id: number; order_number: string; customer_id?: number | null },
  ): Promise<void> {
    if (next.customer_id !== previous.customer_id) {
      throw new VendixHttpException(ErrorCodes.ORD_REPLACE_CUSTOMER_001);
    }
    // Una cuenta que ya viene de otra orden no puede reemplazar a una segunda.
    if (next.id === previous.id || (await findOrderLinks(tx, next.id)).continues_from) {
      throw new VendixHttpException(ErrorCodes.ORD_REPLACE_NOT_AVAILABLE_001);
    }
    await this.orderFlow.linkContinuationInTx(tx, previous, next);
  }

  /**
   * Nunca lanza: la venta nueva ya quedó guardada. Si algo falla, la anterior
   * conserva su «Cancelar» y el enlace, y la caja recibe el aviso.
   */
  async cancelReplaced(
    previous: { id: number; order_number: string },
    next: { order_number: string },
  ): Promise<ReplacedOrderResult> {
    const link = { id: previous.id, order_number: previous.order_number };
    try {
      const cancelled = await this.orderFlow.cancelOrder(previous.id, {
        reason: `Reemplazada por la venta ${next.order_number}`,
      });
      return {
        ...link,
        cancelled: true,
        warnings: (cancelled as { warnings?: string[] }).warnings ?? [],
      };
    } catch (error) {
      this.logger.error(
        `Order #${previous.id}: replaced by ${next.order_number} but not cancelled: ${(error as Error).message}`,
        (error as Error).stack,
      );
      return {
        ...link,
        cancelled: false,
        warnings: [],
        ...(error instanceof VendixHttpException ? { reason_code: error.errorCode } : {}),
      };
    }
  }
}
