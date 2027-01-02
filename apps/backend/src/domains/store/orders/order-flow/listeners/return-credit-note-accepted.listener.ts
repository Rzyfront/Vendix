import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { StoreContextRunner } from '@common/context/store-context-runner.service';
import { OrderFlowService } from '../order-flow.service';

/**
 * QUI-1383 — la DIAN aceptó la nota crédito de una entrega parcial: la deuda de
 * la venta a crédito baja. Si falla, la aceptación sigue firme y la lista de
 * devoluciones por resolver lo vuelve a intentar. Si había un reembolso en trámite
 * de esas unidades, se aplica cuando el reembolso termina, bien o mal.
 */
@Injectable()
export class ReturnCreditNoteAcceptedListener {
  private readonly logger = new Logger(ReturnCreditNoteAcceptedListener.name);

  constructor(
    private readonly orderFlow: OrderFlowService,
    private readonly storeContextRunner: StoreContextRunner,
  ) {}

  @OnEvent('invoice.accepted')
  async handle(event: {
    invoice_id?: number;
    invoice_type?: string;
    store_id?: number | null;
  }): Promise<void> {
    const { invoice_id, store_id } = event;
    if (event.invoice_type !== 'credit_note' || !invoice_id || !store_id) return;
    try {
      await this.storeContextRunner.runInStoreContext(store_id, () =>
        this.orderFlow.applyReturnCreditNote(invoice_id, store_id),
      );
    } catch (error) {
      this.logger.error(
        `Credit note #${invoice_id} accepted but not applied to its order (store #${store_id}): ${(error as Error).message}`,
        (error as Error).stack,
      );
    }
  }

  @OnEvent('refund.completed')
  @OnEvent('refund.failed')
  async handleRefund(event: { order_id?: number; store_id?: number | null }): Promise<void> {
    const { order_id, store_id } = event;
    if (!order_id || !store_id) return;
    try {
      await this.storeContextRunner.runInStoreContext(store_id, () =>
        this.orderFlow.applyWaitingReturnCreditNotes(order_id, store_id),
      );
    } catch (error) {
      this.logger.error(
        `Refund closed but the waiting credit notes of order #${order_id} were not applied (store #${store_id}): ${(error as Error).message}`,
        (error as Error).stack,
      );
    }
    // Lo devuelto podía ser lo único que faltaba por salir en un despacho.
    try {
      await this.storeContextRunner.runInStoreContext(store_id, () =>
        this.orderFlow.reconcileIfNothingLeftToDispatch(order_id),
      );
    } catch (error) {
      this.logger.error(
        `Refund closed but order #${order_id} was not reconciled with its dispatches (store #${store_id}): ${(error as Error).message}`,
        (error as Error).stack,
      );
    }
  }
}
